import { AxalError, digestOf, type Sha256Digest } from '#shared';
import type { UnitEconomics } from '../../src/ledger/index.ts';
import type { BenchReport, Summary } from '../models/harness.ts';
import { CASES } from '../models/workload.ts';
import type { ScoreReport } from './evidence.ts';

/** Where a number comes from. `smoke` cases are small static checks: they show that a setup works, not that it is good. */
export type MeasureSource = 'benchmark' | 'smoke' | 'evaluation' | 'ledger';
export type Measure = { id: string; label: string; unit: 'ms' | 'tokens/s' | 'bytes' | 'ppm' | 'micros'; source: MeasureSource; value: number | null; n: number; /** Why there is no value. */ reason: string | null };
type Tally = { value: number | null; numerator: number; denominator: number };
/** The parts of the report of #5 that a scorecard reads. */
export type EvalPart = ScoreReport & { consistency: { repeats: number; sameVerdictEveryTime: Tally } | null; economics: { reviewMsPerAccepted: number | null; unknownReviews: number } };
export type ScorecardInput = {
  modelId: string; load: Pick<Summary, 'contextTokens' | 'parallel' | 'build'>; bench: BenchReport;
  /** The scored trials of the system that used this model, and whether a real model made them. */
  evaluation: { report: EvalPart; origin: 'measured' | 'synthetic' } | null;
  /** Costs of the same trials, from the ledger. */
  economics: Pick<UnitEconomics, 'costPerAcceptedMicros' | 'accepted' | 'withheld'> | null;
};
export type Scorecard = {
  schemaVersion: 'axal.scorecard/1'; modelId: string; modelDigest: Sha256Digest; hardwareProfile: string; load: ScorecardInput['load'];
  /** `synthetic` as soon as one part is. */
  origin: 'measured' | 'synthetic'; benchDigest: string; evaluationDigest: string | null; measures: Measure[]; missing: string[]; limitations: string[]; digest: Sha256Digest;
};

/** Puts every measured number about one model and one load beside each other. It compares and promotes nothing. */
export function scorecard(input: ScorecardInput): Scorecard {
  const { bench, modelId, load } = input;
  intact(bench); if (input.evaluation) intact(input.evaluation.report);
  const model = bench.models.find((m) => m.entry.id === modelId);
  const s = bench.summary.find((x) => x.modelId === modelId && x.contextTokens === load.contextTokens && x.parallel === load.parallel && x.build === load.build);
  if (!model || !s) throw new AxalError('SCORECARD_INVALID', 'the benchmark has no such model and load');
  const cells = bench.cells.filter((c) => c.modelId === modelId && c.contextTokens === load.contextTokens && c.parallel === load.parallel && c.build === load.build);
  const ids = new Set(cells.map((c) => c.id));
  const calls = bench.observations.filter((o) => ids.has(o.cellId));
  const { report = null, origin = null } = input.evaluation ?? {};
  const e = input.economics;

  const measures: Measure[] = [];
  const add = (id: string, label: string, unit: Measure['unit'], source: MeasureSource, value: number | null, n: number, reason: string): void => { measures.push({ id, label, unit, source, value, n, reason: value === null ? reason : null }); };
  const none = s.calls === 0 ? `no call ran: ${s.refusals.join(', ') || 'the cells failed'}` : null;
  const ran = cells.filter((c) => c.status === 'run');
  const loads = ran.map((c) => c.loadMs);
  add('loading_time', 'Loading time, longest', 'ms', 'benchmark', loads.length && loads.every((x) => x !== null) ? Math.max(...(loads as number[])) : null, loads.length, none ?? 'the runtime was already loaded, or nobody could see when it finished');
  add('time_to_first_token', 'Time to first token, p50', 'ms', 'benchmark', s.timeToFirstTokenMs.p50, s.timeToFirstTokenMs.n, none ?? 'a p50 needs 10 calls that report it');
  add('tokens_per_second', 'Tokens per second, p50', 'tokens/s', 'benchmark', s.decodeTokensPerSecond.p50, s.decodeTokensPerSecond.n, none ?? 'a p50 needs 10 calls that report tokens and first token');
  add('peak_memory', 'Peak memory of the model', 'bytes', 'benchmark', s.peakModelBytes, s.calls, none ?? 'the runtime does not report it');
  const used = calls.map((o) => (o.inputTokens === null || o.outputTokens === null ? null : ((o.inputTokens + o.outputTokens) * 1e6) / load.contextTokens));
  add('context_utilization', 'Context used, highest', 'ppm', 'benchmark', used.length && used.every((x) => x !== null) ? Math.round(Math.max(...(used as number[]))) : null, used.length, none ?? 'a call did not report its tokens');
  // A call that failed or timed out is a wrong answer. It stays in the denominator.
  const tools = calls.filter((o) => CASES.find((c) => c.id === o.caseId)?.capability === 'tool_proposal');
  share('tool_call_correctness', 'Tool calls correct', 'smoke', tools.filter((o) => o.correct).length, tools.length, none ?? 'the plan has no tool case');
  share('smoke_correctness', 'Smoke cases correct', 'smoke', s.correct, s.calls, none ?? '');
  // Every round is one repeat. A case with one repeat says nothing about consistency.
  const byCase = [...new Set(calls.map((o) => o.caseId))].map((id) => calls.filter((o) => o.caseId === id).map((o) => o.correct));
  const repeated = byCase.filter((r) => r.length > 1);
  share('smoke_consistency', 'Smoke cases with the same result every time', 'smoke', repeated.filter((r) => new Set(r).size === 1).length, repeated.length, none ?? 'the plan has one round');
  tally('task_correctness', 'Tasks correct, first attempt', report?.metrics['passRate']);
  tally('first_pass_repair_rate', 'Repairs accepted, first attempt', report?.metrics['independentlyAccepted']);
  tally('repeat_consistency', 'Tasks with the same verdict every time', report?.consistency?.sameVerdictEveryTime, 'each task ran once');
  add('review_time', 'Review time for each accepted change', 'ms', 'evaluation', report && report.economics.reviewMsPerAccepted, report?.metrics['independentlyAccepted']?.numerator ?? 0, !report ? 'no evaluation was run' : report.economics.unknownReviews ? 'a review was not timed' : 'nothing was accepted');
  add('cost_per_accepted_task', 'Full cost for each accepted task', 'micros', 'ledger', e && e.costPerAcceptedMicros, e?.accepted ?? 0, e ? e.withheld.join(', ') : 'no cost report was given');

  function share(id: string, label: string, source: MeasureSource, hit: number, of: number, reason: string): void { add(id, label, 'ppm', source, of ? Math.round((hit * 1e6) / of) : null, of, reason); }
  function tally(id: string, label: string, t: Tally | undefined, absent = 'the evaluation has no such case'): void { share(id, label, 'evaluation', t?.numerator ?? 0, t?.denominator ?? 0, report ? absent : 'no evaluation was run'); }

  const synthetic = bench.origin !== 'measured' || (origin !== null && origin !== 'measured');
  const body = {
    schemaVersion: 'axal.scorecard/1' as const, modelId, modelDigest: model.digest, hardwareProfile: bench.hardwareProfile, load: { contextTokens: load.contextTokens, parallel: load.parallel, build: load.build },
    origin: synthetic ? 'synthetic' as const : 'measured' as const, benchDigest: bench.digest, evaluationDigest: report?.digest ?? null, measures, missing: measures.filter((m) => m.value === null).map((m) => m.id),
    limitations: [
      ...(synthetic ? ['Synthetic. It shows that the measuring works. It says nothing about a real model or machine.'] : []),
      'Smoke cases are small static checks and never replace the evaluation.', 'The caller states that the evaluation and the costs belong to this model.', 'This card promotes nothing.',
    ],
  };
  return { ...body, digest: digestOf(body) };
}
function intact(r: { digest: string }): void {
  const { digest, ...body } = r;
  if (digestOf(body) !== digest) throw new AxalError('REPORT_CHANGED', 'a report does not match its digest');
}
