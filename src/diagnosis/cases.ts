/** Expands a compact synthetic case into full records, so that a case fits on a screen. */
import { AxalError, digestOf, sha256 } from '#shared';
import { EVIDENCE_SCHEMA, type CheckRecord, type Coverage, type JobRecord, type RunRecord } from '../github/read/contract.ts';
import { DIAGNOSIS_SCHEMA, type Cause, type DiagnosisInput, type FailureSignature } from './contract.ts';

type Commit = 'head' | 'base' | 'other';
/** Times are minutes after a fixed start. */
interface Run { id: number; attempt: number; workflow: string; event: string; commit: Commit; branch: string | null; status: string; conclusion: string | null; created: number; started: number | null; updated: number }
interface Job { id: number; run: number; attempt: number; commit: Commit; name: string; status: string; conclusion: string | null; created: number | null; started: number | null; completed: number | null; runner: boolean; labels: string[]; steps: { name: string; conclusion: string | null }[] }
interface Signature { job: number; step: string | null; code: string; subject: string }
export interface CompactCase {
  id: string; title: string; subject: DiagnosisInput['subject']; asOf: number; hasBase: boolean; runs: Run[]; jobs: Job[];
  checks: { id: number; name: string; app: number | null; commit: Commit; status: string; conclusion: string | null; started: number | null; completed: number | null }[];
  signatures: Signature[];
  assertions: { id: string; run: number; attempt: number; job: number; commit: Commit; oracle: string; outcome: string; subject: string; expected: string | null; actual: string | null }[];
  required: string[] | null;
  baseline: { runs: Run[]; jobs: Job[]; signatures: Signature[]; gaps: Coverage['gaps'] } | null;
  migration: { plan: string[]; candidate: string | null; ledger: string | null; oldReader: 'yes' | 'no' | 'unknown'; outcome: 'applied' | 'failed' | 'not-started' | 'unknown' } | null;
  hosts: { host: string; commit: Commit | null; at: number }[];
  issues: { number: number; title: string; state: 'open' | 'closed'; signature: string | null }[];
  gaps: Coverage['gaps'];
}
export interface Label { cause: Cause; why: string }

const T0 = Date.UTC(2026, 0, 5, 9);
const REPOSITORY = 'fixture/repo';
export const COMMITS: Record<Commit, string> = { head: 'a'.repeat(40), base: 'b'.repeat(40), other: 'c'.repeat(40) };

export function expand(raw: CompactCase): DiagnosisInput {
  const time = (minute: number | null): string | null => (minute === null ? null : new Date(T0 + Math.round(minute * 60_000)).toISOString());
  const when = (minute: number | null): string => time(minute) ?? new Date(T0).toISOString();
  const asOf = when(raw.asOf);
  const seal = <T>(bare: Record<string, unknown>, path: string): T => { const record = { schemaVersion: EVIDENCE_SCHEMA, repository: REPOSITORY, sourceUrl: `https://github.com/${REPOSITORY}/${path}`, ...bare }; return { ...record, observedAt: asOf, evidenceDigest: digestOf(record) } as T; };
  const run = (item: Run): RunRecord => seal({ type: 'run', runId: item.id, attempt: item.attempt, workflowId: 1, workflowName: item.workflow, workflowPath: item.workflow, event: item.event, headSha: COMMITS[item.commit], headBranch: item.branch, status: item.status, conclusion: item.conclusion, createdAt: when(item.created), startedAt: time(item.started), updatedAt: when(item.updated) }, `actions/runs/${item.id}`);
  const job = (item: Job): JobRecord => seal({
    type: 'job', jobId: item.id, runId: item.run, attempt: item.attempt, headSha: COMMITS[item.commit], name: item.name, status: item.status, conclusion: item.conclusion, createdAt: time(item.created), startedAt: time(item.started), completedAt: time(item.completed), runnerAssigned: item.runner, runnerLabels: item.labels,
    steps: item.steps.map((step, index) => ({ number: index + 1, name: step.name, status: step.conclusion === null ? 'in_progress' : 'completed', conclusion: step.conclusion, startedAt: null, completedAt: null })),
  }, `actions/runs/${item.run}/job/${item.id}`);
  const signature = (item: Signature): FailureSignature => ({ jobId: item.job, step: item.step, code: item.code as FailureSignature['code'], subject: item.subject });
  const coverage = (gaps: Coverage['gaps']): Coverage => ({ complete: gaps.length === 0, gaps });
  for (const list of [raw.runs, raw.jobs, raw.checks]) if (new Set(list.map((item) => `${item.id}/${'attempt' in item ? item.attempt : ''}`)).size !== list.length) throw new AxalError('DIAGNOSIS_CASE_INVALID', `${raw.id}: an id is used twice`);
  return {
    schemaVersion: DIAGNOSIS_SCHEMA, repository: REPOSITORY, headSha: COMMITS.head, baseSha: raw.hasBase ? COMMITS.base : null, subject: raw.subject, asOf,
    runs: raw.runs.map(run), jobs: raw.jobs.map(job), signatures: raw.signatures.map(signature),
    checks: raw.checks.map((item) => seal<CheckRecord>({ type: 'check', checkId: item.id, name: item.name, appId: item.app, headSha: COMMITS[item.commit], status: item.status, conclusion: item.conclusion, startedAt: time(item.started), completedAt: time(item.completed) }, `runs/${item.id}`)),
    assertions: raw.assertions.map((item) => seal({ type: 'assertion', assertionId: item.id, runId: item.run, attempt: item.attempt, jobId: item.job, headSha: COMMITS[item.commit], oracle: item.oracle, outcome: item.outcome, subject: item.subject, expected: item.expected, actual: item.actual, artifactDigest: sha256('fixture') }, `actions/runs/${item.run}`)),
    rules: raw.required === null ? null : seal({ type: 'required-rules', branch: 'main', requiredChecks: raw.required.map((context) => ({ context, appId: null })), requiresPullRequest: true, requiredApprovals: 0, requiresMergeQueue: true, strictUpToDate: false }, 'rules'),
    baseline: raw.baseline === null ? null : { commit: COMMITS.base, runs: raw.baseline.runs.map(run), jobs: raw.baseline.jobs.map(job), signatures: raw.baseline.signatures.map(signature), coverage: coverage(raw.baseline.gaps) },
    migration: raw.migration === null ? null : { plan: raw.migration.plan.map((file) => ({ file, digest: sha256(file) })), candidateDigest: raw.migration.candidate === null ? null : sha256(raw.migration.candidate), ledgerDigest: raw.migration.ledger === null ? null : sha256(raw.migration.ledger), oldReaderCompatible: raw.migration.oldReader, outcome: raw.migration.outcome },
    hosts: raw.hosts.map((item) => ({ host: item.host, commit: item.commit === null ? null : COMMITS[item.commit], observedAt: when(item.at) })),
    relatedIssues: raw.issues, coverage: coverage(raw.gaps),
  };
}
