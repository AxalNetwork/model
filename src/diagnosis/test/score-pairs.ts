/**
 * Scores `explainFailure` on pairs that somebody else wrote, beside `diagnose`, which sees the same records as far as its
 * input has a field for them.
 *
 *   node src/diagnosis/test/score-pairs.ts src/diagnosis/test/plants/pairs-1.json [--misses]
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { diagnose, explainFailure, type CausalCause, type Cause, type DiagnosisInput, type FailedRun, type Observation } from '../index.ts';

export interface HeldPair { id: string; family: string; module: string; why: string; failed: FailedRun; asOf: string; both: Observation[]; left: Side; right: Side; sure: boolean }
interface Side { record: Observation | null; cause: CausalCause | null }
/** The kinds of `diagnose` in the words of the labels. A kind that says only where a failure showed is taken as the commit's own fault, as its owner says. */
const SAME: Partial<Record<Cause, CausalCause>> = {
  'red-main': 'inherited-failure', 'code-error': 'source-defect', 'typecheck-failure': 'source-defect', 'build-failure': 'source-defect', 'dependency-failure': 'dependency-incompatibility', 'migration-conflict': 'source-defect',
  'runner-capacity': 'infrastructure', 'flaky-test': 'unstable-check', 'admission-failure': 'release-step', 'deployment-failure': 'release-step', 'smoke-failure': 'source-defect',
};

export function inputOf(failed: FailedRun, asOf: string, records: readonly Observation[]): DiagnosisInput {
  const from = { repository: failed.repository, retrievedAt: asOf, sourceUrl: 'https://example.invalid/', etag: null };
  const run = (id: number, attempt: number, sha: string, conclusion: string | null, at: string) => ({ type: 'run', ...from, runId: id, attempt, workflowId: 1, workflowName: 'CI', workflowPath: '.github/workflows/ci.yml', event: 'pull_request', headSha: sha, headBranch: 'change', status: conclusion ? 'completed' : 'in_progress', conclusion, createdAt: at, startedAt: at, updatedAt: at });
  const job = (id: number, runId: number, attempt: number, sha: string, conclusion: string | null, at: string, assigned = true) => ({ type: 'job', ...from, jobId: id, runId, attempt, headSha: sha, name: 'check', status: conclusion ? 'completed' : 'in_progress', conclusion, createdAt: at, startedAt: assigned ? at : null, completedAt: conclusion ? at : null, runnerAssigned: assigned, runnerLabels: ['ubuntu-latest'], steps: [] });
  const at = (item: Observation): boolean => Date.parse(item.at) <= Date.parse(asOf);
  const mine = records.filter((item) => at(item) && item.commit === failed.commit && item.run?.id === failed.runId && item.run.attempt === failed.attempt);
  const signatures = mine.flatMap((item) => (item.kind === 'symptom' ? [{ jobId: 1, step: null, code: item.code, subject: item.subject }] : []));
  const state = mine.find((item) => item.kind === 'job');
  if (state?.kind === 'job' && state.state === 'runner-lost' && !signatures.some((one) => one.code === 'runner-lost')) signatures.push({ jobId: 1, step: null, code: 'runner-lost', subject: 'runner' });
  const conclusion = (result: string): string | null => (result === 'unfinished' ? null : result === 'passed' ? 'success' : 'failure');
  const others = records.flatMap((item) => (item.kind === 'same-check' && at(item) && item.run && item.commit ? [{ item, run: run(item.run.id, item.run.attempt, item.commit, conclusion(item.result), item.at), job: job(1000 + item.run.id * 10 + item.run.attempt, item.run.id, item.run.attempt, item.commit, conclusion(item.result), item.at) }] : []));
  const again = others.filter((one) => one.item.on === 'this-commit' && one.item.commit === failed.commit);
  const base = others.filter((one) => one.item.on === 'base' && one.item.commit === failed.base);
  const complete = { complete: true, gaps: [] };
  return {
    schemaVersion: 'axal.diagnosis/1', repository: failed.repository, headSha: failed.commit, baseSha: failed.base, subject: 'pull-request', asOf,
    runs: [run(failed.runId, failed.attempt, failed.commit, 'failure', failed.failedAt), ...again.map((one) => one.run)], jobs: [job(1, failed.runId, failed.attempt, failed.commit, 'failure', failed.failedAt, !(state?.kind === 'job' && state.state === 'never-started')), ...again.map((one) => one.job)],
    checks: [], signatures, assertions: [], rules: null, hosts: [], relatedIssues: [], coverage: complete, migration: null,
    baseline: base.length && failed.base ? { commit: failed.base, runs: base.map((one) => one.run), jobs: base.map((one) => one.job), signatures: base.flatMap((one) => (one.item.kind === 'same-check' && one.item.result === 'failed-same' ? signatures.map((line) => ({ ...line, jobId: one.job.jobId })) : [])), coverage: complete } : null,
  } as unknown as DiagnosisInput;
}

export interface Score { sides: number; right: number; named: number; namedRight: number; open: number; openRight: number; falseSure: string[]; missed: string[]; pairs: number; pairsRight: number; p95: number }
export function score(pairs: readonly HeldPair[], answer: (failed: FailedRun, asOf: string, records: Observation[]) => CausalCause | null): Score {
  const out: Score = { sides: 0, right: 0, named: 0, namedRight: 0, open: 0, openRight: 0, falseSure: [], missed: [], pairs: pairs.length, pairsRight: 0, p95: 0 };
  const times: number[] = [];
  for (const pair of pairs) {
    let good = 0;
    for (const name of ['left', 'right'] as const) {
      const side = pair[name];
      const started = performance.now();
      const got = answer(pair.failed, pair.asOf, [...pair.both, ...(side.record ? [side.record] : [])]);
      times.push(performance.now() - started);
      out.sides += 1;
      if (got === side.cause) { good += 1; out.right += 1; }
      if (got) { out.named += 1; if (got === side.cause) out.namedRight += 1; else out.falseSure.push(`${pair.id}/${name}: ${got}, label ${side.cause ?? 'open'}`); } else { out.open += 1; if (side.cause === null) out.openRight += 1; else out.missed.push(`${pair.id}/${name}: open, label ${side.cause}`); }
    }
    if (good === 2) out.pairsRight += 1;
  }
  out.p95 = times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)] ?? 0;
  return out;
}
export const causal = (failed: FailedRun, asOf: string, observations: Observation[]): CausalCause | null => explainFailure({ failed, asOf, observations }).cause;
export const current = (failed: FailedRun, asOf: string, records: Observation[]): CausalCause | null => { const answer = diagnose(inputOf(failed, asOf, records)); return answer.verdict === 'cause-identified' ? SAME[answer.hypotheses[0]!.cause] ?? null : null; };

if (import.meta.main) {
  const pairs = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as HeldPair[];
  for (const [title, set] of [['All pairs', pairs], ['Pairs whose author was sure', pairs.filter((pair) => pair.sure)]] as const) {
    console.log(`\n${title}\n`);
    for (const [name, answer] of [['diagnose', current], ['explainFailure', causal]] as const) {
      const got = score(set, answer);
      console.log(`${name}: ${got.right} of ${got.sides} sides right, ${got.pairsRight} of ${got.pairs} pairs right on both sides. It named a cause ${got.named} times, ${got.namedRight} right. It left ${got.open} open, ${got.openRight} rightly. p95 ${got.p95.toFixed(2)} ms`);
      if (process.argv.includes('--misses') && set === pairs) console.log([...got.falseSure.map((line) => `  WRONG ${line}`), ...got.missed.map((line) => `  OPEN  ${line}`)].join('\n'));
    }
  }
}
