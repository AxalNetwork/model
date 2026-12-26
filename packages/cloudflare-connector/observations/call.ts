import { AxalError, parseUtc, type Clock } from '../contracts.ts';
import type { BudgetKind, QueryBudget } from './budget.ts';
import type { ReadPort, WireRequest } from './port.ts';
import type { TimeWindow, UnknownReason } from './observation.ts';
import type { Scope } from './scope.ts';

export type Json = Record<string, unknown>;
export const asRecord = (value: unknown): Json => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {});
export const asList = (value: unknown): unknown[] | null => (Array.isArray(value) ? value : null);
/** A count or an amount. Text, negative and non-finite numbers are not one. */
export const asNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
/** A timestamp in any ISO form with a zone, as milliseconds. */
export const asTime = (value: unknown): number | null => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

export type Answer = { ok: true; body: Json } | { ok: false; reason: UnknownReason };
export type ReadContext = { scope: Scope; port: ReadPort; budget: QueryBudget; clock: Clock };

/** Counts and caps the requests of one read. */
export class Call {
  requests = 0;
  readonly #at: ReadContext;
  constructor(at: ReadContext) { this.#at = at; }
  async send(kind: BudgetKind, request: Omit<WireRequest, 'timeoutMs' | 'maxBytes'>): Promise<Answer> {
    const { scope, port, budget } = this.#at;
    scope.assertCurrent();
    if (this.requests >= budget.limits.maxRequestsPerRead) return { ok: false, reason: 'budget_exhausted' };
    if (!budget.take(kind)) return { ok: false, reason: budget.blocked() ? 'rate_limited' : 'budget_exhausted' };
    this.requests += 1;
    let response;
    try { response = await port.exchange({ ...request, timeoutMs: 10_000, maxBytes: 2_000_000 }); } catch { return { ok: false, reason: 'transport_failed' }; }
    const body = asRecord(response.body);
    const errors = asList(body['errors']) ?? [];
    // GraphQL answers a rate limit with status 200 and the code `budget`. REST can use the code 971.
    const codes = errors.map((e) => asRecord(asRecord(e)['extensions'])['code'] ?? asRecord(e)['code']);
    if (response.status === 429 || codes.includes('budget') || codes.includes(971)) { budget.block(response.retryAfterMs); return { ok: false, reason: 'rate_limited' }; }
    if (response.status === 401 || response.status === 403 || codes.includes('authz') || codes.includes(10000)) return { ok: false, reason: 'permission_denied' };
    if (response.status === 404) return { ok: false, reason: 'not_eligible' };
    if (response.status !== 200) return { ok: false, reason: 'transport_failed' };
    if (errors.length > 0 || (kind === 'rest' && body['success'] !== true)) return { ok: false, reason: 'malformed' };
    return { ok: true, body };
  }
}

/** A caller's mistake is an error. A gap in the data is an answer. */
export function checkWindow(window: TimeWindow, clock: Clock, bucketMs: number): { from: number; to: number } {
  let from: number; let to: number;
  try { from = parseUtc(window.from); to = parseUtc(window.to); } catch { throw new AxalError('WINDOW_INVALID', 'a window needs two UTC timestamps with milliseconds'); }
  if (from >= to) throw new AxalError('WINDOW_INVALID', 'the window is empty');
  if (to > clock.nowMs()) throw new AxalError('WINDOW_INVALID', 'the window ends in the future');
  if (from % bucketMs !== 0 || to % bucketMs !== 0) throw new AxalError('WINDOW_INVALID', `the window must start and end on a boundary of ${bucketMs / 60_000} minutes`);
  return { from, to };
}
