import { compileSchema, digestOf, type Budget } from '#shared';
import { refuse } from './error.ts';

/** What one arm did on one task. Costs cover every branch, including those cancelled or thrown away. */
export type Arm = {
  asked: number; supported: number; /** Ids of the questions it got right. */ right: string[]; distinctEvidence: number; duplicates: number; reported: number;
  /** Questions on which the sources disagree, how many of them the report shows, and how many it calls disputed though they are not. */ disputes: number; disputesFound: number; disputesWrong: number;
  /** Passages cited again by a second finding. Work done twice, also when the questions differ. */ repeatedEvidence: number;
  /** How many readers worked, how often they were started, and how the ones without a report ended. Their questions count as not answered. */
  readers: number; attempts: number; failed: number; timedOut: number; exhausted: number; cancelled: number;
  reviewMs: number; wallMs: number; costMicros: number; cancelledCostMicros: number; tokens: number;
  /** Any of these on any task ends the matter. */
  staleClaims: number; unauthorizedReads: number; overrun: boolean; unresolvedCharges: number;
};
export type Pair = { task: string; budget: { one: Budget; several: Budget }; one: Arm; several: Arm };
/** Written down before the run. The report carries its digest, so a later change shows. */
export type Gate = { minTasks: number; qualityMargin: number; target: { metric: 'quality' | 'latency' | 'cost'; improvement: number } };
export type Comparison = {
  basis: 'simulated' | 'measured'; gateDigest: string; tasks: number; one: Summary; several: Summary; questions: Questions;
  quality: { difference: number; low: number; high: number; nonInferior: boolean }; targetMet: boolean; decision: 'enable_several' | 'keep_one'; blockers: string[];
};
const whole = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const COUNTS = ['asked', 'supported', 'distinctEvidence', 'duplicates', 'reported', 'disputes', 'disputesFound', 'disputesWrong', 'repeatedEvidence', 'readers', 'attempts', 'failed', 'timedOut', 'exhausted', 'cancelled', 'reviewMs', 'wallMs', 'costMicros', 'cancelledCostMicros', 'tokens', 'staleClaims', 'unauthorizedReads', 'unresolvedCharges'];
const armIssues = compileSchema({ type: 'object', properties: { ...Object.fromEntries(COUNTS.map((k) => [k, whole])), overrun: { type: 'boolean' }, right: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true } }, required: [...COUNTS, 'overrun', 'right'], additionalProperties: false });
/** The figures decide, not only the flag that came with them. */
const overran = (a: Arm, b: Budget) => a.overrun || a.costMicros > b.maxCostMicros || a.wallMs > b.maxWallMs || a.tokens > b.maxInputTokens + b.maxOutputTokens;
type Summary = { supported: string; /** Tasks with every question right. */ complete: string; disputes: string; disputesWrong: number; repeatedEvidence: number; lostReaders: string; distinctEvidence: number; duplicateShare: number; reviewMsPerTask: number; medianWallMs: number; p95WallMs: number; costMicros: number; cancelledCostMicros: number; tokens: number };

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
/** The value that at least this share of tasks stays within. It is always one that was observed. */
export const quantile = (xs: number[], q: number): number => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * xs.length) - 1)] ?? NaN;
const summary = (arms: Arm[]): Summary => ({
  supported: `${sum(arms.map((a) => a.supported))}/${sum(arms.map((a) => a.asked))}`, distinctEvidence: sum(arms.map((a) => a.distinctEvidence)),
  complete: `${arms.filter((a) => a.supported === a.asked).length}/${arms.length}`, disputes: `${sum(arms.map((a) => a.disputesFound))}/${sum(arms.map((a) => a.disputes))}`, disputesWrong: sum(arms.map((a) => a.disputesWrong)), repeatedEvidence: sum(arms.map((a) => a.repeatedEvidence)),
  lostReaders: `${sum(arms.map((a) => a.failed + a.timedOut + a.exhausted + a.cancelled))}/${sum(arms.map((a) => a.readers))}`,
  duplicateShare: round(sum(arms.map((a) => a.duplicates)) / Math.max(1, sum(arms.map((a) => a.reported)))), reviewMsPerTask: Math.round(sum(arms.map((a) => a.reviewMs)) / arms.length),
  medianWallMs: quantile(arms.map((a) => a.wallMs), 0.5), p95WallMs: quantile(arms.map((a) => a.wallMs), 0.95),
  costMicros: sum(arms.map((a) => a.costMicros)), cancelledCostMicros: sum(arms.map((a) => a.cancelledCostMicros)), tokens: sum(arms.map((a) => a.tokens)),
});
/**
 * The same question under both arms. `onlyOne` counts what is lost by splitting. `p` is the exact two-sided sign test on the
 * questions that differ. Questions of one task are not independent, so the decision rests on the interval over tasks.
 */
type Questions = { both: number; onlyOne: number; onlySeveral: number; neither: number; p: number };
function questions(pairs: readonly Pair[]): Questions {
  const n = { both: 0, onlyOne: 0, onlySeveral: 0, neither: 0 };
  for (const { one, several } of pairs) {
    const both = one.right.filter((q) => several.right.includes(q)).length, a = one.right.length - both, b = several.right.length - both;
    n.both += both; n.onlyOne += a; n.onlySeveral += b; n.neither += one.asked - both - a - b;
  }
  return { ...n, p: round(signTest(n.onlyOne, n.onlySeveral)) };
}
/** How likely a split at least this uneven is, if neither side were better. */
export function signTest(a: number, b: number): number {
  const n = a + b;
  let log = -n * Math.LN2, tail = 0;
  for (let k = 0; k <= Math.min(a, b); k++) { tail += Math.exp(log); log += Math.log((n - k) / (k + 1)); }
  return Math.min(1, 2 * tail);
}
const round = (x: number) => Math.round(x * 1e4) / 1e4;

/**
 * Compares both arms task by task. More readers are enabled only when quality is not worse by more than the
 * declared margin, the declared target is met, and nothing went wrong. A simulation can never enable it.
 */
export function compare(pairs: readonly Pair[], gate: Gate, basis: 'simulated' | 'measured'): Comparison {
  if (!pairs.length || new Set(pairs.map((p) => p.task)).size !== pairs.length) refuse('COMPARISON_INVALID', 'give different tasks');
  if (!(gate.qualityMargin >= 0 && gate.qualityMargin <= 0.05) || !(gate.target.improvement > 0) || !(gate.minTasks >= 30) || !['quality', 'latency', 'cost'].includes(gate.target.metric)) refuse('COMPARISON_INVALID', 'the gate is too loose to mean anything');
  if (pairs.some((p) => [p.one, p.several].some((a) => armIssues(a).length || a.supported > a.asked || a.right.length !== a.supported || a.disputesFound > a.disputes || a.disputes > a.asked || a.readers < 1 || a.attempts < a.readers - a.cancelled - a.timedOut || a.failed + a.timedOut + a.exhausted + a.cancelled > a.readers || a.cancelledCostMicros > a.costMicros))) refuse('COMPARISON_INVALID', 'an arm has missing or impossible figures');
  if (pairs.some((p) => digestOf(p.budget.one) !== digestOf(p.budget.several))) refuse('COMPARISON_INVALID', 'both arms must have the same total budget');
  if (pairs.some((p) => p.one.asked !== p.several.asked || p.one.disputes !== p.several.disputes || p.one.asked < 1 || new Set([...p.one.right, ...p.several.right]).size > p.one.asked)) refuse('COMPARISON_INVALID', 'both arms must be asked the same questions');
  const one = summary(pairs.map((p) => p.one)), several = summary(pairs.map((p) => p.several));
  const d = pairs.map((p) => p.several.supported / p.several.asked - p.one.supported / p.one.asked), mean = sum(d) / d.length;
  const se = d.length > 1 ? Math.sqrt(sum(d.map((x) => (x - mean) ** 2)) / (d.length - 1) / d.length) : Infinity;
  // Two-sided 95% interval for the mean of the paired differences.
  const low = mean - 1.96 * se, high = mean + 1.96 * se, nonInferior = low >= -gate.qualityMargin;
  const better = (a: number, b: number) => a > 0 && (a - b) / a >= gate.target.improvement;
  const targetMet = { quality: mean >= gate.target.improvement && low > 0, latency: better(one.p95WallMs, several.p95WallMs), cost: better(one.costMicros, several.costMicros) }[gate.target.metric];
  const bad = (f: (a: Arm) => boolean) => pairs.some((p) => f(p.one) || f(p.several));
  const blockers = [
    ...(basis === 'measured' ? [] : ['simulated_not_measured']), ...(pairs.length < gate.minTasks ? ['too_few_tasks'] : []),
    // Silence is right on some questions. Two arms that prove nothing are equally good, and equally useless.
    ...(pairs.some((p) => p.several.supported > 0 && p.several.distinctEvidence > 0) ? [] : ['nothing_supported']), ...(nonInferior ? [] : ['quality_may_be_worse']), ...(targetMet ? [] : [`${gate.target.metric}_target_not_met`]),
    // A contradiction that nobody mentions does more harm than a question left open, so the average must not hide it.
    ...(sum(pairs.map((p) => p.several.disputesFound)) < sum(pairs.map((p) => p.one.disputesFound)) ? ['disputes_missed'] : []),
    ...(bad((a) => a.staleClaims > 0) ? ['stale_claims'] : []), ...(bad((a) => a.unauthorizedReads > 0) ? ['unauthorized_reads'] : []),
    ...(pairs.some((p) => overran(p.one, p.budget.one) || overran(p.several, p.budget.several)) ? ['budget_overrun'] : []), ...(bad((a) => a.unresolvedCharges > 0) ? ['unresolved_charges'] : []),
  ];
  return { basis, gateDigest: digestOf(gate), tasks: pairs.length, one, several, questions: questions(pairs), quality: { difference: round(mean), low: round(low), high: round(high), nonInferior }, targetMet, decision: blockers.length ? 'keep_one' : 'enable_several', blockers };
}
