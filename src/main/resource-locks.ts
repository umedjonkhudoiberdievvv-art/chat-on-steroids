/**
 * Multi-agent / multi-cursor coordination: resource locks.
 *
 * Locks are applied only where there is a genuinely shared mutable resource.
 * Independent tasks are NOT serialized through a global lock.
 *
 * Acquisition is fail-fast (try-lock): a contended caller gets `false`
 * immediately instead of queueing, so this manager can never deadlock.
 * Callers that retry on failure own their retry policy (and its starvation
 * risk); the manager only guarantees that a lock whose owner never
 * releases — crashed caller, hung invoke, torn-down session — expires
 * after its TTL instead of blocking the resource forever. The default TTL
 * is twice the desktop helper's 30 s request timeout (HELPER_TIMEOUT_MS in
 * computer/index.ts), so a live holder can never expire mid-action through
 * the production caller, while a leaked lock starves others for at most
 * one TTL window. Re-acquiring as the same owner refreshes the lease.
 */

export interface Lock {
  resource: string;
  owner: string;
  acquiredAt: number;
  /** How many overlapping calls of the same owner hold this resource. */
  depth: number;
  /** Clock value (caller's `now` domain) at which this lock expires. */
  expiresAt: number;
  /** Lease length granted to the current depth, kept so a release can renew it. */
  ttlMs: number;
}

/** Default lease: 2x the 30 s desktop-helper request timeout. */
export const DEFAULT_LOCK_TTL_MS = 60_000;

/** A lease must always end: a caller-supplied TTL beyond a day would recreate
 *  the permanent leak the TTL exists to prevent. */
export const MAX_LOCK_TTL_MS = 24 * 60 * 60_000;

export class ResourceLockManager {
  private locks = new Map<string, Lock>();

  /** Drop every lock whose lease has lapsed in the caller's clock domain. */
  private prune(now: number): void {
    for (const [resource, lock] of this.locks) {
      if (now >= lock.expiresAt) this.locks.delete(resource);
    }
  }

  acquire(resource: string, owner: string, now: number = Date.now(), ttlMs: number = DEFAULT_LOCK_TTL_MS): boolean {
    if (!resource || !owner) return false;
    const requested = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_LOCK_TTL_MS;
    const ttl = Math.min(requested, MAX_LOCK_TTL_MS);
    // A non-finite clock would make expiresAt NaN, which never compares as expired:
    // the lock would leak forever. Fall back to the real clock.
    const clock = Number.isFinite(now) ? now : Date.now();
    this.prune(clock);
    const existing = this.locks.get(resource);
    if (existing && existing.owner !== owner) return false;
    // Same owner re-enters: count it, so one overlapping call finishing early
    // cannot release the resource while the other is still using it. The
    // lease refreshes (heartbeat): re-entry is proof the owner is alive, so
    // an actively reused lock must not lapse under its live holder.
    this.locks.set(resource, existing
      ? { ...existing, depth: existing.depth + 1, acquiredAt: clock, expiresAt: clock + ttl, ttlMs: ttl }
      : { resource, owner, acquiredAt: clock, depth: 1, expiresAt: clock + ttl, ttlMs: ttl });
    return true;
  }

  release(resource: string, owner: string, now: number = Date.now()): boolean {
    if (!resource || !owner) return false;
    const clock = Number.isFinite(now) ? now : Date.now();
    this.prune(clock);
    const existing = this.locks.get(resource);
    // Owner check first: a stale holder releasing after its lease lapsed
    // (and the resource was re-acquired by someone else) finds either no
    // lock or a different owner, and must not free the new holder's lock.
    if (!existing || existing.owner !== owner) return false;
    if (existing.depth > 1) {
      // A release proves the owner is alive: renew the remaining overlapping
      // call's lease so the call that just finished cannot let it lapse.
      this.locks.set(resource, { ...existing, depth: existing.depth - 1, expiresAt: clock + existing.ttlMs });
      return true;
    }
    this.locks.delete(resource);
    return true;
  }

  isLocked(resource: string, now: number = Date.now()): boolean {
    this.prune(now);
    return this.locks.has(resource);
  }

  ownerOf(resource: string, now: number = Date.now()): string | undefined {
    this.prune(now);
    return this.locks.get(resource)?.owner;
  }

  releaseAll(owner: string, now: number = Date.now()): number {
    if (!owner) return 0;
    this.prune(now);
    let n = 0;
    for (const [r, l] of this.locks) {
      if (l.owner === owner) { this.locks.delete(r); n++; }
    }
    return n;
  }

  list(now: number = Date.now()): Lock[] {
    this.prune(now);
    // Copies, not live references: a caller mutating a returned Lock must
    // not be able to rewrite another holder's owner, depth or lease.
    return [...this.locks.values()].map(l => ({ ...l }));
  }
}
