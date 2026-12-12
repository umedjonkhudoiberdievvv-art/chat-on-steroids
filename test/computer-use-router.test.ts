import { describe, it, expect } from 'vitest';
import {
  classifyOutcome,
  isStaleCondition,
  nextRung,
  initialLadderState,
  markInputSwallowed,
  verdictFields,
  unknownStateResult,
  MAX_LADDER_ATTEMPTS,
} from '../src/main/computer/verify-ladder';
import { route, recordOutcome, executeWithFailover, engineOrder, routeAndExecute } from '../src/main/computer/computer-use-router';
import { classify, buildResult, valueChanged, processExists, processGone, stateChanged, timeoutResult, cancelledResult } from '../src/main/computer/postconditions';

describe('verify-ladder', () => {
  it('classifies confirmed when verified=true', () => {
    const o = classifyOutcome({ verified: true });
    expect(o.effect).toBe('confirmed');
  });
  it('classifies suspected_noop with escalation', () => {
    const o = classifyOutcome({ effect: 'suspected_noop', escalation: { recommended: 'foreground', reason: 'r' } });
    expect(o.effect).toBe('suspected_noop');
    expect(o.escalation?.recommended).toBe('foreground');
  });
  it('stale detection from error message', () => {
    expect(isStaleCondition(new Error('STALE_REF: x'))).toBe(true);
    expect(isStaleCondition({ code: 'stale' })).toBe(true);
    expect(isStaleCondition(new Error('boom'))).toBe(false);
  });
  it('confirmed → done, no retry', () => {
    const s = initialLadderState();
    const o = classifyOutcome({ effect: 'confirmed' });
    const r = nextRung(s, o);
    expect(r.done).toBe(true);
    expect(r.reason).toBe('confirmed');
    expect(r.deliveryMode).toBeNull();
  });
  it('suspected_noop with px escalation → pixels', () => {
    const s = initialLadderState();
    const o = classifyOutcome({ effect: 'suspected_noop', escalation: { recommended: 'px', reason: 'r' } });
    const r = nextRung(s, o);
    expect(r.done).toBe(false);
    expect(r.usePixels).toBe(true);
    expect(r.deliveryMode).toBe('background');
  });
  it('suspected_noop with foreground escalation → foreground', () => {
    const s = initialLadderState();
    const o = classifyOutcome({ effect: 'suspected_noop', escalation: { recommended: 'foreground', reason: 'r' } });
    const r = nextRung(s, o);
    expect(r.deliveryMode).toBe('foreground');
  });
  it('background_unavailable → foreground', () => {
    const s = initialLadderState();
    const o = classifyOutcome({ code: 'background_unavailable' });
    const r = nextRung(s, o);
    expect(r.deliveryMode).toBe('foreground');
  });
  it('stale → reobserve, done', () => {
    const s = initialLadderState();
    const o = classifyOutcome({ code: 'stale' });
    const r = nextRung(s, o);
    expect(r.done).toBe(true);
    expect(r.reason).toBe('stale_reobserve');
  });
  it('max attempts → done', () => {
    let s = initialLadderState();
    const o = classifyOutcome({ effect: 'suspected_noop', escalation: { recommended: 'px', reason: 'r' } });
    for (let i = 0; i < MAX_LADDER_ATTEMPTS; i++) {
      const r = nextRung(s, o);
      if (r.done) { expect(i + 1).toBeLessThanOrEqual(MAX_LADDER_ATTEMPTS); return; }
      s = r.state;
    }
  });
  it('input swallowed → stop retrying', () => {
    let s = markInputSwallowed(initialLadderState());
    const o = classifyOutcome({ effect: 'suspected_noop', escalation: { recommended: 'px', reason: 'r' } });
    const r = nextRung(s, o);
    expect(r.done).toBe(true);
    expect(r.reason).toBe('input_swallowed');
  });
  it('verdictFields includes all', () => {
    const o = classifyOutcome({ effect: 'suspected_noop', escalation: { recommended: 'px', reason: 'r' }, code: 'ok', verified: false, path: 'p', message: 'm' });
    const f = verdictFields(o);
    expect(f.effect).toBe('suspected_noop');
    expect(f.escalation).toBeDefined();
    expect(f.code).toBe('ok');
    expect(f.path).toBe('p');
  });
  it('unknownStateResult', () => {
    const o = unknownStateResult('timeout');
    expect(o.effect).toBe('unverifiable');
    expect(o.code).toBe('unknown');
  });
});

describe('computer-use-router', () => {
  it('prefers direct_api first', () => {
    const d = route({ app: 'x' });
    expect(d.method).toBe('direct_api');
    expect(d.fallbacks.length).toBeGreaterThan(0);
  });
  it('browser content → browser_dom', () => {
    const d = route({ browserContent: true });
    expect(['browser_dom', 'browser_cdp', 'agent_browser']).toContain(d.method);
  });
  it('high risk drops coordinate/cv', () => {
    const d = route({ risk: 0.9 });
    expect(d.method).not.toBe('coordinate');
    expect(d.method).not.toBe('computer_vision');
  });
  it('non-independent drops multi', () => {
    const d = route({ independent: false });
    expect(d.method).not.toBe('multi_cursor');
    expect(d.method).not.toBe('multi_agent');
  });
  it('recordOutcome updates history', () => {
    let h = recordOutcome(undefined, 'cos_desktop', true);
    h = recordOutcome(h, 'cos_desktop', false);
    expect(h.cos_desktop!.samples).toBe(2);
    expect(h.cos_desktop!.success).toBe(0.5);
  });
});

// Regression: persisted history is untrusted input. RL-1..3 (QA hunt 2.1.64).
describe('history hardening (RL-1..3)', () => {
  it('RL-1 out-of-range success (>1) cannot promote last-resort coordinate to primary', () => {
    expect(route({ history: { coordinate: { success: 5, samples: 100 } } }).method).not.toBe('coordinate');
  });
  it('RL-1 negative success cannot demote every preferred method below coordinate', () => {
    const d = route({ history: { direct_api: { success: -5, samples: 100 } } });
    expect(d.method).not.toBe('coordinate');
  });
  it('RL-2 NaN history success → finite confidence within 0..1', () => {
    const d = route({ history: { direct_api: { success: Number.NaN, samples: 10 } } });
    expect(Number.isFinite(d.confidence)).toBe(true);
    expect(d.confidence).toBeGreaterThanOrEqual(0);
    expect(d.confidence).toBeLessThanOrEqual(1);
  });
  it('RL-2 non-finite/negative samples cannot push confidence out of 0..1', () => {
    for (const hist of [
      { direct_api: { success: Number.POSITIVE_INFINITY, samples: Number.POSITIVE_INFINITY } },
      { direct_api: { success: 1, samples: Number.NaN } },
      { direct_api: { success: 1, samples: -50 } },
    ]) {
      const d = route({ history: hist });
      expect(Number.isFinite(d.confidence)).toBe(true);
      expect(d.confidence).toBeGreaterThanOrEqual(0);
      expect(d.confidence).toBeLessThanOrEqual(1);
    }
  });
  it('RL-3 negative samples → finite success rate within 0..1', () => {
    const h = recordOutcome({ cos_desktop: { success: 0.5, samples: -1 } }, 'cos_desktop', true);
    expect(Number.isFinite(h.cos_desktop!.success)).toBe(true);
    expect(h.cos_desktop!.success).toBeGreaterThanOrEqual(0);
    expect(h.cos_desktop!.success).toBeLessThanOrEqual(1);
    expect(h.cos_desktop!.samples).toBe(1);
  });
  it('RL-3 NaN/Infinity inputs → finite success rate within 0..1', () => {
    for (const prev of [
      { success: Number.NaN, samples: 3 },
      { success: Number.POSITIVE_INFINITY, samples: 3 },
      { success: 0.5, samples: Number.NaN },
    ]) {
      const h = recordOutcome({ cos_desktop: prev }, 'cos_desktop', false);
      expect(Number.isFinite(h.cos_desktop!.success)).toBe(true);
      expect(h.cos_desktop!.success).toBeGreaterThanOrEqual(0);
      expect(h.cos_desktop!.success).toBeLessThanOrEqual(1);
      expect(Number.isFinite(h.cos_desktop!.samples)).toBe(true);
    }
  });
});

describe('postconditions', () => {
  it('classify all passed → success', () => {
    expect(classify([{ name: 'a', passed: true }])).toBe('success');
  });
  it('classify none → failure', () => {
    expect(classify([{ name: 'a', passed: false }])).toBe('failure');
  });
  it('classify partial', () => {
    expect(classify([{ name: 'a', passed: true }, { name: 'b', passed: false }])).toBe('partial');
  });
  it('valueChanged', () => {
    const c = valueChanged(1, 2, 2);
    expect(c.passed).toBe(true);
  });
  it('processExists/Gone', () => {
    expect(processExists(true, 'p').passed).toBe(true);
    expect(processGone(true, 'p').passed).toBe(true);
  });
  it('stateChanged', () => {
    expect(stateChanged('a', 'b').passed).toBe(true);
    expect(stateChanged('a', 'a').passed).toBe(false);
  });
  it('timeout/cancelled', () => {
    expect(timeoutResult('t').kind).toBe('unknown');
    expect(cancelledResult('c').kind).toBe('cancelled');
  });
  it('buildResult summary', () => {
    const r = buildResult([{ name: 'a', passed: true }]);
    expect(r.summary).toContain('1/1');
  });
});

// RT-2: the router must really execute a second independent engine, with identity
// proof, an idempotency guard and no false success. A second strategy on the same
// engine is not failover. Engines are injected here; no desktop is driven.
describe('engine failover (RT-2)', () => {
  const identity = { process: 4242, window: 777, element: 'runtime-key-1' };

  it('re-executes the action on a second independent engine after the primary fails', async () => {
    const ran: string[] = [];
    const r = await executeWithFailover([
      {
        id: 'windows_uia',
        execute: () => { ran.push('uia'); return { ok: false, dispatched: false, code: 'UIA_FAILED', message: 'provider refused' }; },
      },
      {
        id: 'win32',
        verifyIdentity: () => true,
        execute: () => { ran.push('win32'); return { ok: true, verified: true, effect: 'confirmed' }; },
      },
    ], { identity });
    expect(ran).toEqual(['uia', 'win32']);
    expect(r.ok).toBe(true);
    expect(r.engine).toBe('win32');
    expect(r.evidence.failover).toBe(true);
    expect(r.evidence.verified).toBe(true);
    expect(r.evidence.attempted).toEqual(['windows_uia', 'win32']);
    expect(r.evidence.failed).toBe('windows_uia');
    expect(r.evidence.used).toBe('win32');
    expect(r.evidence.partial).toBe(false);
    expect(r.reason).toBe('failover_verified');
  });

  it('verifies process/window/element identity before the failover engine acts', async () => {
    const order: string[] = [];
    let seen: unknown = null;
    const r = await executeWithFailover([
      {
        id: 'windows_uia',
        execute: () => { order.push('uia:execute'); return { ok: false, dispatched: false }; },
      },
      {
        id: 'win32',
        verifyIdentity: (expected) => { order.push('win32:verify'); seen = expected; return true; },
        execute: () => { order.push('win32:execute'); return { ok: true, verified: true }; },
      },
    ], { identity });
    expect(order).toEqual(['uia:execute', 'win32:verify', 'win32:execute']);
    expect(seen).toEqual(identity);
    expect(r.ok).toBe(true);
  });

  it('never acts on a failover engine whose identity check fails or is missing', async () => {
    let executed = false;
    const mismatch = await executeWithFailover([
      { id: 'windows_uia', execute: () => ({ ok: false, dispatched: false }) },
      { id: 'win32', verifyIdentity: () => false, execute: () => { executed = true; return { ok: true, verified: true }; } },
    ], { identity });
    expect(executed).toBe(false);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toBe('identity_mismatch');
    expect(mismatch.evidence.attempted).toEqual(['windows_uia']);
    expect(mismatch.evidence.failover).toBe(false);

    const unverified = await executeWithFailover([
      { id: 'windows_uia', execute: () => ({ ok: false, dispatched: false }) },
      { id: 'win32', execute: () => { executed = true; return { ok: true, verified: true }; } },
    ], { identity });
    expect(executed).toBe(false);
    expect(unverified.ok).toBe(false);
    expect(unverified.reason).toBe('identity_unverified');
  });

  it('never repeats a dispatched action that may already have landed', async () => {
    let secondaryRan = false;
    const performed = await executeWithFailover([
      { id: 'windows_uia', probeEffect: () => 'performed', execute: () => ({ ok: false, dispatched: true }) },
      { id: 'win32', verifyIdentity: () => true, execute: () => { secondaryRan = true; return { ok: true, verified: true }; } },
    ]);
    expect(secondaryRan).toBe(false);
    expect(performed.ok).toBe(false);
    expect(performed.evidence.partial).toBe(true);
    expect(performed.reason).toBe('already_performed_unverified');

    // No probe at all → the effect is unknown → fail closed, no second engine.
    const unknown = await executeWithFailover([
      { id: 'windows_uia', execute: () => ({ ok: false }) },
      { id: 'win32', verifyIdentity: () => true, execute: () => { secondaryRan = true; return { ok: true, verified: true }; } },
    ]);
    expect(secondaryRan).toBe(false);
    expect(unknown.ok).toBe(false);
    expect(unknown.evidence.partial).toBe(true);
    expect(unknown.reason).toBe('effect_unknown');
  });

  it('retries only when a probe proves the effect absent', async () => {
    const r = await executeWithFailover([
      { id: 'windows_uia', probeEffect: () => 'not_performed', execute: () => ({ ok: false, dispatched: true }) },
      { id: 'win32', verifyIdentity: () => true, execute: () => ({ ok: true, verified: true }) },
    ]);
    expect(r.ok).toBe(true);
    expect(r.evidence.failover).toBe(true);
  });

  it('never reports an unverified outcome as success', async () => {
    const r = await executeWithFailover([
      { id: 'windows_uia', execute: () => ({ ok: true, verified: false, effect: 'confirmed' }) },
    ]);
    expect(r.ok).toBe(false);
    expect(r.evidence.verified).toBe(false);
    expect(r.evidence.used).toBeNull();
  });

  it('treats a second strategy on the same engine as NOT failover', async () => {
    const ran: string[] = [];
    const r = await executeWithFailover([
      { id: 'windows_uia', strategy: 'invoke', execute: () => { ran.push('invoke'); return { ok: false, dispatched: false }; } },
      { id: 'windows_uia', strategy: 'toggle', execute: () => { ran.push('toggle'); return { ok: true, verified: true }; } },
    ]);
    expect(ran).toEqual(['invoke']);
    expect(r.ok).toBe(false);
    expect(r.evidence.engines).toEqual(['windows_uia']);
    expect(r.evidence.failover).toBe(false);
    expect(r.evidence.used).toBeNull();
    expect(r.evidence.attempts).toHaveLength(1);
  });

  it('does not fail over on a refusal', async () => {
    let secondaryRan = false;
    const r = await executeWithFailover([
      { id: 'windows_uia', execute: () => ({ ok: false, refused: true, code: 'UI_VALUE_READONLY' }) },
      { id: 'win32', verifyIdentity: () => true, execute: () => { secondaryRan = true; return { ok: true, verified: true }; } },
    ]);
    expect(secondaryRan).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('refused');
    expect(r.evidence.failover).toBe(false);
  });

  it('treats a thrown primary as a failure, not a success', async () => {
    const r = await executeWithFailover([
      { id: 'windows_uia', probeEffect: () => 'not_performed', execute: () => { throw new Error('provider crashed'); } },
      { id: 'win32', verifyIdentity: () => true, execute: () => ({ ok: true, verified: true }) },
    ]);
    expect(r.ok).toBe(true);
    expect(r.engine).toBe('win32');
    expect(r.evidence.failed).toBe('windows_uia');
    expect(r.evidence.failover).toBe(true);
  });

  it('bounds the number of engines tried', async () => {
    const ran: string[] = [];
    const engine = (id: 'windows_uia' | 'win32' | 'coordinate') => ({
      id,
      verifyIdentity: () => true,
      execute: () => { ran.push(id); return { ok: false, dispatched: false }; },
    });
    const r = await executeWithFailover([engine('windows_uia'), engine('win32'), engine('coordinate')], { maxEngines: 2 });
    expect(ran).toEqual(['windows_uia', 'win32']);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('exhausted');
  });

  it('engineOrder keeps the primary first and drops duplicate fallbacks', () => {
    const order = engineOrder({ method: 'win32', reason: 'r', fallbacks: ['windows_uia', 'win32', 'coordinate'], confidence: 0.5 });
    expect(order).toEqual(['win32', 'windows_uia', 'coordinate']);
  });

  it('routeAndExecute executes the routed primary and fails over to its fallback', async () => {
    const ran: string[] = [];
    const r = await routeAndExecute({ app: 'notes' }, [
      { id: 'direct_api', execute: () => { ran.push('direct_api'); return { ok: false, dispatched: false }; } },
      { id: 'cli', verifyIdentity: () => true, execute: () => { ran.push('cli'); return { ok: true, verified: true }; } },
    ]);
    expect(r.decision.method).toBe('direct_api');
    expect(ran).toEqual(['direct_api', 'cli']);
    expect(r.ok).toBe(true);
    expect(r.engine).toBe('cli');
    expect(r.evidence.failover).toBe(true);

    // Only the routed primary is implemented → a failure is not a failover.
    const single = await routeAndExecute({ app: 'notes' }, [
      { id: 'direct_api', execute: () => ({ ok: false, dispatched: false }) },
    ]);
    expect(single.ok).toBe(false);
    expect(single.evidence.engines).toEqual(['direct_api']);
    expect(single.evidence.failover).toBe(false);
  });

  it('ranks registered native engines rather than truncating the recommendation before filtering', async () => {
    const result = await routeAndExecute({ hasRef: true }, [
      { id: 'windows_uia', execute: () => ({ ok: false, dispatched: false }) },
      { id: 'win32', verifyIdentity: () => true, execute: () => ({ ok: true, verified: true }) },
    ], { identity });
    expect(result.decision.method).toBe('windows_uia');
    expect(result.evidence.attempted).toEqual(['windows_uia', 'win32']);
    expect(result.evidence.failover).toBe(true);
  });
});
