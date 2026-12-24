import { AxalError, toUtc, type Clock, type Database } from '#shared';

export type Lease = { resource: string; holder: string; fence: number; expiresAt: string };
export type LeaseRefusal = 'LEASE_HELD' | 'STALE_FENCE' | 'LEASE_EXPIRED';

/**
 * Exclusive, expiring leases with fencing tokens. Each grant for a resource gets a higher fence than
 * every earlier one, and the counter outlives the lease, so a holder that lost its lease can never
 * write again, even if nobody took it over. The `leases` table belongs to the planner's migration.
 */
export class Leases {
  readonly #db: Database;
  readonly #clock: Clock;
  constructor(db: Database, clock: Clock) { this.#db = db; this.#clock = clock; }

  acquire(resource: string, holder: string, ttlMs: number): Lease {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new RangeError('ttlMs must be a positive integer');
    return this.#db.transaction(() => {
      const now = this.#clock.nowMs();
      const row = this.#db.get('SELECT holder, fence, expires_ms FROM planner_leases WHERE resource = ?', [resource]);
      if (row && row['holder'] !== null && Number(row['expires_ms']) > now) throw new AxalError('LEASE_HELD', `${resource} is leased`, { retryable: true });
      const fence = Number(row?.['fence'] ?? 0) + 1;
      this.#db.run('INSERT INTO planner_leases VALUES (?, ?, ?, ?) ON CONFLICT (resource) DO UPDATE SET holder = excluded.holder, fence = excluded.fence, expires_ms = excluded.expires_ms', [resource, holder, fence, now + ttlMs]);
      return { resource, holder, fence, expiresAt: toUtc(now + ttlMs) };
    });
  }

  /** Null when this exact holder and fence are current and unexpired. */
  refusal(resource: string, holder: string, fence: number): LeaseRefusal | null {
    const row = this.#db.get('SELECT holder, fence, expires_ms FROM planner_leases WHERE resource = ?', [resource]);
    if (!row || Number(row['fence']) !== fence || row['holder'] !== holder) return 'STALE_FENCE';
    return Number(row['expires_ms']) > this.#clock.nowMs() ? null : 'LEASE_EXPIRED';
  }

  /** Runs `work` in the same transaction as the check, so the lease cannot change between them. */
  guarded<T>(lease: Pick<Lease, 'resource' | 'holder' | 'fence'>, work: () => T): T {
    return this.#db.transaction(() => {
      const refusal = this.refusal(lease.resource, lease.holder, lease.fence);
      if (refusal) throw new AxalError(refusal, `the lease on ${lease.resource} is not current`);
      return work();
    });
  }

  /** Extends a current lease. An expired lease cannot be renewed: its work must be reconciled. */
  renew(lease: Lease, ttlMs: number): Lease {
    return this.guarded(lease, () => {
      const expires = this.#clock.nowMs() + ttlMs;
      this.#db.run('UPDATE planner_leases SET expires_ms = ? WHERE resource = ?', [expires, lease.resource]);
      return { ...lease, expiresAt: toUtc(expires) };
    });
  }

  release(lease: Pick<Lease, 'resource' | 'holder' | 'fence'>): void { this.guarded(lease, () => this.revoke(lease.resource)); }

  /** Ends whatever lease exists. The fence moves on, so the old holder is refused at once. */
  revoke(resource: string): void {
    this.#db.run('UPDATE planner_leases SET holder = NULL, fence = fence + 1, expires_ms = 0 WHERE resource = ?', [resource]);
  }

  isExpired(resource: string): boolean {
    const row = this.#db.get('SELECT holder, expires_ms FROM planner_leases WHERE resource = ?', [resource]);
    return !row || row['holder'] === null || Number(row['expires_ms']) <= this.#clock.nowMs();
  }
}
