/**
 * Post-condition verification helpers for desktop actions.
 *
 * Every significant action should have a verifiable post-condition:
 *   - volume change → confirm exact value + mute state
 *   - track change → confirm track in correct player
 *   - button click → confirm expected state change
 *   - settings change → re-read new value
 *   - app launch → confirm process + window
 *   - app close → confirm process terminated
 *
 * This module provides small, pure helpers to compare before/after observations
 * and classify the result as success / partial / failure / unknown / cancelled.
 */

export type OutcomeKind = 'success' | 'partial' | 'failure' | 'unknown' | 'cancelled';

export interface VerificationCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface PostConditionResult {
  kind: OutcomeKind;
  checks: VerificationCheck[];
  summary: string;
}

export function classify(checks: VerificationCheck[]): OutcomeKind {
  if (checks.length === 0) return 'unknown';
  const passed = checks.filter(c => c.passed).length;
  if (passed === checks.length) return 'success';
  if (passed === 0) return 'failure';
  return 'partial';
}

const OUTCOME_RANK: Record<OutcomeKind, number> = { success: 3, partial: 2, failure: 1, unknown: 0, cancelled: 0 };

export function buildResult(checks: VerificationCheck[], override?: OutcomeKind): PostConditionResult {
  // An override may only downgrade: it can never claim more than the checks prove
  // (an all-failed check set cannot become 'partial' or 'success').
  const classified = classify(checks);
  const kind = override !== undefined && OUTCOME_RANK[override] <= OUTCOME_RANK[classified]
    ? override
    : classified;
  const summary = `${kind}: ${checks.filter(c => c.passed).length}/${checks.length} checks passed`;
  return { kind, checks, summary };
}

/**
 * Compare a scalar value before/after.
 * - expected given: success iff `after` equals `expected`, whether or not it had
 *   to move. Setting a value it already has is a successful no-transition (the
 *   operation's semantics are "ends at expected"), and reporting it as failure
 *   makes a retrying caller repeat a mutating action (PC-2).
 * - expected undefined: success iff the value changed (the only thing we can prove).
 * For a state read-back prefer {@link stateChangedTo}, which reports the transition too.
 */
export function valueChanged(
  before: unknown,
  after: unknown,
  expected?: unknown
): VerificationCheck {
  const changed = !Object.is(before, after);
  // NaN is an unreadable read-back, not a value: it can never confirm a match or a change.
  const readable = !(typeof after === 'number' && Number.isNaN(after));
  const matchesExpected =
    expected === undefined ||
    (Object.is(after, expected) && readable && !(typeof expected === 'number' && Number.isNaN(expected)));
  return {
    name: 'value_changed',
    passed: expected === undefined ? (changed && readable) : matchesExpected,
    detail: `before=${String(before)} after=${String(after)} expected=${String(expected)} (changed=${changed})`,
  };
}

/** Confirm a process/window exists (launch verification). */
export function processExists(found: boolean, label: string): VerificationCheck {
  return { name: 'process_exists', passed: found, detail: `${label}: ${found}` };
}

/**
 * Confirm a process/window is gone (close verification).
 * The caller must pass OBSERVED absence (a read-back that found nothing), never
 * "the close command was accepted". Caveat: window-gone is not process-gone —
 * tray/background apps keep their process after the last window closes, so
 * label the check with what was actually observed (e.g. `window 71`).
 */
export function processGone(gone: boolean, label: string): VerificationCheck {
  return { name: 'process_gone', passed: gone, detail: `${label}: gone=${gone}` };
}

/**
 * Confirm an element/object state changed (e.g. toggled).
 * `changed` alone is neither success nor failure: any change passes (including
 * to a wrong state) and an idempotent no-change fails. Pair it with an
 * expected-state check — see {@link stateChangedTo} / {@link activationPostcondition}.
 */
export function stateChanged(before: unknown, after: unknown): VerificationCheck {
  return { name: 'state_changed', passed: !Object.is(before, after), detail: `${String(before)} -> ${String(after)}` };
}

/**
 * Confirm an object ENDS in the expected state, whether or not it had to move.
 * Passes iff `after` equals `expected` — including the idempotent case
 * before===after===expected, which {@link stateChanged} would false-fail.
 * The detail still reports whether a transition happened.
 */
export function stateChangedTo(before: unknown, after: unknown, expected: unknown): VerificationCheck {
  const changed = stateChanged(before, after);
  return {
    name: 'state_changed_to',
    passed: Object.is(after, expected),
    detail: `${String(before)} -> ${String(after)} (transition=${changed.passed}, expected=${String(expected)})`,
  };
}

/**
 * Map a driver verify-ladder effect to a postcondition outcome.
 * Audit: 'suspected_noop' ("almost certainly did nothing") must NOT become
 * 'failure' — that claims a proven failure and invites a blind duplicate retry
 * of a possibly-delivered action. Unproven effects are 'unknown', never success.
 * Only an explicit driver 'confirmed' (driver read the result back) is success.
 */
export function postconditionForEffect(effect: string): PostConditionResult {
  if (effect === 'confirmed') {
    return buildResult([{ name: 'native_input', passed: true, detail: 'confirmed' }]);
  }
  const detail = effect === 'suspected_noop'
    ? 'suspected_noop: effect suspected absent, not proven'
    : `${effect || 'unknown'}: delivered but not read back`;
  return buildResult([{ name: 'native_input', passed: false, detail }], 'unknown');
}

/**
 * Postcondition for activate_window, from an independent read-back of the
 * window state after the focus action had been accepted.
 * - after === 'foreground': success — via a real transition when it was not
 *   foreground before (state_changed check), or idempotently when it already
 *   was (no false failure for an unchanged-but-correct state).
 * - after exists but is not foreground: the transition check (if any) reports
 *   what happened; classified partial/failure, never success.
 * - window unreadable/gone after: 'unknown' — activation may have raced a
 *   close; claiming success (or process_gone) from that would be false.
 * `beforeState` undefined means the pre-read failed; the expected-state check
 * alone still verifies the end state.
 */
export function activationPostcondition(
  beforeState: unknown,
  after: { exists: true; state: unknown } | { exists: false },
  label: string,
): PostConditionResult {
  if (!after.exists) {
    return buildResult([processExists(false, label)], 'unknown');
  }
  const endState = stateChangedTo(beforeState, after.state, 'foreground');
  const checks: VerificationCheck[] = beforeState !== undefined && !Object.is(beforeState, 'foreground')
    ? [stateChanged(beforeState, after.state), endState]
    : [endState];
  return buildResult(checks);
}

/**
 * Postcondition for a window-close action (e.g. Alt+F4), from a read-back of
 * whether the window still exists after the key/input was accepted.
 * Distinguishes "command accepted" from "close executed":
 * - gone=true: success (observed absence, via {@link processGone}).
 * - gone=false: window still present — 'unknown', not failure: a save dialog
 *   or a slow close may still be pending. Never claim success.
 * - gone=null: the read-back itself failed — 'unknown', not success.
 * Note the label should name the window: window-gone does not prove the
 * process exited (see {@link processGone}).
 */
export function closePostcondition(gone: boolean | null, label: string): PostConditionResult {
  if (gone === true) return buildResult([processGone(true, label)]);
  if (gone === false) return buildResult([processGone(false, label)], 'unknown');
  return buildResult([{ name: 'process_gone', passed: false, detail: `${label}: close unverified (read-back failed)` }], 'unknown');
}

/** Timeout/ambiguous → unknown state, never claim success. */
export function timeoutResult(detail: string): PostConditionResult {
  return buildResult([{ name: 'timeout', passed: false, detail }], 'unknown');
}

/** Cancelled operation. */
export function cancelledResult(detail: string): PostConditionResult {
  return buildResult([{ name: 'cancelled', passed: false, detail }], 'cancelled');
}
