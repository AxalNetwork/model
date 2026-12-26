import { readFileSync } from 'node:fs';
import { AxalError, digestOf } from '#shared';
import { percentile } from '../spec/index.ts';
import type { Budget, BudgetFile, Delta, DeltaReport, Measurement, Summary, TimedCell } from './contract.ts';

export const loadBudgets = (): BudgetFile => JSON.parse(readFileSync(new URL('./budgets.json', import.meta.url), 'utf8')) as BudgetFile;

/** mulberry32. A fixed seed makes the interval reproducible from the same samples. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const median = (v: readonly number[]): number => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Percentile bootstrap of the ratio of medians. */
export function ratioInterval(baseline: readonly number[], candidate: readonly number[], seed = 20261224, rounds = 2000): [number, number] {
  const next = random(seed);
  const draw = (v: readonly number[]): number => median(v.map(() => v[Math.floor(next() * v.length)]!));
  const ratios = Array.from({ length: rounds }, () => draw(candidate) / draw(baseline)).sort((a, b) => a - b);
  return [ratios[Math.floor(rounds * 0.025)]!, ratios[Math.ceil(rounds * 0.975) - 1]!];
}

export function summarize(samples: readonly number[], failures = 0): Summary {
  const p50 = median(samples);
  // Median absolute deviation: one stalled run does not inflate it.
  return { n: samples.length, p50, p95: percentile(samples, 0.95)!, spread: median(samples.map((x) => Math.abs(x - p50))), failures };
}

const exactSummary = (v: number): Summary => ({ n: 1, p50: v, p95: v, spread: 0, failures: 0 });

export function compare(baseline: Measurement | null, candidate: Measurement, file: BudgetFile): DeltaReport {
  const comparable = baseline !== null && baseline.environment === candidate.environment;
  const why = baseline === null ? 'there is no baseline' : 'the baseline comes from another environment';
  const deltas: Delta[] = [];
  const known = new Set(file.budgets.map((b) => b.metric));
  for (const metric of [...Object.keys(candidate.exact), ...candidate.timed.map((t) => t.metric)]) if (!known.has(metric)) throw new AxalError('NO_BUDGET', `${metric} has no budget; declare one before measuring`);
  for (const b of file.budgets) {
    const row = (part: Pick<Delta, 'condition' | 'status' | 'reason'> & Partial<Delta>): void => {
      deltas.push({ metric: b.metric, symbol: b.symbol, severity: b.severity, baseline: null, candidate: null, ratio: null, interval: null, confidence: 'none', advice: adviceFor(part.status, b), ...part });
    };
    if (b.kind === 'exact') {
      const [now, then] = [candidate.exact[b.metric], comparable ? baseline.exact[b.metric] : undefined];
      if (now === undefined) { row({ condition: 'exact', status: 'unavailable', reason: 'the candidate was not measured' }); continue; }
      const seen = { condition: 'exact' as const, candidate: exactSummary(now), confidence: 'exact' as const };
      // A ceiling needs no baseline, so a missing baseline cannot hide a broken one.
      if (b.ceiling !== null && now > b.ceiling) row({ ...seen, status: 'over_budget', reason: `above the ceiling of ${b.ceiling}`, baseline: then === undefined ? null : exactSummary(then) });
      else if (then === undefined) row({ ...seen, status: 'unavailable', confidence: 'none', reason: comparable ? 'the baseline lacks this metric' : why });
      else {
        const over = now > then * (1 + b.maxIncrease);
        row({ ...seen, baseline: exactSummary(then), ratio: then === 0 ? null : now / then, status: over ? 'over_budget' : 'within_budget', reason: over ? `grew by ${now - then}, more than the budget allows` : 'inside the budget' });
      }
      continue;
    }
    for (const condition of ['cold', 'warm'] as const) {
      const cell = (m: Measurement | null): TimedCell | undefined => m?.timed.find((t) => t.metric === b.metric && t.condition === condition);
      const [then, now] = [comparable ? cell(baseline) : undefined, cell(candidate)];
      const open = (reason: string): void => row({ condition, status: 'unavailable', reason, ...(then?.samplesMs.length ? { baseline: summarize(then.samplesMs, then.failures) } : {}), ...(now?.samplesMs.length ? { candidate: summarize(now.samplesMs, now.failures) } : {}) });
      if (!now) { open('the candidate was not measured'); continue; }
      if (!then) { open(comparable ? 'the baseline lacks this cell' : why); continue; }
      if (then.samplesMs.length < file.minimumSamples || now.samplesMs.length < file.minimumSamples) { open(`fewer than ${file.minimumSamples} samples`); continue; }
      if (then.failures || now.failures) { open('some runs failed, so the times do not describe the work'); continue; }
      const [s0, s1] = [summarize(then.samplesMs), summarize(now.samplesMs)];
      const interval = ratioInterval(then.samplesMs, now.samplesMs);
      const limit = 1 + b.maxIncrease;
      const [status, reason] = interval[0] > limit ? ['over_budget', 'slower than the noise band, even at the low end of the interval'] as const
        : interval[1] <= limit ? ['within_budget', 'the whole interval is inside the noise band'] as const : ['inconclusive', 'too noisy to tell; measure again with more samples'] as const;
      row({ condition, status, reason, baseline: s0, candidate: s1, ratio: s1.p50 / s0.p50, interval, confidence: 'measured' });
    }
  }
  const has = (test: (d: Delta) => boolean): boolean => deltas.some(test);
  const verdict = has((d) => d.status === 'over_budget' && (d.severity === 'high' || d.severity === 'critical')) ? 'block'
    : has((d) => d.status === 'unavailable') ? 'unavailable' : has((d) => d.status !== 'within_budget') ? 'review' : 'pass';
  const body = {
    schemaVersion: 'axal.regression/1' as const, baseline: baseline?.subject ?? null, candidate: candidate.subject, environment: candidate.environment, budgetsRevision: file.revision, deltas, verdict: verdict as DeltaReport['verdict'],
    limitations: ['Synthetic fixtures on one machine. Local time is not production latency.', 'An inconclusive or unavailable result is not a pass.'],
  };
  return { ...body, digest: digestOf(body) };
}

function adviceFor(status: Delta['status'], b: Budget): string {
  if (status === 'over_budget') return `Revert or repair the change to ${b.symbol}. Raise the budget only in its own reviewed change.`;
  return status === 'within_budget' ? 'Nothing to do.' : 'Measure again before deciding.';
}
