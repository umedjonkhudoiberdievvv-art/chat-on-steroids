import { describe, it, expect } from 'vitest';
import { classifyOutcome, verdictFields } from '../src/main/computer/verify-ladder';
import { route, recordOutcome } from '../src/main/computer/computer-use-router';
import { buildResult, valueChanged } from '../src/main/computer/postconditions';

// A09 independent QA hunt (CoS 2.1.64): every test in this file is expected
// to FAIL on the current tree and names a reproducible behaviour defect.

describe('qa-hunt verify-ladder', () => {
  it('VL-1 bogus escalation.recommended enum is passed through unvalidated', () => {
    const o = classifyOutcome({ effect: 'suspected_noop', escalation: { recommended: 'launch_missiles', reason: 'r' } });
    // EscalationRecommendation is only 'px' | 'foreground'; anything else must be dropped.
    expect(o.escalation).toBeUndefined();
  });

  it('VL-2 confirmed outcome keeps a contradictory escalation (contract: escalation only when a next rung exists)', () => {
    const o = classifyOutcome({ effect: 'confirmed', escalation: { recommended: 'px', reason: 'r' } });
    expect(o.escalation).toBeUndefined();
    expect(verdictFields(o).escalation).toBeUndefined();
  });

  it('VL-3 explicit verified=false does not downgrade a confirmed effect', () => {
    const o = classifyOutcome({ effect: 'confirmed', verified: false });
    // Production (tools-desktop-windows) treats effect==='confirmed' as passed,
    // so a driver result that says verified=false must not surface as confirmed.
    expect(o.effect).toBe('unverifiable');
  });
});

describe('qa-hunt computer-use-router', () => {
  it('RL-1 out-of-range history success (>1) promotes last-resort coordinate input to primary', () => {
    const d = route({ history: { coordinate: { success: 5, samples: 100 } } });
    expect(d.method).not.toBe('coordinate');
  });

  it('RL-2 NaN history success yields a non-finite confidence (documented 0..1)', () => {
    const d = route({ history: { direct_api: { success: Number.NaN, samples: 10 } } });
    expect(Number.isFinite(d.confidence)).toBe(true);
    expect(d.confidence).toBeGreaterThanOrEqual(0);
    expect(d.confidence).toBeLessThanOrEqual(1);
  });

  it('RL-3 recordOutcome with negative samples produces a non-finite success rate (documented 0..1)', () => {
    const h = recordOutcome({ cos_desktop: { success: 0.5, samples: -1 } }, 'cos_desktop', true);
    expect(Number.isFinite(h.cos_desktop!.success)).toBe(true);
    expect(h.cos_desktop!.success).toBeGreaterThanOrEqual(0);
    expect(h.cos_desktop!.success).toBeLessThanOrEqual(1);
  });
});

describe('qa-hunt postconditions', () => {
  it('PC-1 buildResult override can upgrade all-failed checks to success', () => {
    const r = buildResult([{ name: 'x', passed: false }], 'success');
    expect(r.kind).not.toBe('success');
  });

  it('PC-2 value already at the expected value fails the post-condition (idempotent retry would re-toggle)', () => {
    // Setting volume to 50 when it is already 50 satisfies "value is 50";
    // reporting failure here makes a retrying caller repeat a mutating action.
    expect(valueChanged(50, 50, 50).passed).toBe(true);
  });
});
