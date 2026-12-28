import { AxalError, digestOf, nowUtc, type Clock, type Sha256Digest } from '#shared';
import type { CandidateGrade, CandidateRun } from '../../eval/specialty/index.ts';
import type { BenchReport } from '../models/harness.ts';
import { writePrivate } from './files.ts';
import { parseReadiness, resultFrom, type ReadinessInput, type ResultMeta, type ResultRef } from './readiness.ts';
import { scorecard, type EvalPart, type Scorecard, type ScorecardInput } from './scorecard.ts';

export type BundleInput = {
  run: CandidateRun; grade: CandidateGrade; bench: BenchReport; /** What `confirmReport` found about the benchmark. Null: nobody asked, which is enough for a scripted run only. */ benchUnconfirmed: string[] | null; load: ScorecardInput['load'];
  /** What the reviews of all answers cost. Null while nobody measured it, and then the cost of a right answer is unknown too. */ reviewMicros: number | null;
  meta: Pick<ResultMeta, 'resultId' | 'hardwareTier' | 'packDigest' | 'expiresAt' | 'producedBy' | 'controller'>;
};
/** The files that `import.ts` reads, made from one graded run. Nothing in them is typed by hand. */
export type Bundle = { card: Scorecard; report: CandidateGrade['report']; trials: CandidateRun['trials']; meta: ResultMeta & { asOf: string }; result: ResultRef; digest: Sha256Digest };

export function bundle(o: BundleInput, clock: Clock): Bundle {
  const { run, grade } = o;
  const bad = (code: string, why: string): never => { throw new AxalError(code, why); };
  if (grade.runDigest !== run.digest) bad('BUNDLE_INVALID', 'the grade belongs to another run');
  if (grade.rows !== grade.planned || grade.report.cases * grade.report.plannedRepeats !== grade.planned) bad('RUNS_INCOMPLETE', 'a planned trial has no row');
  if (grade.unconfirmed.length) bad(grade.unconfirmed[0]!, 'the host does not confirm this run');
  // Speed of one set of files and quality of another would describe a model that does not exist.
  const measured = o.bench.models.find((m) => m.entry.id === run.model.entry.id);
  if (measured?.digest !== run.model.digest || o.bench.hardwareProfile !== run.hardwareProfile || o.bench.origin !== run.origin) bad('MODEL_MISMATCH', 'the benchmark measured another model, machine or origin');
  if (run.origin === 'measured' && (o.bench.authorization !== 'verified' || o.benchUnconfirmed === null || o.benchUnconfirmed.length)) bad('AUTHORIZATION_NOT_VERIFIED', 'the host does not confirm the benchmark');
  const right = grade.report.metrics['passRate']!.numerator;
  const costs = run.trials.map((t) => t.costMicros);
  const withheld = [costs.includes(null) && 'TRIAL_COST_UNKNOWN', o.reviewMicros === null && 'REVIEW_COST_UNKNOWN', right === 0 && 'NOTHING_ACCEPTED'].filter((x): x is string => typeof x === 'string');
  const costPerAcceptedMicros = withheld.length ? null : Math.ceil(((costs as number[]).reduce((a, b) => a + b, 0) + o.reviewMicros!) / right);
  const card = scorecard({ modelId: run.model.entry.id, load: o.load, bench: o.bench, evaluation: { report: grade.report as EvalPart, origin: run.origin }, economics: { costPerAcceptedMicros, accepted: right, withheld } });
  const { decisionId, expiresAt } = run.model.entry.license;
  const meta: ResultMeta = { ...o.meta, specialty: run.specialty, runtime: { ...run.model.entry.runtime }, measuredAt: run.finishedAt, rights: decisionId === null ? null : { decisionId, expiresAt } };
  const body = { card, report: grade.report, trials: run.trials, meta: { ...meta, asOf: nowUtc(clock) }, result: resultFrom(card, { report: grade.report, trials: run.trials }, meta) };
  return { ...body, digest: digestOf(body) };
}
/** Adds the result to a snapshot. `test` is for scripted runs and `draft` for real ones; neither can be published. */
export function addToSnapshot(b: Bundle, before: ReadinessInput): ReadinessInput {
  return parseReadiness({ ...before, asOf: b.meta.asOf, context: b.result.origin === 'synthetic' ? 'test' : 'draft', results: [...before.results, b.result] });
}
/** Writes the files into a folder that Git ignores or that lies outside the repository. Existing files stay. */
export function writeBundle(b: Bundle, folder: string): void {
  for (const name of ['card', 'report', 'trials', 'meta'] as const) writePrivate(`${folder}/${name}.json`, b[name]);
}
