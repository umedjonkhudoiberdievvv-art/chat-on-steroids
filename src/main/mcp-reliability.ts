/**
 * MCP reliability: health checks, circuit breaker, controlled restart, connection recovery.
 *
 * Two layers live here:
 *  - Circuit breaker + health check primitives (per-method admission, single
 *    half-open probe, stale-probe protection).
 *  - Failure classification and guarded retry: a retry is only allowed once the
 *    state of the original operation is known. A failure whose outcome is
 *    ambiguous (timeout, disconnect, corrupted response, 5xx) may already have
 *    taken effect on the server, so it is never blindly re-sent: the caller either
 *    proves the operation is idempotent, checks the original operation's state, or
 *    receives an AmbiguousOutcomeError.
 */

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreaker {
  state: CircuitState;
  failures: number;
  successes: number;
  lastFailureAt: number;
  openedAt: number;
  threshold: number;
  resetTimeoutMs: number;
  /**
   * True while a half-open probe is outstanding. `canExecute` sets it and
   * `recordSuccess` / `recordFailure` / `probeResult` clear it, so at most one
   * caller can probe the recovering service at a time.
   */
  probeInFlight: boolean;
  /** Clock value (caller's `now` domain) at which the outstanding probe started. */
  probeStartedAt: number;
  /**
   * Monotonic id of the most recently admitted probe. A probe that outlives its
   * lease can be taken over by another caller; the old probe's late settlement
   * must not clobber the newer one, so token-aware callers pass this to
   * `probeResult` and stale settlements are ignored.
   */
  probeToken: number;
}

export function createCircuitBreaker(threshold = 5, resetTimeoutMs = 30000): CircuitBreaker {
  // Clamp to sane values: a threshold < 1 or a negative reset timeout would make
  // the breaker meaningless (open on any failure / never actually pause calls).
  const t = Number.isFinite(threshold) ? Math.max(1, Math.floor(threshold)) : 1;
  // A zero/negative reset window would let an open breaker probe immediately (never
  // pausing calls); a non-finite value must fall back to the default, not to 0.
  const r = Number.isFinite(resetTimeoutMs) ? Math.max(1, Math.floor(resetTimeoutMs)) : 30000;
  return {
    state: 'closed', failures: 0, successes: 0, lastFailureAt: 0, openedAt: 0,
    threshold: t, resetTimeoutMs: r, probeInFlight: false, probeStartedAt: 0, probeToken: 0,
  };
}

/** Reset window of a breaker, tolerating a corrupted (non-finite) persisted field. */
function resetWindow(cb: CircuitBreaker): number {
  return Number.isFinite(cb.resetTimeoutMs) ? Math.max(1, cb.resetTimeoutMs) : 30000;
}

export function recordSuccess(cb: CircuitBreaker): CircuitBreaker {
  // A success while the breaker is open (an allowed probe after the reset timeout)
  // or half-open must close it and reset the failure count; otherwise a breaker that
  // opened once can never recover even though calls are allowed again.
  // In the closed state a success likewise resets the *consecutive* failure count:
  // callers record a success after every good call, so leaving failures in place
  // would eventually open the breaker from failures scattered over its lifetime.
  if (cb.state !== 'closed') {
    return {
      ...cb, state: 'closed', failures: 0, successes: cb.successes + 1, openedAt: 0,
      probeInFlight: false, probeStartedAt: 0,
    };
  }
  return { ...cb, failures: 0, successes: cb.successes + 1 };
}

export function recordFailure(cb: CircuitBreaker, now: number = Date.now()): CircuitBreaker {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const failures = cb.failures + 1;
  // A failure while half-open means the probe failed: reopen immediately and
  // restart the reset window, however many failures preceded it. In the open
  // state a late failure likewise restarts the window instead of extending a
  // stale one.
  if (cb.state !== 'closed' || failures >= cb.threshold) {
    return {
      ...cb, state: 'open', failures, lastFailureAt: safeNow, openedAt: safeNow,
      probeInFlight: false, probeStartedAt: 0,
    };
  }
  return { ...cb, failures, lastFailureAt: safeNow };
}

/**
 * Admission gate: true when the caller may make a call now.
 *
 * Deliberately stateful for the half-open case. Once the reset timeout has
 * elapsed the breaker transitions open -> half_open and the FIRST caller
 * becomes the single probe; every other caller is rejected until that probe is
 * settled with recordSuccess/recordFailure/probeResult. Without the gate an open
 * breaker admitted unlimited concurrent probes after the reset timeout - the
 * thundering herd the breaker exists to prevent.
 *
 * A probe that never settles (hung caller) must not wedge the breaker forever:
 * once resetTimeoutMs has elapsed since the probe started it is treated as
 * abandoned and the next caller may take it over.
 *
 * Invalid clocks must not wedge the breaker either: a corrupted `openedAt` /
 * `probeStartedAt` (NaN) or a clock that moved backwards makes the elapsed time
 * meaningless. In those cases one probe is admitted - refusing forever is worse
 * than a single extra call.
 */
export function canExecute(cb: CircuitBreaker, now: number = Date.now()): boolean {
  if (cb.state === 'closed') return true;
  if (!Number.isFinite(now)) return false;
  const reset = resetWindow(cb);
  if (cb.state === 'open') {
    const elapsed = now - cb.openedAt;
    if (!Number.isFinite(elapsed) || elapsed >= reset || elapsed < 0) {
      cb.state = 'half_open';
      cb.probeInFlight = true;
      cb.probeStartedAt = now;
      cb.probeToken += 1;
      return true; // this caller is the one allowed probe
    }
    return false;
  }
  // half_open: exactly one probe at a time, unless its lease expired or the
  // lease clock is unusable.
  const lease = now - cb.probeStartedAt;
  if (cb.probeInFlight && Number.isFinite(lease) && lease >= 0 && lease < reset) return false;
  cb.probeInFlight = true;
  cb.probeStartedAt = now;
  cb.probeToken += 1;
  return true;
}

/**
 * Settle a half-open probe. `probeToken` is optional: pass the token read from
 * the breaker right after `canExecute` admitted the probe. A settlement for an
 * older probe (its lease expired and another caller took over) is ignored, so a
 * late failure cannot reopen a breaker a newer probe is already testing.
 */
export function probeResult(cb: CircuitBreaker, success: boolean, now: number = Date.now(), probeToken?: number): CircuitBreaker {
  if (probeToken !== undefined && probeToken !== cb.probeToken) return cb;
  if (success) {
    return {
      ...cb, state: 'closed', failures: 0, successes: cb.successes + 1, openedAt: 0,
      probeInFlight: false, probeStartedAt: 0,
    };
  }
  const safeNow = Number.isFinite(now) ? now : Date.now();
  return {
    ...cb, state: 'open', openedAt: safeNow, lastFailureAt: safeNow,
    probeInFlight: false, probeStartedAt: 0,
  };
}

export interface HealthStatus {
  ok: boolean;
  latencyMs: number;
  error?: string;
  checkedAt: number;
}

/** Best-effort human-readable message for anything that can be thrown. */
function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  try { return String(e); } catch { return 'unknown error'; }
}

export async function healthCheck(fn: () => Promise<void>, timeoutMs = 5000): Promise<HealthStatus> {
  const start = Date.now();
  // A non-finite/zero timeout would make setTimeout fire immediately; fall back
  // to the default probe window instead of hanging or timing out instantly.
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;
  // The timeout timer must be cleared once fn() settles: left pending it held
  // the event loop alive for the full timeout after every fast check.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('health check timeout')), ms); }),
    ]);
    return { ok: true, latencyMs: Date.now() - start, checkedAt: Date.now() };
  } catch (e) {
    // A non-Error throw (string, object, undefined) must still surface a message:
    // `(e as Error).message` was undefined for those, hiding the failure reason.
    return { ok: false, latencyMs: Date.now() - start, error: errorMessage(e), checkedAt: Date.now() };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

/**
 * What a failure tells us about the original operation:
 *  - `mayHaveTakenEffect`: the request may have reached the server and been
 *    applied even though we did not receive a result. Such a failure must be
 *    reconciled (or the operation must be idempotent) before any retry.
 *  - `retryable`: another attempt could plausibly succeed (after reconnect,
 *    backoff, or a state refresh).
 */
export type FailureKind =
  | 'cancelled'
  | 'rate_limited'
  | 'server_error'
  | 'timeout'
  | 'disconnected'
  | 'extension_restart'
  | 'transport_unreachable'
  | 'corrupted_response'
  | 'stale_reference'
  | 'rejected'
  | 'unknown';

export interface FailureInfo {
  kind: FailureKind;
  retryable: boolean;
  mayHaveTakenEffect: boolean;
  /** Server-provided wait (Retry-After) before the next attempt, in milliseconds. */
  retryAfterMs?: number;
  status?: number;
}

/** Typical wrappers around an error: the error itself, its `response`, its `cause`. */
function objectChain(error: unknown, maxDepth = 4): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current) && chain.length < maxDepth * 2) {
    seen.add(current);
    const obj = current as Record<string, unknown>;
    chain.push(obj);
    const response = obj.response;
    if (response && typeof response === 'object' && !seen.has(response)) {
      seen.add(response);
      chain.push(response as Record<string, unknown>);
    }
    current = obj.cause;
  }
  return chain;
}

/** HTTP status carried by an error (directly, on `.response`, or in its message). */
export function httpStatus(error: unknown): number | undefined {
  for (const obj of objectChain(error)) {
    for (const key of ['status', 'statusCode', 'httpStatus']) {
      const value = obj[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 100 && value <= 599) return Math.floor(value);
      if (typeof value === 'string' && /^\d{3}$/.test(value)) return Number(value);
    }
  }
  const match = /\b(?:http|status|statuscode|code)[ :=]+([1-5]\d\d)\b/i.exec(errorMessage(error));
  return match ? Number(match[1]) : undefined;
}

function headerValue(source: Record<string, unknown>, name: string): unknown {
  const headers = source.headers;
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get: (key: string) => unknown }).get(name);
    if (value !== undefined && value !== null) return value;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === name) return value;
    }
  }
  return undefined;
}

function parseRetryAfter(raw: unknown, now: number): number | undefined {
  // Numeric Retry-After is seconds (RFC 9110); an HTTP-date is an absolute time.
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.round(raw * 1000);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
    const at = Date.parse(trimmed);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  return undefined;
}

/** Server-requested delay before retrying (explicit ms field, seconds field, or header). */
export function retryAfterMs(error: unknown, now: number = Date.now()): number | undefined {
  for (const obj of objectChain(error)) {
    const explicit = obj.retryAfterMs;
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) return Math.round(explicit);
    for (const key of ['retryAfter', 'retry_after']) {
      const parsed = parseRetryAfter(obj[key], now);
      if (parsed !== undefined) return parsed;
    }
    const header = parseRetryAfter(headerValue(obj, 'retry-after'), now);
    if (header !== undefined) return header;
  }
  return undefined;
}

const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_INVALID_URL']);
const CONNECTION_LOST_CODES = new Set([
  'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'ERR_STREAM_DESTROYED', 'ERR_SOCKET_CLOSED',
]);
const CANCEL_CODES = new Set(['ABORT_ERR', 'ERR_CANCELED', 'CANCELED', 'CANCELLED']);

function errorCode(error: unknown): string | undefined {
  for (const obj of objectChain(error)) {
    for (const key of ['code', 'errno']) {
      const value = obj[key];
      if (typeof value === 'string' && value) return value.toUpperCase();
    }
  }
  return undefined;
}

function jsonRpcCode(error: unknown): number | undefined {
  for (const obj of objectChain(error)) {
    const nested = obj.error;
    const candidates = [obj.code, nested && typeof nested === 'object' ? (nested as Record<string, unknown>).code : undefined];
    for (const candidate of candidates) {
      if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate <= -32000 && candidate >= -32768) return candidate;
    }
  }
  return undefined;
}

/**
 * True when the failure is the caller cancelling the work. Cancellation is never
 * retried: the caller asked for it to stop.
 */
export function isCancellation(error: unknown): boolean {
  if (error === undefined || error === null) return false;
  for (const obj of objectChain(error)) {
    const name = obj.name;
    if (name === 'AbortError' || name === 'CanceledError' || name === 'CancelledError') return true;
    const code = typeof obj.code === 'string' ? obj.code.toUpperCase() : undefined;
    if (code && CANCEL_CODES.has(code)) return true;
  }
  return /\b(?:aborted|cancelled|canceled)\b/i.test(errorMessage(error));
}

/** Classify any thrown value into a retry/reconciliation decision. Never throws. */
export function classifyFailure(error: unknown): FailureInfo {
  const status = httpStatus(error);
  const after = retryAfterMs(error);
  const withAfter = (info: FailureInfo): FailureInfo => (after !== undefined ? { ...info, retryAfterMs: after } : info);

  if (isCancellation(error)) return { kind: 'cancelled', retryable: false, mayHaveTakenEffect: true };
  // 429 means the request was rejected before processing: repeating it cannot
  // duplicate an effect, so no state check is needed - just honour Retry-After.
  if (status === 429) return withAfter({ kind: 'rate_limited', retryable: true, mayHaveTakenEffect: false, status });
  // 5xx is ambiguous: the gateway may have forwarded the call before failing.
  if (status !== undefined && status >= 500) return withAfter({ kind: 'server_error', retryable: true, mayHaveTakenEffect: true, status });
  if (status !== undefined && status >= 400) return { kind: 'rejected', retryable: false, mayHaveTakenEffect: false, status };

  const code = errorCode(error);
  if (code && UNREACHABLE_CODES.has(code)) return { kind: 'transport_unreachable', retryable: true, mayHaveTakenEffect: false };

  const text = `${errorMessage(error)} ${code ?? ''}`.toLowerCase();
  // Browser-extension bridge restart: the message may or may not have crossed
  // before the service worker died. "Receiving end does not exist" means it never
  // arrived; an invalidated context or a closed port is ambiguous.
  if (/extension context invalidated|receiving end does not exist|message port closed|extension (?:was )?(?:restarted|reloaded|updated)|service worker (?:was )?(?:terminated|restarted|unregistered)|no tab with id/.test(text)) {
    const neverDelivered = /receiving end does not exist|no tab with id/.test(text);
    return { kind: 'extension_restart', retryable: true, mayHaveTakenEffect: !neverDelivered };
  }
  if (error instanceof CorruptToolResponseError || /unexpected end of json|unterminated string|invalid json|malformed (?:json|response)|json parse|parse error|truncated/.test(text)) {
    // The call may have run on the server; only the response was lost/garbled.
    return { kind: 'corrupted_response', retryable: true, mayHaveTakenEffect: true };
  }
  if (error instanceof AttemptTimeoutError || code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT' || /timeout|timed out|deadline exceeded/.test(text)) {
    return { kind: 'timeout', retryable: true, mayHaveTakenEffect: true };
  }
  if (code && CONNECTION_LOST_CODES.has(code)) return { kind: 'disconnected', retryable: true, mayHaveTakenEffect: true };
  if (/not connected|connection (?:closed|lost|reset|refused)|transport (?:closed|error|is not running)|socket hang up|disconnected|network error|fetch failed|other side closed/.test(text)) {
    return { kind: 'disconnected', retryable: true, mayHaveTakenEffect: true };
  }
  // Stale element/window/screenshot references are refused before any input is
  // dispatched, so the operation did not take effect - but it needs a fresh
  // observation before the retry can be authorized.
  if (/stale[_ ](?:element|ref|reference|window|screenshot|frame|ui|snapshot)|element not found|unknown (?:ui )?ref|detached from (?:the )?dom|node is detached/.test(text)) {
    return { kind: 'stale_reference', retryable: true, mayHaveTakenEffect: false };
  }
  const rpc = jsonRpcCode(error);
  if (rpc !== undefined) {
    // MCP/JSON-RPC: -32000 connection closed, -32603 internal, -32001/-32002
    // request timeout / server busy. Everything else (invalid params, unknown
    // method, ...) is a caller error that a retry cannot fix.
    if (rpc === -32000) return { kind: 'disconnected', retryable: true, mayHaveTakenEffect: true };
    if (rpc === -32603 || rpc === -32001 || rpc === -32002) return { kind: 'server_error', retryable: true, mayHaveTakenEffect: true };
    return { kind: 'rejected', retryable: false, mayHaveTakenEffect: false };
  }
  return { kind: 'unknown', retryable: false, mayHaveTakenEffect: true };
}

// ---------------------------------------------------------------------------
// Guarded retry
// ---------------------------------------------------------------------------

/** Result of checking what happened to the original operation before a retry. */
export type ReconcileResult<T> =
  | { state: 'applied'; value?: T }
  | { state: 'not_applied' }
  | { state: 'unknown'; detail?: string };

/** A failure that may already have taken effect and was therefore not retried. */
export class AmbiguousOutcomeError extends Error {
  readonly code = 'AMBIGUOUS_OUTCOME';
  readonly attempts: number;
  readonly original: unknown;
  constructor(message: string, original: unknown, attempts = 1, cause?: unknown) {
    super(message);
    this.name = 'AmbiguousOutcomeError';
    this.original = original;
    this.attempts = attempts;
    if (cause !== undefined) this.cause = cause;
  }
}

/** A single attempt exceeded its deadline; the operation's outcome is unknown. */
export class AttemptTimeoutError extends Error {
  readonly code = 'ATTEMPT_TIMEOUT';
  constructor(timeoutMs: number) {
    super(`attempt timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

/** A tool response was structurally incomplete or invalid. */
export class CorruptToolResponseError extends Error {
  readonly code = 'CORRUPT_TOOL_RESPONSE';
  readonly partial: boolean;
  constructor(reason: string, partial: boolean) {
    super(`CORRUPT_TOOL_RESPONSE: ${reason}`);
    this.name = 'CorruptToolResponseError';
    this.partial = partial;
  }
}

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Return false to stop retrying (e.g. the failure is ambiguous and the call may
   *  already have taken effect, so replaying it would not be idempotent). Default: retry every error. */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
}

export interface RetryAttemptInfo {
  /** 1-based index of the retry about to run. */
  attempt: number;
  delayMs: number;
  error: unknown;
  kind: FailureKind;
}

export interface GuardedRetryOptions<T> extends RetryOptions {
  /**
   * Check the state of the original operation before a retry that could
   * duplicate an effect. Called only for ambiguous failures of non-idempotent
   * work. `applied` returns the reconciled value, `not_applied` authorizes the
   * retry, `unknown` stops with AmbiguousOutcomeError.
   */
  verify?: (error: unknown, attempt: number) => ReconcileResult<T> | Promise<ReconcileResult<T>>;
  /** The operation is safe to repeat (read-only): ambiguous failures retry without verify. */
  idempotent?: boolean;
  /** Cancels the retry loop (including the backoff wait) as soon as it aborts. */
  signal?: AbortSignal;
  /** Reconnect / refresh stale state before the next attempt. */
  beforeRetry?: (error: unknown, attempt: number) => void | Promise<void>;
  onRetry?: (info: RetryAttemptInfo) => void;
  /** Per-attempt deadline; a hung helper becomes a classified timeout instead of hanging the loop. */
  attemptTimeoutMs?: number;
  classify?: (error: unknown) => FailureInfo;
}

interface CoreRetryOptions<T> extends GuardedRetryOptions<T> {
  guarded: boolean;
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? 'The operation was aborted' : String(reason));
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/** Abortable delay: an aborted retry must stop immediately, not after the backoff. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(signal ? abortError(signal) : new Error('aborted')); };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortRace<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AttemptTimeoutError(timeoutMs)), timeoutMs);
  });
  // The attempt may settle (or reject) after the timeout won; keep that late
  // rejection from becoming an unhandled rejection.
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

function ambiguousMessage(error: unknown, detail?: string): string {
  return `AMBIGUOUS_OUTCOME: the operation failed in a way that may already have taken effect (${errorMessage(error)}); `
    + `it was not retried${detail ? `: ${detail}` : ''}. Check the original operation's state before replaying it.`;
}

async function retryCore<T>(fn: () => Promise<T>, opts: CoreRetryOptions<T>): Promise<T> {
  if (!Number.isFinite(opts.maxAttempts) || opts.maxAttempts < 1) {
    throw new Error(`retryWithBackoff: maxAttempts must be >= 1, got ${opts.maxAttempts}`);
  }
  const maxAttempts = Math.floor(opts.maxAttempts);
  const baseDelay = Number.isFinite(opts.baseDelayMs) ? Math.max(0, opts.baseDelayMs) : 0;
  const maxDelay = Number.isFinite(opts.maxDelayMs) ? Math.max(0, opts.maxDelayMs) : baseDelay;
  const signal = opts.signal;
  let lastErr: unknown;
  for (let i = 0; i < maxAttempts; i++) {
    throwIfAborted(signal);
    try {
      const attempt = fn();
      const bounded = opts.attemptTimeoutMs !== undefined && Number.isFinite(opts.attemptTimeoutMs) && opts.attemptTimeoutMs > 0
        ? withTimeout(attempt, opts.attemptTimeoutMs)
        : attempt;
      return await abortRace(bounded, signal);
    } catch (e) {
      lastErr = e;
      if (i >= maxAttempts - 1) break;
      // Cancellation is a caller decision, never a retry trigger. Surface the
      // abort (not the last transport error) when the caller's signal fired.
      if (signal?.aborted) { lastErr = abortError(signal); break; }
      if (isCancellation(e)) break;
      if (opts.shouldRetry?.(e, i) === false) break;
      const info = (opts.classify ?? classifyFailure)(e);
      // An unclassified error is only retried when repeating is provably safe
      // (idempotent read) or the caller is the legacy unguarded helper.
      const retryable = info.retryable || (info.kind === 'unknown' && (opts.idempotent === true || !opts.guarded));
      if (!retryable) break;
      if (opts.guarded && info.mayHaveTakenEffect && !opts.idempotent) {
        // The original operation's state must be known before any re-send.
        if (!opts.verify) throw new AmbiguousOutcomeError(ambiguousMessage(e), e, i + 1);
        let reconciled: ReconcileResult<T>;
        try {
          reconciled = await abortRace(Promise.resolve(opts.verify(e, i)), signal);
        } catch (verifyError) {
          if (isCancellation(verifyError)) throw verifyError;
          throw new AmbiguousOutcomeError(ambiguousMessage(e, 'the state check itself failed'), e, i + 1, verifyError);
        }
        if (reconciled.state === 'applied') return reconciled.value as T;
        if (reconciled.state !== 'not_applied') {
          throw new AmbiguousOutcomeError(ambiguousMessage(e, reconciled.detail ?? 'the state check could not tell whether it ran'), e, i + 1);
        }
      }
      await opts.beforeRetry?.(e, i);
      throwIfAborted(signal);
      const backoff = Math.min(maxDelay, baseDelay * 2 ** i);
      // A server-provided Retry-After wins over our exponential guess, but stays
      // capped so a bogus header cannot pause the caller for hours.
      const delay = Math.max(0, Math.min(maxDelay, info.retryAfterMs ?? backoff));
      await sleep(delay, signal);
      opts.onRetry?.({ attempt: i + 1, delayMs: delay, error: e, kind: info.kind });
    }
  }
  throw lastErr;
}

/**
 * Low-level retry helper. Keeps its historical behaviour: any error is retried
 * unless `shouldRetry` declines. Use `retryToolCall` for work that can have side
 * effects - it refuses to replay an operation whose outcome is unknown.
 */
export async function retryWithBackoff<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  return retryCore(fn, { ...opts, guarded: false });
}

/**
 * Guarded retry for MCP tool calls.
 *
 * A retry only happens after the state of the original operation is established:
 *  - definitely-not-applied failures (429, connect refused, stale reference) retry directly;
 *  - idempotent (read-only) work retries ambiguous failures directly;
 *  - non-idempotent work with an ambiguous failure (timeout, disconnect, corrupted
 *    response, 5xx) calls `verify` first, and is never re-sent without it.
 */
export async function retryToolCall<T>(fn: () => Promise<T>, opts: GuardedRetryOptions<T>): Promise<T> {
  return retryCore(fn, { ...opts, guarded: true });
}

// ---------------------------------------------------------------------------
// Tool response integrity
// ---------------------------------------------------------------------------

export interface ToolResponseEnvelope {
  result?: unknown;
  error?: { code: number; message: string };
}

export type ToolResponseCheck =
  | { ok: true; response: ToolResponseEnvelope }
  | { ok: false; reason: string; partial: boolean };

/**
 * Validate one JSON-RPC/MCP tool response.
 *
 * A response that is cut off mid-stream still parses as *something* (or fails
 * with a truncation-flavoured JSON error), and a half-written `content` array
 * would otherwise be forwarded to the model as if the call succeeded. `partial`
 * marks the cases where the server may simply not have finished writing.
 */
export function checkToolResponse(raw: unknown): ToolResponseCheck {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: `expected a JSON-RPC response object, got ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}`, partial: false };
  }
  const obj = raw as Record<string, unknown>;
  const hasResult = Object.prototype.hasOwnProperty.call(obj, 'result');
  const hasError = Object.prototype.hasOwnProperty.call(obj, 'error');
  if (hasResult && hasError) return { ok: false, reason: 'response carries both result and error', partial: false };
  if (!hasResult && !hasError) return { ok: false, reason: 'response carries neither result nor error', partial: true };
  if (hasError) {
    const error = obj.error;
    if (!error || typeof error !== 'object' || Array.isArray(error)) return { ok: false, reason: 'error is not an object', partial: true };
    const { code, message } = error as Record<string, unknown>;
    if (typeof code !== 'number' || !Number.isFinite(code)) return { ok: false, reason: 'error.code is not a number', partial: true };
    if (typeof message !== 'string') return { ok: false, reason: 'error.message is not a string', partial: true };
    return { ok: true, response: { error: { code, message } } };
  }
  const result = obj.result;
  // `undefined` cannot survive JSON: it means the field was dropped, not returned.
  if (result === undefined) return { ok: false, reason: 'result is undefined (dropped by JSON)', partial: true };
  if (result && typeof result === 'object' && 'content' in result) {
    const content = (result as { content: unknown }).content;
    if (!Array.isArray(content)) return { ok: false, reason: 'result.content is not an array', partial: true };
    for (let i = 0; i < content.length; i++) {
      const item = content[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: `content[${i}] is not an object`, partial: true };
      const entry = item as Record<string, unknown>;
      if (entry.type === 'text') {
        if (typeof entry.text !== 'string') return { ok: false, reason: `content[${i}].text is not a string`, partial: true };
      } else if (entry.type === 'image') {
        if (typeof entry.data !== 'string' || typeof entry.mimeType !== 'string') return { ok: false, reason: `content[${i}] image is missing data/mimeType`, partial: true };
      } else if (typeof entry.type !== 'string') {
        return { ok: false, reason: `content[${i}].type is not a string`, partial: true };
      }
    }
    const isError = (result as { isError?: unknown }).isError;
    if (isError !== undefined && typeof isError !== 'boolean') return { ok: false, reason: 'result.isError is not a boolean', partial: true };
  }
  return { ok: true, response: { result } };
}

/** Parse and validate a raw tool response body, distinguishing truncation from garbage. */
export function parseToolResponse(text: string): ToolResponseCheck {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, reason: 'empty response body', partial: true };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    const message = errorMessage(e);
    const partial = /end of (?:json )?input|unterminated|unexpected end/i.test(message) || !/[}\]]\s*$/.test(text.trim());
    return { ok: false, reason: `invalid JSON: ${message}`, partial };
  }
  return checkToolResponse(raw);
}

// ---------------------------------------------------------------------------
// Recovery queue
// ---------------------------------------------------------------------------

export type QueueTaskState = 'queued' | 'running' | 'unknown' | 'done' | 'failed' | 'cancelled';

export interface RecoveryTask<T = unknown> {
  readonly id: string;
  readonly key?: string;
  readonly state: QueueTaskState;
  readonly attempts: number;
  readonly result?: T;
  readonly error?: unknown;
  readonly promise: Promise<T>;
}

export interface RecoveryTaskInput<T> {
  id?: string;
  /** Dedupe key: enqueueing the same key while a task is pending returns that task. */
  key?: string;
  run: (signal: AbortSignal) => Promise<T>;
  /** Establish what happened to an in-flight call whose outcome is unknown. */
  verify?: (signal: AbortSignal) => Promise<ReconcileResult<T>>;
  /** Read-only work may be repeated after an ambiguous failure without verify. */
  idempotent?: boolean;
  maxAttempts?: number;
}

export interface RecoveryQueueOptions {
  /** Attempts per task, including the first run (default 2: one recovery attempt). */
  maxAttempts?: number;
  /** Re-establish the transport (extension restart / reconnect) before recovery. */
  reconnect?: () => Promise<void>;
}

export interface RecoveryQueue {
  enqueue<T>(input: RecoveryTaskInput<T>): RecoveryTask<T>;
  task(id: string): RecoveryTask | undefined;
  /** Tasks waiting for a slot. */
  size(): number;
  /** Unsettled tasks (queued, running or awaiting reconciliation). */
  pending(): number;
  cancel(id: string): boolean;
  cancelAll(): void;
  /** The transport went away: the in-flight call's outcome becomes unknown. */
  disconnect(reason?: unknown): void;
  /** The transport is back: reconcile unknown tasks, then drain the queue. */
  reconnect(): Promise<void>;
  idle(): Promise<void>;
}

interface InternalTask {
  id: string;
  key?: string;
  state: QueueTaskState;
  attempts: number;
  run: (signal: AbortSignal) => Promise<unknown>;
  verify?: (signal: AbortSignal) => Promise<ReconcileResult<unknown>>;
  idempotent: boolean;
  maxAttempts: number;
  controller: AbortController;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  settled: boolean;
  /** A reconciliation (verify) is already in progress for this task. */
  checking: boolean;
  result?: unknown;
  error?: unknown;
}

function cancelledError(): Error {
  const error = new Error('The operation was cancelled');
  error.name = 'AbortError';
  return error;
}

/**
 * Serial recovery queue for MCP calls.
 *
 * The invariant is the same as the retry helper's, applied across a reconnect:
 * a call that was in flight when the transport died is marked `unknown` and is
 * only re-dispatched after `verify` proves it did not run (or when it is
 * idempotent). Calls that never started stay queued - they cannot have taken
 * effect - and are drained after reconnection. Cancellation drops work instead
 * of letting it run late.
 */
export function createRecoveryQueue(options: RecoveryQueueOptions = {}): RecoveryQueue {
  const defaultMaxAttempts = Number.isFinite(options.maxAttempts) && (options.maxAttempts ?? 0) >= 1 ? Math.floor(options.maxAttempts!) : 2;
  const tasks = new Map<string, InternalTask>();
  const queue: InternalTask[] = [];
  const idleWaiters: Array<() => void> = [];
  let running: InternalTask | null = null;
  let pumping = false;
  let online = true;
  let sequence = 0;

  const pendingCount = (): number => {
    let count = 0;
    for (const task of tasks.values()) if (!task.settled) count += 1;
    return count;
  };
  const notify = (): void => {
    if (pendingCount() !== 0) return;
    for (const waiter of idleWaiters.splice(0)) waiter();
  };
  const settle = (task: InternalTask, state: QueueTaskState, value?: unknown, error?: unknown): void => {
    if (task.settled) return;
    task.settled = true;
    task.state = state;
    if (state === 'done') {
      task.result = value;
      task.resolve(value);
    } else {
      task.error = error;
      task.reject(error);
    }
    notify();
  };
  const facade = <T>(task: InternalTask): RecoveryTask<T> => ({
    id: task.id,
    get key() { return task.key; },
    get state() { return task.state; },
    get attempts() { return task.attempts; },
    get result() { return task.result as T | undefined; },
    get error() { return task.error; },
    promise: task.promise as Promise<T>,
  });

  async function resolveUnknown(task: InternalTask): Promise<void> {
    if (task.settled || task.state !== 'unknown' || task.checking) return;
    task.checking = true;
    try {
      if (task.verify) {
        let reconciled: ReconcileResult<unknown>;
        try {
          reconciled = await task.verify(task.controller.signal);
        } catch (verifyError) {
          // A state check interrupted by another disconnect stays unknown so the
          // next reconnect can retry it; it must not be reported as a final failure.
          if (!online) { task.error = verifyError; return; }
          settle(task, 'failed', undefined, new AmbiguousOutcomeError(
            ambiguousMessage(task.error, 'the state check itself failed'), task.error, task.attempts, verifyError));
          return;
        }
        // A cancel (or another settlement) may have landed while verify ran.
        if (task.settled) return;
        if (reconciled.state === 'applied') { settle(task, 'done', reconciled.value); return; }
        if (reconciled.state === 'not_applied') {
          if (task.attempts >= task.maxAttempts) { settle(task, 'failed', undefined, task.error); return; }
          task.state = 'queued';
          queue.unshift(task);
          return;
        }
        settle(task, 'failed', undefined, new AmbiguousOutcomeError(
          ambiguousMessage(task.error, reconciled.detail ?? 'the state check could not tell whether it ran'), task.error, task.attempts));
        return;
      }
      if (task.idempotent) {
        if (task.attempts >= task.maxAttempts) { settle(task, 'failed', undefined, task.error); return; }
        task.state = 'queued';
        queue.unshift(task);
        return;
      }
      // Unknown outcome and no way to check it: never re-send.
      settle(task, 'failed', undefined, new AmbiguousOutcomeError(
        ambiguousMessage(task.error, 'no state check is available'), task.error, task.attempts));
    } finally {
      task.checking = false;
    }
  }

  async function handleFailure(task: InternalTask, error: unknown): Promise<void> {
    if (task.settled) return;
    // A disconnect already marked this call unknown; keep it for recovery, even
    // if the abort surfaced as a cancellation.
    if (task.state === 'unknown') { task.error = error; return; }
    if (isCancellation(error)) { settle(task, 'cancelled', undefined, error); return; }
    if (!online) { task.state = 'unknown'; task.error = error; return; }
    const info = classifyFailure(error);
    if (!info.retryable && !(task.idempotent && info.kind === 'unknown')) {
      settle(task, 'failed', undefined, error);
      return;
    }
    if (info.mayHaveTakenEffect && !task.idempotent) {
      task.state = 'unknown';
      task.error = error;
      await resolveUnknown(task);
      return;
    }
    if (task.attempts >= task.maxAttempts) { settle(task, 'failed', undefined, error); return; }
    task.state = 'queued';
    queue.unshift(task);
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (online) {
        const next = queue.shift();
        if (!next) break;
        if (next.state !== 'queued' || next.settled) continue;
        running = next;
        next.state = 'running';
        next.attempts += 1;
        try {
          const value = await next.run(next.controller.signal);
          // Even if a disconnect marked it unknown meanwhile, a resolved call
          // proves it took effect: settle as done instead of re-running it.
          settle(next, 'done', value);
        } catch (error) {
          await handleFailure(next, error);
        } finally {
          if (running === next) running = null;
        }
      }
    } finally {
      pumping = false;
    }
  }

  return {
    enqueue<T>(input: RecoveryTaskInput<T>): RecoveryTask<T> {
      if (input.key !== undefined) {
        for (const existing of tasks.values()) {
          if (existing.key === input.key && !existing.settled) return facade<T>(existing);
        }
      }
      const id = input.id ?? `task-${++sequence}`;
      if (tasks.has(id)) throw new Error(`queue task id already exists: ${id}`);
      let resolve!: (value: unknown) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
      const maxAttempts = Number.isFinite(input.maxAttempts) && (input.maxAttempts ?? 0) >= 1 ? Math.floor(input.maxAttempts!) : defaultMaxAttempts;
      const task: InternalTask = {
        id, key: input.key, state: 'queued', attempts: 0,
        run: input.run as (signal: AbortSignal) => Promise<unknown>,
        verify: input.verify as ((signal: AbortSignal) => Promise<ReconcileResult<unknown>>) | undefined,
        idempotent: input.idempotent === true,
        maxAttempts,
        controller: new AbortController(),
        promise, resolve, reject, settled: false, checking: false,
      };
      // The returned promise is the caller's to handle; the queue itself never
      // awaits it, so a caller that ignores a failure still gets the rejection.
      tasks.set(id, task);
      queue.push(task);
      void pump();
      return facade<T>(task);
    },
    task(id: string): RecoveryTask | undefined {
      const task = tasks.get(id);
      return task ? facade(task) : undefined;
    },
    size(): number { return queue.length; },
    pending: pendingCount,
    cancel(id: string): boolean {
      const task = tasks.get(id);
      if (!task || task.settled) return false;
      task.state = 'cancelled';
      settle(task, 'cancelled', undefined, cancelledError());
      task.controller.abort(cancelledError());
      return true;
    },
    cancelAll(): void {
      for (const id of [...tasks.keys()]) this.cancel(id);
    },
    disconnect(reason?: unknown): void {
      online = false;
      if (running && !running.settled) {
        running.state = 'unknown';
        if (reason !== undefined) running.error = reason;
        running.controller.abort(reason);
      }
    },
    async reconnect(): Promise<void> {
      if (online) return;
      online = true;
      await options.reconnect?.();
      for (const task of [...tasks.values()]) {
        if (task.state === 'unknown') await resolveUnknown(task);
      }
      await pump();
    },
    idle(): Promise<void> {
      if (pendingCount() === 0) return Promise.resolve();
      return new Promise<void>(resolve => idleWaiters.push(resolve));
    },
  };
}
