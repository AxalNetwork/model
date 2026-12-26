import type { Clock } from '../contracts.ts';

export type BudgetKind = 'graphql' | 'rest';
export type BudgetLimits = Record<BudgetKind, { requests: number; perMs: number }> & { maxRequestsPerRead: number };

/**
 * Cloudflare allows 300 GraphQL queries and 1,200 API requests in five minutes, for a whole user and
 * not for one token. StudioOS uses the same account, so the default takes at most a fifth.
 */
export const DEFAULT_LIMITS: BudgetLimits = { graphql: { requests: 60, perMs: 300_000 }, rest: { requests: 240, perMs: 300_000 }, maxRequestsPerRead: 24 };
/** After a 429 every call is refused for the next five minutes. */
export const BLOCK_MS = 300_000;

/** Counts requests in a sliding window. A request that is not allowed is never sent. */
export class QueryBudget {
  readonly limits: BudgetLimits;
  readonly #clock: Clock;
  readonly #sent: Record<BudgetKind, number[]> = { graphql: [], rest: [] };
  #blockedUntil = 0;
  #total = 0;
  #refused = 0;
  constructor(clock: Clock, limits: BudgetLimits = DEFAULT_LIMITS) { this.#clock = clock; this.limits = limits; }
  remaining(kind: BudgetKind): number {
    const now = this.#clock.nowMs();
    if (now < this.#blockedUntil) return 0;
    const { requests, perMs } = this.limits[kind];
    this.#sent[kind] = this.#sent[kind].filter((at) => at > now - perMs);
    return Math.max(0, requests - this.#sent[kind].length);
  }
  take(kind: BudgetKind): boolean {
    if (this.remaining(kind) === 0) { this.#refused += 1; return false; }
    this.#sent[kind].push(this.#clock.nowMs());
    this.#total += 1;
    return true;
  }
  /** The service said stop. The block holds for both kinds, because the REST limit covers both. */
  block(retryAfterMs: number | null): void { this.#blockedUntil = Math.max(this.#blockedUntil, this.#clock.nowMs() + Math.max(retryAfterMs ?? BLOCK_MS, 1_000)); }
  blocked(): boolean { return this.#clock.nowMs() < this.#blockedUntil; }
  usage(): { sent: number; refused: number } { return { sent: this.#total, refused: this.#refused }; }
}
