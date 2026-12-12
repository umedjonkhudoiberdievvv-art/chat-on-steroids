/**
 * Computer Use Router — single entry point for choosing how to execute a desktop
 * operation among the available capabilities.
 *
 * Does NOT start all engines at once. Picks one method based on:
 *   - app support (does this app expose UIA / direct API / browser DOM?)
 *   - element availability (is there a fresh ref?)
 *   - call cost and latency
 *   - previous experience (success rate per method/app)
 *   - need for visual verification
 *   - risk of unintended action
 *
 * Preference order (highest to lowest):
 *   1. direct API / CLI (cheapest, deterministic)
 *   2. browser DOM / CDP (for browser content)
 *   3. UI Automation / native ref (semantic, background-capable)
 *   4. Win32 / native input (coordinate-free)
 *   5. multi-cursor / multi-agent (parallel, only when independent)
 *   6. computer vision / OCR (expensive, last resort)
 *   7. coordinate input (least reliable)
 *
 * Native CoS Desktop owns Windows control; retired engines are not candidates.
 */

import type { Effect } from './verify-ladder.js';

export type RouteMethod =
  | 'direct_api'
  | 'cli'
  | 'browser_dom'
  | 'browser_cdp'
  | 'agent_browser'
  | 'vercel_agent_desktop'
  | 'cua_driver'
  | 'cos_desktop'
  | 'windows_uia'
  | 'win32'
  | 'computer_vision'
  | 'ocr'
  | 'coordinate'
  | 'multi_cursor'
  | 'multi_agent';

export interface RouteContext {
  /** Target application identity (process name / AUMID / path). */
  app?: string;
  /** Whether a fresh semantic ref is available for the target element. */
  hasRef?: boolean;
  /** Whether the target is a browser and the operation concerns page content. */
  browserContent?: boolean;
  /** Whether the operation is a pure state read (no input). */
  readOnly?: boolean;
  /** Whether visual verification is required. */
  needsVisual?: boolean;
  /** Whether the task is independent and can run in parallel. */
  independent?: boolean;
  /** Previously recorded success rates per method for this app (0..1). */
  history?: Partial<Record<RouteMethod, { success: number; samples: number }>>;
  /** Risk level of an unintended action (0..1). */
  risk?: number;
  /** Mechanisms actually registered for this particular operation. */
  availableMethods?: readonly RouteMethod[];
}

export interface RouteDecision {
  method: RouteMethod;
  reason: string;
  /** Ordered fallbacks if the primary fails. */
  fallbacks: RouteMethod[];
  /** Confidence in the primary choice (0..1). */
  confidence: number;
}

const BASE_PREFERENCE: RouteMethod[] = [
  'direct_api',
  'cli',
  'browser_dom',
  'browser_cdp',
  'agent_browser',
  'windows_uia',
  'win32',
  'cos_desktop',
  'cua_driver',
  'multi_cursor',
  'multi_agent',
  'computer_vision',
  'ocr',
  'coordinate',
];

/** Clamp to [0,1]; non-finite input falls back to `fallback`. */
function clamp01(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : fallback;
}

/** Sample count as a non-negative finite integer (garbage → 0). */
function sanitizeSamples(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function route(ctx: RouteContext): RouteDecision {
  const candidates = new Set<RouteMethod>(BASE_PREFERENCE);
  if (ctx.availableMethods) {
    const available = new Set(ctx.availableMethods);
    for (const method of candidates) if (!available.has(method)) candidates.delete(method);
  }

  // Browser content → DOM/CDP first; drop generic direct/cli (page ops go through DOM).
  if (ctx.browserContent) {
    candidates.delete('coordinate');
    candidates.delete('direct_api');
    candidates.delete('cli');
  } else {
    candidates.delete('browser_dom');
    candidates.delete('browser_cdp');
    candidates.delete('agent_browser');
  }

  // Read-only → prefer semantic/API methods; drop input-only methods.
  if (ctx.readOnly) {
    candidates.delete('coordinate');
    candidates.delete('multi_cursor');
  }

  // No ref → drop ref-dependent semantic methods (they can still capture first).
  if (ctx.hasRef === false) {
    // keep windows_uia (can capture), but lower preference handled below
  }

  // High risk → avoid coordinate/cv (unreliable), prefer semantic.
  if ((ctx.risk ?? 0) > 0.5) {
    candidates.delete('coordinate');
    candidates.delete('computer_vision');
  }

  // Independent parallel task → allow multi-agent/cursor.
  if (!ctx.independent) {
    candidates.delete('multi_cursor');
    candidates.delete('multi_agent');
  }

  // Score each candidate by historical success (if available) + base preference.
  const baseIndex = (m: RouteMethod) => BASE_PREFERENCE.indexOf(m);
  const score = (m: RouteMethod): number => {
    const hist = ctx.history?.[m];
    // History is untrusted persisted data: clamp success to [0,1] and treat
    // non-finite/garbage as "no evidence" rather than letting it dominate.
    const histScore = hist && sanitizeSamples(hist.samples) > 0 ? clamp01(hist.success, 0.5) : 0.5;
    // lower baseIndex = higher preference; convert to 0..1
    const prefScore = 1 - baseIndex(m) / BASE_PREFERENCE.length;
    // visual need boosts cv/ocr slightly
    const visualBoost = ctx.needsVisual && (m === 'computer_vision' || m === 'ocr') ? 0.1 : 0;
    return prefScore * 0.6 + histScore * 0.3 + visualBoost + (ctx.hasRef && (m === 'windows_uia' || m === 'cos_desktop') ? 0.05 : 0);
  };

  const ordered = [...candidates].sort((a, b) => score(b) - score(a));
  const primary = ordered[0] ?? 'cos_desktop';
  const fallbacks = ordered.slice(1, 4);

  // Confidence: higher when history has samples and primary has clear lead.
  const lead = ordered.length > 1 ? score(ordered[0]!) - score(ordered[1]!) : 0.5;
  const histSamples = sanitizeSamples(ctx.history?.[primary]?.samples);
  // Documented contract is 0..1: clamp so NaN/Infinity history can't leak out.
  const confidence = clamp01(0.4 + lead + Math.min(histSamples, 20) / 100);

  const reason = `selected ${primary} (app=${ctx.app ?? 'any'}, ref=${ctx.hasRef ?? 'unknown'}, risk=${ctx.risk ?? 0}, browserContent=${!!ctx.browserContent})`;

  return { method: primary, reason, fallbacks, confidence };
}

/**
 * Record an outcome for a method/app to inform future routing.
 * Caller persists this (e.g. in memory store); here we just return the updated history.
 */
export function recordOutcome(
  history: RouteContext['history'],
  method: RouteMethod,
  success: boolean
): NonNullable<RouteContext['history']> {
  const h = { ...(history ?? {}) };
  const prev = h[method] ?? { success: 0.5, samples: 0 };
  // Persisted history is untrusted: a negative/non-finite sample count or a
  // non-finite rate would otherwise yield Infinity/NaN after the update.
  const prevSamples = sanitizeSamples(prev.samples);
  const prevSuccess = clamp01(prev.success, 0.5);
  const samples = prevSamples + 1;
  const successRate = clamp01((prevSuccess * prevSamples + (success ? 1 : 0)) / samples, 0.5);
  h[method] = { success: successRate, samples };
  return h;
}

/*
 * Engine failover.
 *
 * `route()` only recommends a method; this is the part that actually runs one
 * mechanism and, when it genuinely fails, retries the same logical action on a
 * *different independent* engine. Safety invariants:
 *
 *   - Independence is by mechanism id. A second strategy on the same engine
 *     (invoke → toggle on windows_uia) is a strategy switch, NOT a failover.
 *   - The target identity (process/window/element) is re-verified immediately
 *     before every engine after the first; without that proof the router refuses
 *     to act rather than writing into a stale target.
 *   - A non-idempotent action is never repeated when the first engine dispatched
 *     it and the effect cannot be proven absent: 'performed' or 'unknown' stops
 *     the chain (the latter fails closed).
 *   - A refusal (read-only, permission, owner mismatch) is never a failover
 *     trigger: another engine would only bypass the refusal.
 *   - Success requires a verified delivery. An unverified or possibly-delivered
 *     action is reported as not ok, never as success.
 */

/** Target identity that a failover engine must re-verify before it may act. */
export interface TargetIdentity {
  /** Process id or name of the application that owns the target. */
  process?: string | number;
  /** Native window handle/id the element was resolved from. */
  window?: number;
  /** Runtime element identity (ref / runtime key) captured at observation time. */
  element?: string;
}

/** Whether an earlier attempt may already have delivered the action. */
export type PerformedState = 'performed' | 'not_performed' | 'unknown';

/** Result reported by one engine. */
export interface EngineOutcome {
  ok: boolean;
  /** True only when the engine read the effect back. */
  verified?: boolean;
  effect?: Effect;
  /** Whether the engine actually dispatched input. Omitted means "assume yes". */
  dispatched?: boolean;
  /** A refusal (permission, read-only, identity) must never trigger failover. */
  refused?: boolean;
  code?: string;
  message?: string;
}

/** One concrete engine implementation the router can run. */
export interface FailoverEngine {
  /** Independent mechanism identity. Repeating an id is the same engine, never a failover. */
  id: RouteMethod;
  /** Technique inside that engine (e.g. an invoke vs toggle pattern). */
  strategy?: string;
  /**
   * Re-check process/window/element identity immediately before acting.
   * Required for every engine after the first: without it the router refuses to act.
   */
  verifyIdentity?: (expected: TargetIdentity) => boolean | Promise<boolean>;
  /** Probe whether the action already landed after a failed attempt. */
  probeEffect?: () => PerformedState | Promise<PerformedState>;
  /** Execute the action exactly once. */
  execute: () => EngineOutcome | Promise<EngineOutcome>;
}

export type FailoverAttemptOutcome = 'succeeded' | 'failed' | 'refused' | 'skipped';

export interface FailoverAttempt {
  engine: RouteMethod;
  strategy?: string;
  outcome: FailoverAttemptOutcome;
  reason?: string;
}

export interface FailoverEvidence {
  /** Independent engines considered, after collapsing repeated ids. */
  engines: RouteMethod[];
  attempted: RouteMethod[];
  /** The engine that failed before the successful one (first failure). */
  failed: RouteMethod | null;
  used: RouteMethod | null;
  /** The first engine may have delivered the action without proof. */
  partial: boolean;
  /** True only when a different independent engine delivered the verified action. */
  failover: boolean;
  verified: boolean;
  attempts: FailoverAttempt[];
}

export interface FailoverResult {
  /** True only for a verified delivery; unverified or possibly-delivered is never ok. */
  ok: boolean;
  engine: RouteMethod | null;
  evidence: FailoverEvidence;
  reason: string;
  message?: string;
}

export interface FailoverOptions {
  /** Expected target identity, re-verified before every engine after the first. */
  identity?: TargetIdentity;
  /** Hard bound on independent engines tried (default 3). */
  maxEngines?: number;
}

/** A delivery counts as success only when the engine proved the effect. */
function outcomeSucceeded(outcome: EngineOutcome): boolean {
  if (outcome.ok !== true) return false;
  // An explicit verified:false downgrades even a claimed confirmation.
  if (outcome.verified === false) return false;
  return outcome.verified === true || outcome.effect === 'confirmed';
}

/**
 * Execute an action on the first engine and fail over to the next independent
 * mechanism only when the action provably did not land. See the invariants above.
 */
export async function executeWithFailover(
  engines: readonly FailoverEngine[],
  options: FailoverOptions = {}
): Promise<FailoverResult> {
  // Independence is by mechanism id: keep only the first entry per engine so a
  // repeated id (a different strategy on the same engine) can never look like a
  // second mechanism.
  const independent: FailoverEngine[] = [];
  for (const engine of engines) {
    if (!independent.some((seen) => seen.id === engine.id)) independent.push(engine);
  }
  const maxEngines = Math.max(1, Math.min(options.maxEngines ?? 3, independent.length));
  const planned = independent.slice(0, maxEngines);
  const attempts: FailoverAttempt[] = [];
  const evidence: FailoverEvidence = {
    engines: planned.map((engine) => engine.id),
    attempted: [],
    failed: null,
    used: null,
    partial: false,
    failover: false,
    verified: false,
    attempts,
  };
  const identity: TargetIdentity = options.identity ?? {};

  if (planned.length === 0) {
    return { ok: false, engine: null, evidence, reason: 'no_engine' };
  }

  let lastMessage: string | undefined;
  for (let index = 0; index < planned.length; index += 1) {
    const engine = planned[index]!;
    const isFailover = index > 0;

    // Identity proof is mandatory before an alternative engine may act: a stale
    // window or element must never receive the retried input.
    if (isFailover) {
      if (!engine.verifyIdentity) {
        attempts.push({ engine: engine.id, strategy: engine.strategy, outcome: 'skipped', reason: 'identity_unverified' });
        return { ok: false, engine: null, evidence, reason: 'identity_unverified' };
      }
      let identityOk = false;
      try {
        identityOk = (await engine.verifyIdentity(identity)) === true;
      } catch {
        identityOk = false;
      }
      if (!identityOk) {
        attempts.push({ engine: engine.id, strategy: engine.strategy, outcome: 'skipped', reason: 'identity_mismatch' });
        return { ok: false, engine: null, evidence, reason: 'identity_mismatch' };
      }
    }

    evidence.attempted.push(engine.id);
    let outcome: EngineOutcome;
    try {
      outcome = await engine.execute();
    } catch (error) {
      // A thrown engine is a failure, never a success. Dispatch is unknown.
      outcome = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    lastMessage = outcome.message ?? lastMessage;

    if (outcomeSucceeded(outcome)) {
      attempts.push({ engine: engine.id, strategy: engine.strategy, outcome: 'succeeded' });
      evidence.used = engine.id;
      evidence.verified = true;
      evidence.failover = isFailover;
      return {
        ok: true,
        engine: engine.id,
        evidence,
        reason: isFailover ? 'failover_verified' : 'primary_verified',
        ...(lastMessage ? { message: lastMessage } : {}),
      };
    }

    if (outcome.refused) {
      attempts.push({ engine: engine.id, strategy: engine.strategy, outcome: 'refused', reason: outcome.code ?? 'refused' });
      evidence.failed = evidence.failed ?? engine.id;
      return {
        ok: false,
        engine: null,
        evidence,
        reason: 'refused',
        ...(lastMessage ? { message: lastMessage } : {}),
      };
    }

    attempts.push({ engine: engine.id, strategy: engine.strategy, outcome: 'failed', reason: outcome.code });
    evidence.failed = evidence.failed ?? engine.id;

    // Idempotency guard: if the engine dispatched (or it cannot prove it did
    // not), only a probe that proves the effect absent authorises a retry.
    const dispatched = outcome.dispatched !== false;
    let performed: PerformedState = dispatched ? 'unknown' : 'not_performed';
    if (dispatched && engine.probeEffect) {
      try {
        performed = await engine.probeEffect();
      } catch {
        performed = 'unknown';
      }
    }
    if (performed === 'performed') {
      // It landed but was not verified: never repeat it, never claim success.
      evidence.partial = true;
      return {
        ok: false,
        engine: null,
        evidence,
        reason: 'already_performed_unverified',
        ...(lastMessage ? { message: lastMessage } : {}),
      };
    }
    if (performed === 'unknown') {
      // No proof the action did not land, so no second engine may run.
      evidence.partial = true;
      return {
        ok: false,
        engine: null,
        evidence,
        reason: 'effect_unknown',
        ...(lastMessage ? { message: lastMessage } : {}),
      };
    }
    // 'not_performed' → the next independent engine may try.
  }

  return {
    ok: false,
    engine: null,
    evidence,
    reason: 'exhausted',
    ...(lastMessage ? { message: lastMessage } : {}),
  };
}

/** Ordered engine ids a route decision authorises: primary first, then fallbacks, no duplicates. */
export function engineOrder(decision: RouteDecision): RouteMethod[] {
  const order: RouteMethod[] = [];
  for (const method of [decision.method, ...decision.fallbacks]) {
    if (!order.includes(method)) order.push(method);
  }
  return order;
}

/**
 * Route a context and actually execute the decision: the chosen primary first,
 * then its independent fallbacks, under the failover invariants above. Engines
 * that are not implemented are skipped; the decision is returned as evidence.
 */
export async function routeAndExecute(
  ctx: RouteContext,
  engines: readonly FailoverEngine[],
  options: FailoverOptions = {}
): Promise<FailoverResult & { decision: RouteDecision }> {
  const decision = route({ ...ctx, availableMethods: engines.map((engine) => engine.id).filter((id) => !ctx.availableMethods || ctx.availableMethods.includes(id)) });
  const byId = new Map<RouteMethod, FailoverEngine>();
  for (const engine of engines) {
    if (!byId.has(engine.id)) byId.set(engine.id, engine);
  }
  const ordered: FailoverEngine[] = [];
  for (const method of engineOrder(decision)) {
    const engine = byId.get(method);
    if (engine && BASE_PREFERENCE.includes(method) && (!ctx.availableMethods || ctx.availableMethods.includes(method))) ordered.push(engine);
  }
  const result = await executeWithFailover(ordered, options);
  return { ...result, decision };
}
