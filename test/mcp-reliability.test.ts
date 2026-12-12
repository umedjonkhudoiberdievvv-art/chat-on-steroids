import { describe, it, expect, vi } from 'vitest';
import { createCircuitBreaker, recordSuccess, recordFailure, canExecute, probeResult, healthCheck, retryWithBackoff, retryToolCall, classifyFailure, isCancellation, httpStatus, retryAfterMs, checkToolResponse, parseToolResponse, CorruptToolResponseError, AmbiguousOutcomeError } from '../src/main/mcp-reliability';

describe('mcp-reliability', () => {
  it('closed initially allows execute', () => {
    const cb = createCircuitBreaker(3, 1000);
    expect(canExecute(cb)).toBe(true);
  });
  it('opens after threshold failures', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb); cb = recordFailure(cb); cb = recordFailure(cb);
    expect(cb.state).toBe('open');
    expect(canExecute(cb)).toBe(false);
  });
  it('half-open after reset timeout', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb); cb = recordFailure(cb); cb = recordFailure(cb);
    expect(canExecute(cb, cb.openedAt + 2000)).toBe(true);
  });
  it('probe success closes', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb); cb = recordFailure(cb); cb = recordFailure(cb);
    const p = probeResult(cb, true);
    expect(p.state).toBe('closed');
  });
  it('probe failure reopens', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb); cb = recordFailure(cb); cb = recordFailure(cb);
    const p = probeResult(cb, false);
    expect(p.state).toBe('open');
  });
  it('recordSuccess resets failures in half-open', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = { ...cb, state: 'half_open' };
    cb = recordSuccess(cb);
    expect(cb.state).toBe('closed');
  });
  it('recordSuccess after an allowed probe closes an open breaker and resets failures', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb); cb = recordFailure(cb); cb = recordFailure(cb, 1);
    expect(cb.state).toBe('open');
    expect(canExecute(cb, cb.openedAt + 2000)).toBe(true);
    cb = recordSuccess(cb);
    expect(cb.state).toBe('closed');
    expect(cb.failures).toBe(0);
  });
  it('healthCheck ok', async () => {
    const r = await healthCheck(async () => {});
    expect(r.ok).toBe(true);
  });
  it('healthCheck failure', async () => {
    const r = await healthCheck(async () => { throw new Error('boom'); });
    expect(r.ok).toBe(false);
  });
  it('retryWithBackoff succeeds on 3rd', async () => {
    let n = 0;
    const v = await retryWithBackoff(async () => { n++; if (n < 3) throw new Error('x'); return 'ok'; }, { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2 });
    expect(v).toBe('ok');
  });
  // A08 regression: a success in the closed state must reset the *consecutive*
  // failure count. The desktop caller records a success after every good call,
  // so without this a flaky-but-mostly-working method eventually opens the
  // breaker from failures scattered over its whole lifetime.
  it('recordSuccess in closed state resets consecutive failures', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb); cb = recordFailure(cb);
    cb = recordSuccess(cb);
    expect(cb.failures).toBe(0);
    cb = recordFailure(cb); cb = recordFailure(cb);
    expect(cb.state).toBe('closed');
    expect(canExecute(cb)).toBe(true);
  });
  it('probeResult success clears openedAt like recordSuccess', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb); cb = recordFailure(cb); cb = recordFailure(cb, 10);
    const p = probeResult(cb, true, 2000);
    expect(p.state).toBe('closed');
    expect(p.openedAt).toBe(0);
    expect(p.failures).toBe(0);
  });
  it('createCircuitBreaker clamps threshold/resetTimeout to sane values', () => {
    const cb = createCircuitBreaker(0, -100);
    expect(cb.threshold).toBeGreaterThanOrEqual(1);
    expect(cb.resetTimeoutMs).toBeGreaterThanOrEqual(0);
  });
  // A08 regression: healthCheck must not leave its timeout timer pending after
  // fn() settles (it held the event loop / leaked a timer per check).
  it('healthCheck clears its timer when fn settles fast', async () => {
    vi.useFakeTimers();
    try {
      const r = await healthCheck(async () => {}, 5000);
      expect(r.ok).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  // A08 regression: maxAttempts <= 0 must fail loudly with an Error, not throw undefined.
  it('retryWithBackoff rejects maxAttempts < 1 with a real Error', async () => {
    await expect(retryWithBackoff(async () => 'x', { maxAttempts: 0, baseDelayMs: 1, maxDelayMs: 1 }))
      .rejects.toThrow(/maxAttempts/);
  });
  // A08: callers whose operation may already have taken effect (ambiguous
  // mutation failure) must be able to stop retries instead of replaying it.
  it('retryWithBackoff honours shouldRetry=false (no replay)', async () => {
    let n = 0;
    await expect(retryWithBackoff(async () => { n++; throw new Error('ambiguous'); },
      { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1, shouldRetry: () => false }))
      .rejects.toThrow('ambiguous');
    expect(n).toBe(1);
  });

  // ---- 2.1.65 reliability hardening -------------------------------------------------

  // CB-2: an open breaker used to admit unlimited concurrent probes once the
  // reset timeout elapsed. The gate must transition to half_open and admit
  // exactly one caller until that probe is settled.
  it('CB-2 open -> half_open admits exactly one probe until it settles', () => {
    let cb = createCircuitBreaker(3, 1000);
    cb = recordFailure(cb, 1000); cb = recordFailure(cb, 1000); cb = recordFailure(cb, 1000);
    expect(cb.state).toBe('open');
    expect(canExecute(cb, 3000)).toBe(true);
    expect(cb.state).toBe('half_open');
    expect(cb.probeInFlight).toBe(true);
    expect(canExecute(cb, 3000)).toBe(false);
    expect(canExecute(cb, 3000)).toBe(false);
    cb = recordSuccess(cb);
    expect(cb.state).toBe('closed');
    expect(cb.probeInFlight).toBe(false);
    expect(canExecute(cb, 3000)).toBe(true);
  });

  // Full documented lifecycle: CLOSED -> OPEN -> HALF_OPEN -> CLOSED.
  it('full CLOSED -> OPEN -> HALF_OPEN -> CLOSED transition', () => {
    let cb = createCircuitBreaker(2, 500);
    expect(cb.state).toBe('closed');
    cb = recordFailure(cb, 100); cb = recordFailure(cb, 100);
    expect(cb.state).toBe('open');
    expect(canExecute(cb, 599)).toBe(false); // still inside the reset window
    expect(canExecute(cb, 600)).toBe(true);  // probe allowed
    expect(cb.state).toBe('half_open');
    cb = recordSuccess(cb);
    expect(cb.state).toBe('closed');
    expect(cb.failures).toBe(0);
  });

  // A failed probe must reopen and restart the reset window - no retry storm.
  it('failed probe reopens and restarts the reset window', () => {
    let cb = createCircuitBreaker(2, 1000);
    cb = recordFailure(cb, 0); cb = recordFailure(cb, 0);
    expect(canExecute(cb, 1000)).toBe(true);
    cb = recordFailure(cb, 1000); // probe failed
    expect(cb.state).toBe('open');
    expect(cb.probeInFlight).toBe(false);
    expect(canExecute(cb, 1001)).toBe(false);
    expect(canExecute(cb, 2000)).toBe(true);
  });

  // A probe that never settles (hung caller) must not wedge the breaker forever.
  it('hung probe is abandoned after the reset timeout so the breaker recovers', () => {
    let cb = createCircuitBreaker(2, 1000);
    cb = recordFailure(cb, 0); cb = recordFailure(cb, 0);
    expect(canExecute(cb, 1000)).toBe(true);
    expect(canExecute(cb, 1500)).toBe(false); // probe still outstanding
    expect(canExecute(cb, 2000)).toBe(true);  // probe lease expired, take it over
    cb = recordSuccess(cb);
    expect(cb.state).toBe('closed');
  });

  it('probeResult clears the probe gate on success and failure', () => {
    let cb = createCircuitBreaker(2, 1000);
    cb = recordFailure(cb, 0); cb = recordFailure(cb, 0);
    expect(canExecute(cb, 1000)).toBe(true);
    const ok = probeResult(cb, true, 1100);
    expect(ok.state).toBe('closed');
    expect(ok.probeInFlight).toBe(false);
    cb = recordFailure(cb, 0); cb = recordFailure(cb, 0);
    expect(canExecute(cb, 1000)).toBe(true);
    const bad = probeResult(cb, false, 1100);
    expect(bad.state).toBe('open');
    expect(bad.probeInFlight).toBe(false);
    expect(canExecute(bad, 1101)).toBe(false);
  });

  // CB-4: non-Error throws must not lose their message.
  it('CB-4 healthCheck reports the message of non-Error throws', async () => {
    const s = await healthCheck(async () => { throw 'boom-string'; });
    expect(s.ok).toBe(false);
    expect(s.error).toBe('boom-string');
    const o = await healthCheck(async () => { throw { message: 'boom-object' }; });
    expect(o.error).toBe('boom-object');
    const u = await healthCheck(async () => { throw undefined; });
    expect(u.ok).toBe(false);
    expect(typeof u.error).toBe('string');
  });

  it('healthCheck times out a hung probe instead of hanging forever', async () => {
    const r = await healthCheck(() => new Promise<void>(() => {}), 10);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/timeout/);
  });

  it('retryWithBackoff is bounded by maxAttempts (no retry storm)', async () => {
    let n = 0;
    await expect(retryWithBackoff(async () => { n++; throw new Error('down'); },
      { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 2 })).rejects.toThrow('down');
    expect(n).toBe(4);
  });
});

// ---- A05 resilience: classification, guarded retry, response integrity ----

function httpError(status: number, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status, headers });
}

describe('mcp-reliability failure classification', () => {
  it('429 is retryable without a state check and carries Retry-After', () => {
    const info = classifyFailure(httpError(429, { 'Retry-After': '2' }));
    expect(info.kind).toBe('rate_limited');
    expect(info.retryable).toBe(true);
    expect(info.mayHaveTakenEffect).toBe(false);
    expect(info.retryAfterMs).toBe(2000);
  });

  it('5xx is retryable but may have taken effect', () => {
    const info = classifyFailure(httpError(503));
    expect(info.kind).toBe('server_error');
    expect(info.retryable).toBe(true);
    expect(info.mayHaveTakenEffect).toBe(true);
  });

  it('other 4xx is a caller error and is not retried', () => {
    const info = classifyFailure(httpError(400));
    expect(info.kind).toBe('rejected');
    expect(info.retryable).toBe(false);
  });

  it('timeouts and resets are ambiguous', () => {
    expect(classifyFailure(new Error('request timed out'))).toMatchObject({ kind: 'timeout', mayHaveTakenEffect: true });
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(classifyFailure(reset)).toMatchObject({ kind: 'disconnected', mayHaveTakenEffect: true });
  });

  it('connect failures never reached the server', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(classifyFailure(refused)).toEqual({ kind: 'transport_unreachable', retryable: true, mayHaveTakenEffect: false });
  });

  it('an extension restart is ambiguous, but a missing receiver is not', () => {
    expect(classifyFailure(new Error('Extension context invalidated.'))).toMatchObject({ kind: 'extension_restart', mayHaveTakenEffect: true });
    expect(classifyFailure(new Error('Could not establish connection. Receiving end does not exist.'))).toMatchObject({ kind: 'extension_restart', mayHaveTakenEffect: false });
  });

  it('corrupted responses and stale references are distinguished', () => {
    expect(classifyFailure(new CorruptToolResponseError('truncated content array', true))).toMatchObject({ kind: 'corrupted_response', mayHaveTakenEffect: true });
    expect(classifyFailure(new Error('STALE_UI_REF: the element no longer exists'))).toMatchObject({ kind: 'stale_reference', mayHaveTakenEffect: false });
  });

  it('cancellation is never retryable', () => {
    const aborted = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    expect(isCancellation(aborted)).toBe(true);
    expect(classifyFailure(aborted)).toMatchObject({ kind: 'cancelled', retryable: false });
    expect(isCancellation(new Error('boom'))).toBe(false);
  });

  it('JSON-RPC codes map to retry or reject', () => {
    expect(classifyFailure(Object.assign(new Error('internal'), { code: -32603 }))).toMatchObject({ kind: 'server_error', retryable: true });
    expect(classifyFailure(Object.assign(new Error('bad params'), { code: -32602 }))).toMatchObject({ kind: 'rejected', retryable: false });
    expect(classifyFailure(Object.assign(new Error('closed'), { code: -32000 }))).toMatchObject({ kind: 'disconnected', retryable: true });
  });

  it('an unclassified error is treated as possibly-applied and not retryable', () => {
    expect(classifyFailure(new Error('boom'))).toEqual({ kind: 'unknown', retryable: false, mayHaveTakenEffect: true });
  });

  it('reads status and Retry-After from wrappers and headers', () => {
    const wrapped = Object.assign(new Error('gateway'), {
      response: { status: 502, headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? '3' : null } },
    });
    expect(httpStatus(wrapped)).toBe(502);
    expect(retryAfterMs(wrapped)).toBe(3000);
    expect(retryAfterMs(Object.assign(new Error('busy'), { retryAfter: 2 }))).toBe(2000);
    expect(retryAfterMs(new Error('plain'))).toBeUndefined();
  });
});

const FAST = { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 };

describe('mcp-reliability guarded retry', () => {
  it('never re-sends an ambiguous failure without checking the original operation', async () => {
    let calls = 0;
    await expect(retryToolCall(async () => { calls += 1; throw new Error('operation timed out'); }, FAST))
      .rejects.toBeInstanceOf(AmbiguousOutcomeError);
    expect(calls).toBe(1);
  });

  it('checks the original operation state before retrying', async () => {
    const order: string[] = [];
    let calls = 0;
    const value = await retryToolCall(async () => {
      calls += 1;
      order.push(`call${calls}`);
      if (calls === 1) throw new Error('socket hang up');
      return 'done';
    }, { ...FAST, verify: () => { order.push('verify'); return { state: 'not_applied' }; } });
    expect(value).toBe('done');
    expect(order).toEqual(['call1', 'verify', 'call2']);
  });

  it('returns the reconciled value when the operation already ran', async () => {
    let calls = 0;
    const value = await retryToolCall(async (): Promise<string> => { calls += 1; throw new Error('timed out'); },
      { ...FAST, verify: () => ({ state: 'applied', value: 'reconciled' }) });
    expect(value).toBe('reconciled');
    expect(calls).toBe(1);
  });

  it('stops when the state check cannot determine the outcome', async () => {
    let calls = 0;
    const error = await retryToolCall(async () => { calls += 1; throw new Error('timed out'); },
      { ...FAST, verify: () => ({ state: 'unknown', detail: 'no journal entry' }) }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AmbiguousOutcomeError);
    expect((error as Error).message).toMatch(/no journal entry/);
    expect(calls).toBe(1);
  });

  it('wraps a failing state check instead of retrying', async () => {
    let calls = 0;
    const error = await retryToolCall(async () => { calls += 1; throw new Error('timed out'); },
      { ...FAST, verify: () => { throw new Error('state store unavailable'); } }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AmbiguousOutcomeError);
    expect((error as AmbiguousOutcomeError).cause).toBeInstanceOf(Error);
    expect(calls).toBe(1);
  });

  it('retries an idempotent read after an ambiguous failure without verify', async () => {
    let calls = 0;
    const value = await retryToolCall(async () => { calls += 1; if (calls === 1) throw new Error('timed out'); return 'read'; },
      { ...FAST, idempotent: true });
    expect(value).toBe('read');
    expect(calls).toBe(2);
  });

  it('retries 429 without a state check and honours the server delay', async () => {
    const delays: number[] = [];
    let calls = 0;
    const value = await retryToolCall(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('HTTP 429'), { status: 429, retryAfterMs: 5 });
      return 'ok';
    }, { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 100, onRetry: info => delays.push(info.delayMs) });
    expect(value).toBe('ok');
    expect(delays).toEqual([5]);
  });

  it('does not replay a non-idempotent 5xx without verify', async () => {
    let calls = 0;
    await expect(retryToolCall(async () => { calls += 1; throw httpError(503); }, FAST))
      .rejects.toBeInstanceOf(AmbiguousOutcomeError);
    expect(calls).toBe(1);
  });

  it('retries an idempotent 5xx', async () => {
    let calls = 0;
    const value = await retryToolCall(async () => { calls += 1; if (calls === 1) throw httpError(503); return 'ok'; },
      { ...FAST, idempotent: true });
    expect(value).toBe('ok');
    expect(calls).toBe(2);
  });

  it('reconnects only after the state check clears the original operation', async () => {
    const order: string[] = [];
    let calls = 0;
    const value = await retryToolCall(async () => {
      calls += 1;
      order.push(`call${calls}`);
      if (calls === 1) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return 'sent';
    }, {
      ...FAST,
      verify: () => { order.push('verify'); return { state: 'not_applied' }; },
      beforeRetry: async () => { order.push('reconnect'); },
    });
    expect(value).toBe('sent');
    expect(order).toEqual(['call1', 'verify', 'reconnect', 'call2']);
  });

  it('refreshes stale element state before retrying a refused input', async () => {
    const order: string[] = [];
    let calls = 0;
    const value = await retryToolCall(async () => {
      calls += 1;
      order.push(`call${calls}`);
      if (calls === 1) throw new Error('STALE_UI_REF: the element no longer exists');
      return 'clicked';
    }, { ...FAST, beforeRetry: () => { order.push('refresh'); } });
    expect(value).toBe('clicked');
    expect(order).toEqual(['call1', 'refresh', 'call2']);
  });

  it('does not start after an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await expect(retryToolCall(async () => { calls += 1; return 'x'; }, { ...FAST, signal: controller.signal })).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('stops during backoff when the caller cancels', async () => {
    const controller = new AbortController();
    let calls = 0;
    const error = await retryToolCall(async () => {
      calls += 1;
      controller.abort();
      throw new Error('timed out');
    }, { maxAttempts: 5, baseDelayMs: 10_000, maxDelayMs: 10_000, signal: controller.signal, idempotent: true }).then(() => null, (e: unknown) => e);
    expect(calls).toBe(1);
    expect((error as Error).name).toBe('AbortError');
  });

  it('turns a hanging helper into a timeout and verifies before retrying', async () => {
    let calls = 0;
    const value = await retryToolCall((): Promise<string> => {
      calls += 1;
      return calls === 1 ? new Promise<string>(() => {}) : Promise.resolve('ok');
    }, { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0, attemptTimeoutMs: 10, verify: () => ({ state: 'not_applied' }) });
    expect(value).toBe('ok');
    expect(calls).toBe(2);
  });

  it('is bounded by maxAttempts even when verify always authorizes', async () => {
    let calls = 0;
    await expect(retryToolCall(async () => { calls += 1; throw new Error('timed out'); },
      { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, verify: () => ({ state: 'not_applied' }) })).rejects.toThrow('timed out');
    expect(calls).toBe(3);
  });

  it('honours shouldRetry=false before asking for state', async () => {
    let calls = 0;
    let verified = 0;
    await expect(retryToolCall(async () => { calls += 1; throw new Error('timed out'); },
      { ...FAST, shouldRetry: () => false, verify: () => { verified += 1; return { state: 'not_applied' }; } })).rejects.toThrow('timed out');
    expect(calls).toBe(1);
    expect(verified).toBe(0);
  });

  it('returns a successful result as-is', async () => {
    await expect(retryToolCall(async () => 'ok', FAST)).resolves.toBe('ok');
  });
});

describe('mcp-reliability breaker clocks and probe races', () => {
  it('a corrupted openedAt does not wedge the breaker open', () => {
    const cb = { ...createCircuitBreaker(1, 1000), state: 'open' as const, openedAt: Number.NaN };
    expect(canExecute(cb, 5000)).toBe(true);
    expect(cb.state).toBe('half_open');
  });

  it('a corrupted probeStartedAt lets the lease be taken over', () => {
    const cb = { ...createCircuitBreaker(1, 1000), state: 'half_open' as const, probeInFlight: true, probeStartedAt: Number.NaN };
    expect(canExecute(cb, 5000)).toBe(true);
    expect(cb.probeToken).toBe(1);
  });

  it('a backwards clock admits one probe instead of refusing forever', () => {
    let cb = createCircuitBreaker(1, 1000);
    cb = recordFailure(cb, 1_000_000);
    expect(canExecute(cb, 999_000)).toBe(true);
    expect(canExecute(cb, 999_000)).toBe(false);
  });

  it('a non-finite resetTimeoutMs falls back to the default window', () => {
    let cb = createCircuitBreaker(1, 1000);
    cb = recordFailure(cb, 0);
    cb = { ...cb, resetTimeoutMs: Number.NaN };
    expect(canExecute(cb, 1000)).toBe(false);
    expect(canExecute(cb, 30_001)).toBe(true);
  });

  it('a non-finite clock is refused without mutating the breaker', () => {
    let cb = createCircuitBreaker(1, 1000);
    cb = recordFailure(cb, 0);
    expect(canExecute(cb, Number.NaN)).toBe(false);
    expect(cb.state).toBe('open');
  });

  it('a stale probe settlement cannot clobber a newer probe', () => {
    let cb = createCircuitBreaker(2, 1000);
    cb = recordFailure(cb, 0); cb = recordFailure(cb, 0);
    expect(canExecute(cb, 1000)).toBe(true);
    const first = cb.probeToken;
    expect(canExecute(cb, 2000)).toBe(true); // lease expired: another caller takes over
    const second = cb.probeToken;
    expect(second).toBeGreaterThan(first);
    const stale = probeResult(cb, false, 2100, first);
    expect(stale.state).toBe('half_open');
    expect(stale.probeInFlight).toBe(true);
    const fresh = probeResult(cb, true, 2100, second);
    expect(fresh.state).toBe('closed');
  });

  it('concurrent admissions allow exactly one probe', () => {
    let cb = createCircuitBreaker(1, 1000);
    cb = recordFailure(cb, 0);
    expect([canExecute(cb, 1000), canExecute(cb, 1000), canExecute(cb, 1000)]).toEqual([true, false, false]);
  });

  it('a probe settled with an invalid clock still records a finite openedAt', () => {
    let cb = createCircuitBreaker(1, 1000);
    cb = recordFailure(cb, 0);
    expect(canExecute(cb, 1000)).toBe(true);
    const settled = probeResult(cb, false, Number.NaN);
    expect(Number.isFinite(settled.openedAt)).toBe(true);
  });
});

describe('mcp-reliability tool response integrity', () => {
  it('accepts a valid text result', () => {
    expect(checkToolResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'hello' }] } }).ok).toBe(true);
  });

  it('accepts a valid error envelope', () => {
    const check = checkToolResponse({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } });
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.response.error).toEqual({ code: -32602, message: 'bad params' });
  });

  it('accepts primitive results', () => {
    expect(checkToolResponse({ result: 0 }).ok).toBe(true);
    expect(checkToolResponse({ result: null }).ok).toBe(true);
  });

  it('flags truncated JSON as partial', () => {
    const check = parseToolResponse('{"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"hel');
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.partial).toBe(true);
  });

  it('flags a half-written content item', () => {
    const check = checkToolResponse({ result: { content: [{ type: 'text' }] } });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toMatch(/text/);
  });

  it('rejects a response carrying both result and error', () => {
    expect(checkToolResponse({ result: {}, error: { code: -1, message: 'x' } }).ok).toBe(false);
  });

  it('flags a response carrying neither result nor error as partial', () => {
    const check = checkToolResponse({ jsonrpc: '2.0', id: 1 });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.partial).toBe(true);
  });

  it('flags an image block without its mime type', () => {
    expect(checkToolResponse({ result: { content: [{ type: 'image', data: 'abc' }] } }).ok).toBe(false);
  });

  it('flags a dropped result and a non-boolean isError', () => {
    expect(checkToolResponse({ result: undefined }).ok).toBe(false);
    expect(checkToolResponse({ result: { content: [], isError: 'yes' } }).ok).toBe(false);
  });

  it('flags an empty body and a non-object JSON value', () => {
    expect(parseToolResponse('').ok).toBe(false);
    expect(parseToolResponse('[]').ok).toBe(false);
  });
});
