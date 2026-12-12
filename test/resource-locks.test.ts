import { describe, it, expect } from 'vitest';
import { ResourceLockManager, DEFAULT_LOCK_TTL_MS, MAX_LOCK_TTL_MS } from '../src/main/resource-locks';

describe('resource-locks', () => {
  it('acquire/release', () => {
    const m = new ResourceLockManager();
    expect(m.acquire('r', 'a')).toBe(true);
    expect(m.acquire('r', 'b')).toBe(false);
    expect(m.release('r', 'a')).toBe(true);
    expect(m.acquire('r', 'b')).toBe(true);
  });
  it('releaseAll', () => {
    const m = new ResourceLockManager();
    m.acquire('r1', 'a'); m.acquire('r2', 'a'); m.acquire('r3', 'b');
    expect(m.releaseAll('a')).toBe(2);
    expect(m.isLocked('r1')).toBe(false);
    expect(m.isLocked('r3')).toBe(true);
  });
  it('list', () => {
    const m = new ResourceLockManager();
    m.acquire('r1', 'a');
    expect(m.list().length).toBe(1);
  });
  it('same-owner overlap: first release does not free the resource', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    expect(m.acquire('r', 'a', t)).toBe(true);
    expect(m.acquire('r', 'a', t)).toBe(true);
    expect(m.release('r', 'a', t)).toBe(true);
    expect(m.isLocked('r', t)).toBe(true);
    expect(m.acquire('r', 'b', t)).toBe(false);
    expect(m.release('r', 'a', t)).toBe(true);
    expect(m.acquire('r', 'b', t)).toBe(true);
  });
  it('leaked lock expires after its TTL instead of starving the resource forever', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    expect(m.acquire('r', 'dead-owner', t, 1_000)).toBe(true);
    expect(m.acquire('r', 'b', t + 999)).toBe(false);
    expect(m.acquire('r', 'b', t + 1_001)).toBe(true);
    expect(m.ownerOf('r', t + 1_001)).toBe('b');
  });
  it('default TTL exceeds the 30 s helper timeout so a live holder cannot lapse mid-action', () => {
    expect(DEFAULT_LOCK_TTL_MS).toBeGreaterThan(30_000);
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t);
    expect(m.acquire('r', 'b', t + 30_000)).toBe(false);
    expect(m.isLocked('r', t + DEFAULT_LOCK_TTL_MS + 1)).toBe(false);
  });
  it('same-owner re-entry refreshes the lease (heartbeat)', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t, 1_000);
    expect(m.acquire('r', 'a', t + 900, 1_000)).toBe(true);
    expect(m.acquire('r', 'b', t + 1_500)).toBe(false);
    expect(m.isLocked('r', t + 1_899)).toBe(true);
    expect(m.isLocked('r', t + 1_901)).toBe(false);
  });
  it('stale owner releasing after expiry cannot free the new holder lock', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t, 1_000);
    expect(m.acquire('r', 'b', t + 2_000)).toBe(true);
    expect(m.release('r', 'a', t + 2_000)).toBe(false);
    expect(m.ownerOf('r', t + 2_000)).toBe('b');
    expect(m.release('r', 'b', t + 2_000)).toBe(true);
  });
  it('list returns copies: mutating a returned lock cannot corrupt the manager', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t);
    const leaked = m.list(t);
    leaked[0]!.owner = 'b';
    leaked[0]!.depth = 99;
    leaked[0]!.expiresAt = 0;
    expect(m.ownerOf('r', t)).toBe('a');
    expect(m.acquire('r', 'b', t)).toBe(false);
    expect(m.release('r', 'a', t)).toBe(true);
  });
  it('release by a non-owner never frees the lock', () => {
    const m = new ResourceLockManager();
    m.acquire('r', 'a');
    expect(m.release('r', 'b')).toBe(false);
    expect(m.isLocked('r')).toBe(true);
    expect(m.release('unheld', 'a')).toBe(false);
  });
  it('empty resource or owner is rejected everywhere', () => {
    const m = new ResourceLockManager();
    expect(m.acquire('', 'a')).toBe(false);
    expect(m.acquire('r', '')).toBe(false);
    expect(m.acquire('', '')).toBe(false);
    expect(m.isLocked('')).toBe(false);
    m.acquire('r', 'a');
    expect(m.release('r', '')).toBe(false);
    expect(m.releaseAll('')).toBe(0);
    expect(m.isLocked('r')).toBe(true);
  });
  it('invalid TTL falls back to the default instead of expiring instantly', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    expect(m.acquire('r', 'a', t, 0)).toBe(true);
    expect(m.acquire('r', 'b', t + 1)).toBe(false);
    expect(m.acquire('s', 'a', t, Number.NaN)).toBe(true);
    expect(m.acquire('s', 'b', t + 1)).toBe(false);
  });
  it('releaseAll after expiry does not count lapsed locks', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r1', 'a', t, 1_000);
    m.acquire('r2', 'a', t, 60_000);
    expect(m.releaseAll('a', t + 2_000)).toBe(1);
    expect(m.list(t + 2_000)).toHaveLength(0);
  });

  // ---- 2.1.65 resource-management hardening -----------------------------------------

  // Locks live in memory only: a restart starts from a clean slate, and the
  // expiry of the old process's leases must not block the new one.
  it('restart resilience: a fresh manager starts with no locks', () => {
    const before = new ResourceLockManager();
    const t = Date.now();
    before.acquire('r', 'crashed-owner', t, 1_000);
    const after = new ResourceLockManager();
    expect(after.isLocked('r', t + 1)).toBe(false);
    expect(after.acquire('r', 'new-owner', t + 1)).toBe(true);
  });

  // A crashed holder never releases: the lease must free the resource, and a
  // late release from the dead owner must not disturb the new holder.
  it('release after crash: TTL frees the lock, late release is a no-op', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'dead', t, 1_000);
    m.acquire('r', 'dead', t, 1_000); // overlapping call, depth 2
    expect(m.acquire('r', 'alive', t + 1_001)).toBe(true);
    expect(m.release('r', 'dead', t + 1_001)).toBe(false);
    expect(m.ownerOf('r', t + 1_001)).toBe('alive');
    expect(m.release('r', 'alive', t + 1_001)).toBe(true);
  });

  it('acquire/release cycles do not grow the lock table', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    for (let i = 0; i < 500; i++) {
      expect(m.acquire('r', `owner-${i % 3}`, t + i)).toBe(true);
      expect(m.release('r', `owner-${i % 3}`, t + i)).toBe(true);
    }
    expect(m.list(t + 500)).toHaveLength(0);
  });

  it('heartbeat keeps a long-running action alive past the original lease', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t, 1_000);
    // The holder re-enters every 900 ms while its action runs for ~4 TTLs.
    for (let i = 1; i <= 4; i++) {
      expect(m.acquire('r', 'a', t + i * 900, 1_000)).toBe(true);
      expect(m.acquire('r', 'b', t + i * 900)).toBe(false);
    }
    expect(m.isLocked('r', t + 4 * 900)).toBe(true);
  });

  // ---- lease integrity -------------------------------------------------------------

  it('a huge TTL is clamped so the lease still expires (no permanent lock)', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t, Number.MAX_VALUE);
    expect(m.acquire('r', 'b', t + 1)).toBe(false);
    // The lease is bounded; a day later the leaked lock is gone.
    expect(m.isLocked('r', t + MAX_LOCK_TTL_MS + 1)).toBe(false);
    expect(m.acquire('r', 'b', t + MAX_LOCK_TTL_MS + 1)).toBe(true);
  });

  it('releasing one overlapping call renews the lease for the remaining one', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t, 1_000);
    m.acquire('r', 'a', t, 1_000); // same clock: both leases end at t + 1000
    expect(m.release('r', 'a', t + 900)).toBe(true); // depth 1 remains
    // Without the renewal the surviving call lost its lock at t + 1000.
    expect(m.isLocked('r', t + 1_001)).toBe(true);
    expect(m.acquire('r', 'b', t + 1_001)).toBe(false);
    expect(m.release('r', 'a', t + 1_001)).toBe(true);
  });

  it('release with a non-finite clock never writes a NaN expiry', () => {
    const m = new ResourceLockManager();
    const t = Date.now();
    m.acquire('r', 'a', t, 1_000);
    m.acquire('r', 'a', t, 1_000);
    expect(m.release('r', 'a', Number.NaN)).toBe(true);
    const [lock] = m.list(t);
    expect(Number.isFinite(lock!.expiresAt)).toBe(true);
  });
});
