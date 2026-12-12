import { describe, it, expect } from 'vitest';
import { createRecoveryQueue, AmbiguousOutcomeError } from '../src/main/mcp-reliability';

// A05 resilience: queue recovery across a disconnect must never re-send a call
// whose outcome is unknown, and must drain work that never started.

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Attach a handler immediately so a later rejection is never "unhandled". */
function outcome<T>(promise: Promise<T>) {
  return promise.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
}

describe('mcp-resilience recovery queue', () => {
  it('drains serially in FIFO order', async () => {
    const queue = createRecoveryQueue();
    const order: string[] = [];
    const first = queue.enqueue({ run: async () => { order.push('a'); return 'a'; } });
    const second = queue.enqueue({ run: async () => { order.push('b'); return 'b'; } });
    await expect(first.promise).resolves.toBe('a');
    await expect(second.promise).resolves.toBe('b');
    expect(order).toEqual(['a', 'b']);
    await queue.idle();
  });

  it('dedupes concurrent work by key and allows a new task once settled', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<string>();
    let calls = 0;
    const first = queue.enqueue({ key: 'same', run: () => { calls += 1; return gate.promise; } });
    const second = queue.enqueue({ key: 'same', run: async () => { calls += 1; return 'second'; } });
    expect(second.id).toBe(first.id);
    gate.resolve('first');
    await expect(first.promise).resolves.toBe('first');
    expect(calls).toBe(1);
    const third = queue.enqueue({ key: 'same', run: async () => 'third' });
    expect(third.id).not.toBe(first.id);
    await expect(third.promise).resolves.toBe('third');
  });

  it('rejects a duplicate explicit id instead of replacing the running task', async () => {
    const queue = createRecoveryQueue();
    const task = queue.enqueue({ id: 'dup', run: () => new Promise<string>(() => {}) });
    const settled = outcome(task.promise);
    expect(() => queue.enqueue({ id: 'dup', run: async () => 'x' })).toThrow(/already exists/);
    queue.cancelAll();
    expect((await settled).ok).toBe(false);
  });

  it('never re-sends an in-flight call after a disconnect when its state is unknown', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<string>();
    let calls = 0;
    const task = queue.enqueue({ run: () => { calls += 1; return gate.promise; } });
    const result = outcome(task.promise);
    queue.disconnect(new Error('transport closed'));
    gate.reject(new Error('transport closed'));
    await queue.reconnect();
    const settled = await result;
    expect(settled.ok).toBe(false);
    if (!settled.ok) expect(settled.error).toBeInstanceOf(AmbiguousOutcomeError);
    expect(calls).toBe(1);
    expect(queue.pending()).toBe(0);
  });

  it('re-runs after reconnect only when verify proves the call did not run', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<string>();
    let calls = 0;
    const task = queue.enqueue({
      run: () => { calls += 1; return calls === 1 ? gate.promise : Promise.resolve('second'); },
      verify: async () => ({ state: 'not_applied' }),
    });
    const result = outcome(task.promise);
    queue.disconnect(new Error('closed'));
    gate.reject(new Error('closed'));
    await queue.reconnect();
    await expect(result).resolves.toEqual({ ok: true, value: 'second' });
    expect(calls).toBe(2);
  });

  it('resolves with the reconciled value when verify finds the call already applied', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<string>();
    let calls = 0;
    const task = queue.enqueue({
      run: () => { calls += 1; return gate.promise; },
      verify: async () => ({ state: 'applied', value: 'reconciled' }),
    });
    const result = outcome(task.promise);
    queue.disconnect(new Error('closed'));
    gate.reject(new Error('closed'));
    await queue.reconnect();
    await expect(result).resolves.toEqual({ ok: true, value: 'reconciled' });
    expect(calls).toBe(1);
  });

  it('fails instead of re-sending when verify cannot tell whether the call ran', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<string>();
    let calls = 0;
    const task = queue.enqueue({
      run: () => { calls += 1; return gate.promise; },
      verify: async () => ({ state: 'unknown', detail: 'no journal entry' }),
    });
    const result = outcome(task.promise);
    queue.disconnect(new Error('closed'));
    gate.reject(new Error('closed'));
    await queue.reconnect();
    const settled = await result;
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.error).toBeInstanceOf(AmbiguousOutcomeError);
      expect((settled.error as Error).message).toMatch(/no journal entry/);
    }
    expect(calls).toBe(1);
  });

  it('reruns idempotent work after an ambiguous failure without verify', async () => {
    const queue = createRecoveryQueue();
    let calls = 0;
    const task = queue.enqueue({
      idempotent: true,
      run: async () => { calls += 1; if (calls === 1) throw new Error('timed out'); return 'read-ok'; },
    });
    await expect(task.promise).resolves.toBe('read-ok');
    expect(calls).toBe(2);
  });

  it('keeps queued work that never started through a disconnect and drains it after reconnect', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<void>();
    let firstCalls = 0;
    const first = queue.enqueue({ run: async () => { firstCalls += 1; await gate.promise; return 'first'; }, verify: async () => ({ state: 'not_applied' }) });
    const second = queue.enqueue({ run: async () => 'second' });
    queue.disconnect(new Error('closed'));
    gate.resolve();
    await queue.reconnect();
    await expect(first.promise).resolves.toBe('first');
    await expect(second.promise).resolves.toBe('second');
    expect(firstCalls).toBe(1);
  });

  it('a call that resolves after a disconnect settles as done instead of being re-run', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<string>();
    let calls = 0;
    // The run ignores the abort signal and completes anyway: the result proves it ran.
    const task = queue.enqueue({ run: () => { calls += 1; return gate.promise; } });
    const result = outcome(task.promise);
    queue.disconnect(new Error('closed'));
    gate.resolve('late result');
    await queue.reconnect();
    await expect(result).resolves.toEqual({ ok: true, value: 'late result' });
    expect(calls).toBe(1);
  });

  it('cancels queued work so it never runs', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<void>();
    let secondCalls = 0;
    const first = queue.enqueue({ run: async () => { await gate.promise; return 'first'; } });
    const second = queue.enqueue({ id: 'second', run: async () => { secondCalls += 1; return 'second'; } });
    const secondResult = outcome(second.promise);
    expect(queue.cancel('second')).toBe(true);
    gate.resolve();
    await first.promise;
    const settled = await secondResult;
    expect(settled.ok).toBe(false);
    expect(secondCalls).toBe(0);
  });

  it('cancels a running call, aborting its signal', async () => {
    const queue = createRecoveryQueue();
    const task = queue.enqueue({
      run: signal => new Promise<string>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
    });
    const result = outcome(task.promise);
    expect(queue.cancel(task.id)).toBe(true);
    const settled = await result;
    expect(settled.ok).toBe(false);
    expect(task.state).toBe('cancelled');
  });

  it('recovers an idempotent read across a browser-extension restart', async () => {
    let reconnects = 0;
    const queue = createRecoveryQueue({ reconnect: async () => { reconnects += 1; } });
    let calls = 0;
    const read = queue.enqueue({
      idempotent: true,
      run: async () => {
        calls += 1;
        if (calls === 1) throw new Error('Extension context invalidated.');
        return 'snapshot';
      },
    });
    await expect(read.promise).resolves.toBe('snapshot');
    expect(calls).toBe(2);
    expect(reconnects).toBe(0);
    await queue.reconnect();
    expect(reconnects).toBe(0); // already online: no spurious reconnect
  });

  it('bounds recovery attempts', async () => {
    const queue = createRecoveryQueue({ maxAttempts: 3 });
    let calls = 0;
    const task = queue.enqueue({
      run: async () => { calls += 1; throw new Error('timed out'); },
      verify: async () => ({ state: 'not_applied' }),
    });
    const settled = await outcome(task.promise);
    expect(settled.ok).toBe(false);
    expect(calls).toBe(3);
  });

  it('cancelling while a state check runs does not requeue the task', async () => {
    const queue = createRecoveryQueue();
    const gate = deferred<string>();
    const verifyGate = deferred<{ state: 'not_applied' }>();
    let calls = 0;
    const task = queue.enqueue({
      run: () => { calls += 1; return gate.promise; },
      verify: () => verifyGate.promise,
    });
    const result = outcome(task.promise);
    queue.disconnect(new Error('closed'));
    gate.reject(new Error('closed'));
    const reconnect = queue.reconnect(); // starts the state check
    await Promise.resolve();
    expect(queue.cancel(task.id)).toBe(true);
    verifyGate.resolve({ state: 'not_applied' });
    await reconnect;
    expect((await result).ok).toBe(false);
    expect(task.state).toBe('cancelled');
    expect(calls).toBe(1);
  });
});
