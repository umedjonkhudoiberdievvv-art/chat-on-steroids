/**
 * Verify → escalate ladder for desktop input (adapted from Hermes computer-use skill).
 *
 * CoS keeps its own native Windows/macOS/Linux desktop engine as the primary driver.
 * This module adds the Hermes-style structured verdict vocabulary and a bounded
 * escalation stepper on top of the existing native results, without replacing the
 * native owner or its stale-ref/generation protection.
 *
 * Contract:
 *   - Every input action returns a VerifyOutcome with an `effect` field.
 *   - effect='confirmed'  → driver read the result back; done, do not retry.
 *   - effect='unverifiable' → delivered, but confirm by re-observing.
 *   - effect='suspected_noop' → ran but almost certainly did nothing; escalate.
 *   - `escalation` is present only when there is a next rung to try.
 *   - `code` is a structured refusal (stale, background_unavailable, foreground_unsupported, ...).
 *
 * Rungs (in order): element background → fresh verification → pixel background →
 * foreground. Keystrokes verifiably lost on a surface → stop retrying input rungs.
 */

export type Effect = 'confirmed' | 'unverifiable' | 'suspected_noop';

export type DeliveryMode = 'background' | 'foreground';

export type EscalationRecommendation = 'px' | 'foreground';

export interface Escalation {
  recommended: EscalationRecommendation;
  reason: string;
}

export type VerifyCode =
  | 'stale'
  | 'background_unavailable'
  | 'foreground_unsupported'
  | 'ok'
  | 'unknown';

export interface VerifyOutcome {
  /** Structured verdict of the input action. */
  effect: Effect;
  /** Present only when there is a next rung to try. */
  escalation?: Escalation;
  /** Structured refusal code, if any. */
  code?: VerifyCode;
  /** True only on AX read-back confirmation. */
  verified?: boolean;
  /** Optional path label reported by the driver. */
  path?: string;
  /** Free-form driver message. */
  message?: string;
}

export interface LadderState {
  /** Current rung index (0-based). */
  rung: number;
  /** Number of escalation attempts performed. */
  attempts: number;
  /** Whether the surface was observed to swallow synthetic input (stop retrying). */
  inputSwallowed: boolean;
  /** Last outcome. */
  last?: VerifyOutcome;
}

export const MAX_LADDER_ATTEMPTS = 4;

export function initialLadderState(): LadderState {
  return { rung: 0, attempts: 0, inputSwallowed: false };
}

/**
 * Classify a native result into a VerifyOutcome. Native results may already carry
 * `effect`/`escalation`/`code`/`verified`/`path`; this normalizes missing fields
 * and applies conservative defaults (delivered-but-unverified → unverifiable).
 */
export function classifyOutcome(raw: unknown): VerifyOutcome {
  if (!raw || typeof raw !== 'object') {
    return { effect: 'unverifiable', code: 'unknown', message: 'no driver result' };
  }
  const r = raw as Record<string, unknown>;
  const effect: Effect =
    r.effect === 'confirmed' || r.effect === 'unverifiable' || r.effect === 'suspected_noop'
      ? (r.effect as Effect)
      : r.verified === true
        ? 'confirmed'
        : 'unverifiable';
  // An explicit verified:false means the driver did not read the result back; it must
  // downgrade a claimed confirmation (contract: confirmed == read back, done).
  const effective: Effect = r.verified === false && effect === 'confirmed' ? 'unverifiable' : effect;
  const escalationRaw = r.escalation;
  const recommendedRaw = (escalationRaw as any)?.recommended;
  const escalation: Escalation | undefined =
    escalationRaw && typeof escalationRaw === 'object' &&
    (recommendedRaw === 'px' || recommendedRaw === 'foreground') &&
    (escalationRaw as any).reason
      ? {
          recommended: recommendedRaw as EscalationRecommendation,
          reason: String((escalationRaw as any).reason),
        }
      : undefined;
  // `escalation` is present only when there is a next rung: a confirmed effect is done.
  const nextEscalation = effective === 'confirmed' ? undefined : escalation;
  const code: VerifyCode | undefined =
    r.code === 'stale' || r.code === 'background_unavailable' ||
    r.code === 'foreground_unsupported' || r.code === 'ok'
      ? (r.code as VerifyCode)
      : undefined;
  return {
    effect: effective,
    ...(nextEscalation ? { escalation: nextEscalation } : {}),
    ...(code ? { code } : {}),
    ...(typeof r.verified === 'boolean' ? { verified: r.verified as boolean } : {}),
    ...(typeof r.path === 'string' ? { path: r.path } : {}),
    ...(typeof r.message === 'string' ? { message: r.message } : {}),
  };
}

/**
 * Detect a stale-ref/stale-frame condition from a thrown error or result.
 * Returns true when the caller should re-observe instead of retrying.
 */
export function isStaleCondition(errOrResult: unknown): boolean {
  if (errOrResult instanceof Error) {
    const m = errOrResult.message || '';
    return /STALE_(REF|FRAME|SNAPSHOT)|stale/i.test(m);
  }
  if (errOrResult && typeof errOrResult === 'object') {
    const r = errOrResult as Record<string, unknown>;
    if (r.code === 'stale') return true;
    if (typeof r.message === 'string' && /stale/i.test(r.message)) return true;
  }
  return false;
}

/**
 * Decide the next rung given the current state and an outcome.
 * Returns null when the ladder is exhausted or the surface swallows input.
 */
export function nextRung(state: LadderState, outcome: VerifyOutcome): {
  state: LadderState;
  deliveryMode: DeliveryMode | null;
  usePixels: boolean;
  done: boolean;
  reason: string;
} {
  const next: LadderState = { ...state, last: outcome, attempts: state.attempts + 1 };
  // Confirmed → done, never duplicate.
  if (outcome.effect === 'confirmed') {
    return { state: next, deliveryMode: null, usePixels: false, done: true, reason: 'confirmed' };
  }
  // Surface swallows synthetic input → stop retrying input rungs.
  if (state.inputSwallowed) {
    return { state: next, deliveryMode: null, usePixels: false, done: true, reason: 'input_swallowed' };
  }
  // Stale → re-observe, not an escalation.
  if (outcome.code === 'stale' || isStaleCondition(outcome)) {
    return { state: next, deliveryMode: null, usePixels: false, done: true, reason: 'stale_reobserve' };
  }
  if (next.attempts >= MAX_LADDER_ATTEMPTS) {
    return { state: next, deliveryMode: null, usePixels: false, done: true, reason: 'max_attempts' };
  }
  // Suspected noop or background_unavailable → climb.
  const rec = outcome.escalation?.recommended;
  if (outcome.effect === 'suspected_noop' || outcome.code === 'background_unavailable') {
    if (rec === 'foreground' || outcome.code === 'background_unavailable') {
      return { state: { ...next, rung: next.rung + 1 }, deliveryMode: 'foreground', usePixels: false, done: false, reason: 'escalate_foreground' };
    }
    // pixel background
    return { state: { ...next, rung: next.rung + 1 }, deliveryMode: 'background', usePixels: true, done: false, reason: 'escalate_pixels' };
  }
  // unverifiable → ask caller to re-observe; no automatic escalation.
  return { state: next, deliveryMode: null, usePixels: false, done: true, reason: 'unverifiable_reobserve' };
}

/**
 * Mark a surface as swallowing synthetic input (verified-lost keystrokes).
 * After this, nextRung stops retrying input rungs.
 */
export function markInputSwallowed(state: LadderState): LadderState {
  return { ...state, inputSwallowed: true };
}

/**
 * Build a structured result object to merge into a tool result, carrying the
 * verify/escalate verdict fields in a consistent shape.
 */
export function verdictFields(outcome: VerifyOutcome): Record<string, unknown> {
  const out: Record<string, unknown> = { effect: outcome.effect };
  if (outcome.escalation) out.escalation = outcome.escalation;
  if (outcome.code) out.code = outcome.code;
  if (typeof outcome.verified === 'boolean') out.verified = outcome.verified;
  if (outcome.path) out.path = outcome.path;
  if (outcome.message) out.message = outcome.message;
  return out;
}

/**
 * Safe fallback: when an action's result is ambiguous (unknown state after timeout),
 * produce an 'unknown state' verdict instead of claiming success.
 */
export function unknownStateResult(detail: string): VerifyOutcome {
  return { effect: 'unverifiable', code: 'unknown', message: `unknown state: ${detail}` };
}
