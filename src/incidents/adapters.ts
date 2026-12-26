/**
 * Turns GitHub evidence (#10), diagnoses (#20) and release receipts into
 * observations. Nothing is guessed: the caller says which service, stage and
 * host a job belongs to, and a record without an answer is reported as a gap.
 */
import { digestOf, parseUtc, toUtc } from '#shared';
import { LIMITS, type Diagnosis, type HostVersion, type MigrationEvidence } from '../diagnosis/index.ts';
import type { AssertionRecord, CheckRecord, Conclusion, JobRecord, RunRecord } from '../github/read/index.ts';
import { observe, type Environment, type ObservationKind, type ObservedStage, type ObservedStatus, type OperationalObservation, type Reason } from './observation.ts';

export interface Place { service: string; environment: Environment; stage: ObservedStage; host: string | null }
/** The workflow path (null for a check) and the job or check name (null for a whole run). */
export type Locate = (workflowPath: string | null, name: string | null) => Place | null;
export interface Adapted { observations: OperationalObservation[]; gaps: { ref: string; why: 'not-mapped' | 'time-missing' | 'host-missing' }[] }

const utc = (value: string): string => toUtc(Date.parse(value));
const kindOf = (stage: ObservedStage): ObservationKind => (stage === 'rollback' ? 'rollback' : stage === 'version' || stage === 'smoke' || stage === 'health' ? 'verification' : 'execution');
const STATUS: Record<Conclusion, ObservedStatus> = {
  success: 'passed', failure: 'failed', startup_failure: 'failed', timed_out: 'timed-out', cancelled: 'cancelled', skipped: 'skipped',
  // GitHub calls these finished, but they do not say whether the work was good.
  neutral: 'unknown', action_required: 'unknown', stale: 'unknown',
};

type Common = Pick<OperationalObservation, 'repository' | 'service' | 'environment' | 'host' | 'releaseSha' | 'runId' | 'attempt' | 'jobId' | 'work' | 'stage' | 'receivedAt' | 'source' | 'evidenceDigest'>;
/** A finished result. What it cannot prove becomes `unknown`, never a pass. */
function finished(common: Common, conclusion: Conclusion | null, startedAt: string | null, completedAt: string, servedSha: string | null, reason: Reason | null): OperationalObservation {
  const kind = kindOf(common.stage);
  const served = kind === 'execution' ? null : servedSha;
  let status = conclusion === null ? 'unknown' : STATUS[conclusion];
  if (kind === 'rollback' && status === 'passed' && (served === null || served === common.releaseSha)) status = 'unknown';
  if (kind === 'verification' && common.stage === 'version' && ((status === 'passed' && served !== common.releaseSha) || (status === 'failed' && served === common.releaseSha))) status = 'unknown';
  const start = startedAt === null || startedAt > completedAt ? null : startedAt;
  return observe({ ...common, kind, status, servedSha: served, startedAt: start, observedAt: completedAt, ...(status === 'unknown' ? { completeness: 'partial', gap: 'result-unusable' } : {}), reason: reason !== null && (status === 'failed' || status === 'timed-out') ? reason : null });
}

export interface JobContext {
  workflowPath: string;
  locate: Locate;
  /** Version receipts of the same job say which commit the host served. */
  assertions?: AssertionRecord[];
  /** Gives the reason, when it found one cause for this commit and cites this job. */
  diagnosis?: Diagnosis;
}
export function fromJob(job: JobRecord, context: JobContext): Adapted {
  const ref = `job:${job.jobId}`;
  const place = context.locate(context.workflowPath, job.name);
  if (!place) return { observations: [], gaps: [{ ref, why: 'not-mapped' }] };
  if (kindOf(place.stage) === 'verification' && place.host === null) return { observations: [], gaps: [{ ref, why: 'host-missing' }] };
  const receivedAt = utc(job.observedAt);
  const common: Common = {
    repository: job.repository, ...place, releaseSha: job.headSha, runId: job.runId, attempt: job.attempt, jobId: job.jobId,
    work: digestOf([context.workflowPath, job.name]), receivedAt, source: 'github-job', evidenceDigest: job.evidenceDigest,
  };
  const out: Adapted = { observations: [], gaps: [] };
  const created = job.createdAt && utc(job.createdAt);
  const started = job.startedAt && utc(job.startedAt);
  const queue = (status: ObservedStatus, observedAt: string): void => { if (created) out.observations.push(observe({ ...common, kind: 'queue', status, startedAt: created > observedAt ? null : created, observedAt })); };
  // A skipped job, or one cancelled while it waited, never had a runner. GitHub may still give it a start time.
  const ran = started !== null && (job.runnerAssigned || (job.status === 'in_progress'));
  const leftQueue = ran ? started : job.status === 'completed' ? null : receivedAt;
  if (created) {
    const limit = job.runnerLabels.includes('self-hosted') ? LIMITS.queueMs : LIMITS.hostedStartMs;
    const waitedUntil = leftQueue ?? (job.conclusion === 'cancelled' && job.completedAt ? utc(job.completedAt) : null);
    // Dated at the moment the limit passed, so every later read of this job gives the same fact.
    if (waitedUntil && parseUtc(waitedUntil) - parseUtc(created) > limit) queue('delayed', toUtc(parseUtc(created) + limit));
    if (ran) queue('passed', started);
    else if (job.status !== 'completed') queue('waiting', receivedAt);
    else if (job.conclusion === 'cancelled' && job.completedAt) queue('cancelled', utc(job.completedAt));
  }
  if (job.status === 'completed') {
    if (!job.completedAt) out.gaps.push({ ref, why: 'time-missing' });
    else {
      const receipts = (context.assertions ?? []).filter((entry) => entry.jobId === job.jobId && entry.attempt === job.attempt && entry.headSha === job.headSha && entry.repository === job.repository && entry.oracle === 'version-match' && /^[0-9a-f]{40}$/.test(entry.actual ?? ''));
      const served = new Set(receipts.map((entry) => entry.actual!));
      out.observations.push(finished(common, job.conclusion, started, utc(job.completedAt), served.size === 1 ? [...served][0]! : null, reasonFor(job, context.diagnosis)));
    }
  } else if (ran) out.observations.push(observe({ ...common, kind: kindOf(place.stage), status: 'running', startedAt: started, observedAt: receivedAt > started ? receivedAt : started }));
  return out;
}
function reasonFor(job: JobRecord, diagnosis: Diagnosis | undefined): Reason | null {
  if (!diagnosis || diagnosis.verdict !== 'cause-identified' || diagnosis.headSha !== job.headSha || diagnosis.repository !== job.repository) return null;
  const top = diagnosis.hypotheses[0];
  return top && top.cause !== 'insufficient-evidence' && top.supporting.some((item) => item.ref === `job:${job.jobId}`) ? top.cause : null;
}

/** A whole run. Use it for a run whose jobs cannot be read, such as one that failed to start. */
export function fromRun(run: RunRecord, locate: Locate): Adapted {
  const ref = `run:${run.runId}/${run.attempt}`;
  const place = locate(run.workflowPath, null);
  if (!place) return { observations: [], gaps: [{ ref, why: 'not-mapped' }] };
  if (kindOf(place.stage) === 'verification' && place.host === null) return { observations: [], gaps: [{ ref, why: 'host-missing' }] };
  if (run.status !== 'completed') return { observations: [], gaps: [] };
  const common: Common = { repository: run.repository, ...place, releaseSha: run.headSha, runId: run.runId, attempt: run.attempt, jobId: null, work: digestOf([run.workflowPath]), receivedAt: utc(run.observedAt), source: 'github-run', evidenceDigest: run.evidenceDigest };
  return { observations: [finished(common, run.conclusion, run.startedAt && utc(run.startedAt), utc(run.updatedAt), null, null)], gaps: [] };
}

export function fromCheck(check: CheckRecord, locate: Locate): Adapted {
  const ref = `check:${check.checkId}`;
  const place = locate(null, check.name);
  if (!place) return { observations: [], gaps: [{ ref, why: 'not-mapped' }] };
  if (kindOf(place.stage) === 'verification' && place.host === null) return { observations: [], gaps: [{ ref, why: 'host-missing' }] };
  if (check.status !== 'completed') return { observations: [], gaps: [] };
  if (!check.completedAt) return { observations: [], gaps: [{ ref, why: 'time-missing' }] };
  const common: Common = { repository: check.repository, ...place, releaseSha: check.headSha, runId: null, attempt: null, jobId: null, work: digestOf([check.appId, check.name, check.nameDigest ?? null]), receivedAt: utc(check.observedAt), source: 'github-check', evidenceDigest: check.evidenceDigest };
  return { observations: [finished(common, check.conclusion, check.startedAt && utc(check.startedAt), utc(check.completedAt), null, null)], gaps: [] };
}

export interface ReleaseContext { repository: string; service: string; environment: Environment; releaseSha: string; receivedAt: string }
/** What a host said about itself, against the release that it should serve. */
export function fromHostVersion(seen: HostVersion, release: ReleaseContext): OperationalObservation {
  const observedAt = utc(seen.observedAt);
  const status = seen.commit === null ? 'unknown' : seen.commit === release.releaseSha ? 'passed' : 'failed';
  return observe({ ...release, host: seen.host, servedSha: seen.commit, stage: 'version', kind: 'verification', status, startedAt: observedAt, observedAt, source: 'host-version', evidenceDigest: digestOf(seen), ...(status === 'unknown' ? { completeness: 'partial', gap: 'not-collected' } : {}) });
}
/** An applied plan passes only when the ledger then equals the candidate. */
export function fromMigration(evidence: MigrationEvidence, release: ReleaseContext & { runId: number; attempt: number; startedAt: string; observedAt: string }): OperationalObservation | null {
  if (evidence.outcome === 'not-started') return null;
  const known = evidence.candidateDigest !== null && evidence.ledgerDigest !== null;
  const status = evidence.outcome === 'unknown' ? 'unknown' : evidence.outcome === 'failed' ? 'failed' : !known ? 'unknown' : evidence.candidateDigest === evidence.ledgerDigest ? 'passed' : 'incomplete';
  return observe({ ...release, stage: 'migration', kind: 'execution', status, work: digestOf(['migration-ledger']), source: 'migration-receipt', evidenceDigest: digestOf(evidence), ...(status === 'unknown' ? { completeness: 'partial', gap: 'not-collected' } : {}), reason: status === 'failed' || status === 'incomplete' ? 'migration-conflict' : null });
}
