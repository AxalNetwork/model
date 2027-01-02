import { assertRecord, AxalError, type Review } from '#shared';
import type { Reservation } from './ledger.ts';
import { COST_CATEGORIES, METERS, sum, type CostCategory, type Meter } from './rates.ts';

/** A dated exchange rate: `numerator / denominator` units of `to` for one unit of `from`. */
export type Conversion = { from: string; to: string; numerator: number; denominator: number; date: string; source: string };
export type CohortTask = {
  taskId: string;
  /** `accepted` needs an accepted Review of this task by somebody other than its author. */
  outcome: 'accepted' | 'rejected' | 'abandoned' | 'ungraded';
  review: Review | null;
  /** Creation to acceptance, or null when it was not measured. */
  elapsedMs: number | null;
};
export type CohortInput = {
  project: string; currency: string; tasks: readonly CohortTask[]; attempts: readonly Reservation[];
  conversions?: readonly Conversion[];
  /** The parent of each task that worked for another one, from `BudgetLedger.family`. Its cost counts for the listed task above it. */
  parents?: Readonly<Record<string, string>>;
  /** Categories that cannot occur in this cohort, each with the reason. Every other category needs a record. */
  notApplicable: Partial<Record<CostCategory, string>>;
};
export type Percentiles = { n: number; p50: number | null; p95: number | null; p99: number | null };
export type UnitEconomics = {
  currency: string; tasks: number; accepted: number; rejected: number; abandoned: number; ungraded: number;
  reservedMicros: number; billedMicros: number; releasedMicros: number; unresolvedMicros: number; unresolvedAttempts: number;
  cashMicros: number; imputedMicros: number; byCategory: Record<CostCategory, number>; unattributedMicros: number;
  /** Money spent on tasks that were not accepted. */
  wastedMicros: number;
  attempts: number; retries: number; reviewMs: number | null;
  /** Attempts with a known charge, out of all attempts that started. Null when none started. */
  coverage: { known: number; started: number; missingCategories: CostCategory[]; tasksWithoutAttempts: string[] };
  /** Null unless every cost is known and something was accepted. The reasons say why. */
  costPerAcceptedMicros: number | null; withheld: string[];
  taskCostMicros: Percentiles; elapsedMs: Percentiles;
  conversions: readonly Conversion[];
};

/** Categories that every task incurs. The others can be shared, for example one index for all tasks. */
const PER_TASK: ReadonlySet<CostCategory> = new Set(['model', 'hardware', 'energy', 'review']);

/** Nearest-rank percentile, only when at least five observations lie in the tail beyond it. */
export function percentiles(values: readonly number[]): Percentiles {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (percent: number): number | null => (sorted.length * (100 - percent) >= 500 ? sorted[Math.ceil((percent * sorted.length) / 100) - 1]! : null);
  return { n: sorted.length, p50: at(50), p95: at(95), p99: at(99) };
}

export function convertMicros(micros: number, from: string, to: string, conversions: readonly Conversion[]): number {
  if (from === to) return micros;
  const c = conversions.find((x) => x.from === from && x.to === to);
  if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c.date) || !c.source || !(c.numerator > 0) || !(c.denominator > 0)) throw new AxalError('CURRENCY_MISMATCH', `no dated conversion from ${from} to ${to}`);
  const den = BigInt(c.denominator);
  return Number((BigInt(micros) * BigInt(c.numerator) + den - 1n) / den);
}

/** All costs of the cohort, including failures, divided by the independently accepted tasks. */
export function unitEconomics(input: CohortInput): UnitEconomics {
  const conversions = input.conversions ?? [];
  const money = (micros: number, r: Reservation): number => convertMicros(micros, r.currency, input.currency, conversions);
  const ids = new Set(input.tasks.map((t) => t.taskId));
  if (ids.size !== input.tasks.length) throw new AxalError('COHORT_INVALID', 'a task is listed twice');
  /** The listed task that this work was done for. Each attempt counts once, for the nearest one. */
  const owner = (taskId: string): string => {
    const seen = new Set<string>();
    for (let id: string | undefined = taskId; id !== undefined && !seen.has(id); id = input.parents && Object.hasOwn(input.parents, id) ? input.parents[id] : undefined) { if (ids.has(id)) return id; seen.add(id); }
    throw new AxalError('COHORT_INVALID', 'an attempt belongs to a task outside the cohort');
  };
  const owned = input.attempts.map((a) => ({ ...a, taskId: owner(a.taskId) }));
  if (new Set(input.attempts.map((a) => a.id)).size !== input.attempts.length) throw new AxalError('COHORT_INVALID', 'an attempt is listed twice');
  for (const t of input.tasks) {
    if (t.outcome !== 'accepted') continue;
    const review = t.review && assertRecord(t.review, { project: input.project, kind: 'Review' });
    if (!review || review.verdict !== 'accepted' || review.taskId !== t.taskId) throw new AxalError('COHORT_INVALID', `${t.taskId}: accepted without an accepted review`);
  }
  // A hold that became a reservation is the same attempt, and its amount lives on in that reservation.
  const attempts = owned.filter((a) => a.replacedBy === null);
  const started = attempts.filter((a) => a.startedAt !== null);
  const settled = started.filter((a) => a.state === 'settled');
  // Evidence-backed "nothing was charged" is a known charge of zero.
  const known = started.filter((a) => a.state === 'settled' || a.state === 'released');
  const open = owned.filter((a) => a.state === 'reserved' || a.state === 'unresolved');
  const billed = (rs: readonly Reservation[]): number => sum(rs.map((r) => money(r.billedMicros ?? 0, r)));
  const byCategory = Object.fromEntries(COST_CATEGORIES.map((c) => [c, 0])) as Record<CostCategory, number>;
  const recorded = new Set<string>();
  let unattributedMicros = 0;
  for (const r of settled) {
    if (!r.billedByMeter) { unattributedMicros += money(r.billedMicros ?? 0, r); continue; }
    for (const [meter, micros] of Object.entries(r.billedByMeter)) { const c = METERS[meter as Meter]; byCategory[c] += money(micros, r); recorded.add(c).add(`${r.taskId} ${c}`); }
  }
  const accepted = input.tasks.filter((t) => t.outcome === 'accepted');
  const acceptedIds = new Set(accepted.map((t) => t.taskId));
  // One recorded reading must not hide its absence from the other tasks. An abandoned task may lack a review.
  const lacks = (c: CostCategory): boolean => (PER_TASK.has(c) ? input.tasks.some((t) => !(c === 'review' && t.outcome === 'abandoned') && !recorded.has(`${t.taskId} ${c}`)) : !recorded.has(c));
  const missingCategories = COST_CATEGORIES.filter((c) => !input.notApplicable[c] && lacks(c));
  const tasksWithoutAttempts = input.tasks.filter((t) => !started.some((a) => a.taskId === t.taskId)).map((t) => t.taskId);
  const withheld: string[] = [];
  if (accepted.length === 0) withheld.push('NO_ACCEPTED_TASK');
  if (open.length > 0) withheld.push('UNRESOLVED_COST');
  if (missingCategories.length > 0) withheld.push('CATEGORY_NOT_RECORDED');
  if (unattributedMicros > 0) withheld.push('UNATTRIBUTED_COST');
  if (tasksWithoutAttempts.length > 0) withheld.push('TASK_WITHOUT_RECORDS');
  const billedMicros = billed(settled);
  const reviews = settled.filter((r) => r.ceiling.review_ms !== undefined);
  const complete = input.tasks.filter((t) => !open.some((a) => a.taskId === t.taskId) && !tasksWithoutAttempts.includes(t.taskId));
  return {
    currency: input.currency, tasks: input.tasks.length, accepted: accepted.length,
    rejected: input.tasks.filter((t) => t.outcome === 'rejected').length, abandoned: input.tasks.filter((t) => t.outcome === 'abandoned').length,
    ungraded: input.tasks.filter((t) => t.outcome === 'ungraded').length,
    reservedMicros: sum(input.attempts.filter((a) => a.state === 'reserved').map((r) => money(r.reservedMicros, r))), billedMicros,
    releasedMicros: sum(attempts.map((r) => (r.state === 'released' ? money(r.reservedMicros, r) : r.state === 'settled' ? money(Math.max(0, r.reservedMicros - (r.billedMicros ?? 0)), r) : 0))),
    unresolvedMicros: sum(input.attempts.filter((a) => a.state === 'unresolved').map((r) => money(r.reservedMicros, r))), unresolvedAttempts: input.attempts.filter((a) => a.state === 'unresolved').length,
    cashMicros: billed(settled.filter((r) => r.payer === 'cash')), imputedMicros: billed(settled.filter((r) => r.payer === 'imputed')), byCategory, unattributedMicros,
    wastedMicros: billed(settled.filter((r) => !acceptedIds.has(r.taskId))),
    attempts: started.length, retries: started.filter((a) => a.attempt > 1).length,
    reviewMs: reviews.length && reviews.every((r) => typeof r.usage?.review_ms === 'number') ? sum(reviews.map((r) => r.usage!.review_ms!)) : null,
    coverage: { known: known.length, started: started.length, missingCategories, tasksWithoutAttempts },
    costPerAcceptedMicros: withheld.length ? null : Math.ceil(billedMicros / accepted.length), withheld,
    taskCostMicros: percentiles(complete.map((t) => billed(settled.filter((r) => r.taskId === t.taskId)))),
    elapsedMs: percentiles(accepted.flatMap((t) => (t.elapsedMs === null ? [] : [t.elapsedMs]))),
    conversions,
  };
}
