/**
 * Rule-based CI and release diagnosis. A pure function: the same input gives
 * the same answer, and nothing here can start, repeat or change a run.
 *
 * Order of work: drop evidence of other commits, take the first real failure
 * of each job, ask what could explain it, then ask what would contradict that.
 */
import { AxalError, digestOf } from '#shared';
import type { JobRecord, RunRecord } from '../github/read/contract.ts';
import { DIAGNOSIS_SCHEMA, type Cause, type Diagnosis, type DiagnosisInput, type EvidenceItem, type FailureSignature, type Hypothesis, type RequiredState, type Stage } from './contract.ts';

export const CLASSIFIER_VERSION = 'rules/10';
/** StudioOS `ciCapacityPolicy.ts` at cac104bc: hostedStartMs and queueMs. */
export const LIMITS = Object.freeze({ hostedStartMs: 10 * 60_000, queueMs: 90 * 60_000 });

type Code = FailureSignature['code'];
const CODES: Partial<Record<Code, Cause>> = {
  'ts-error': 'typecheck-failure', assertion: 'code-error', timeout: 'code-error', 'secret-finding': 'code-error', 'bundle-error': 'build-failure',
  'install-error': 'dependency-failure', 'registry-unreachable': 'dependency-failure', 'audit-finding': 'dependency-failure',
  'migration-identity': 'migration-conflict', 'migration-edited': 'migration-conflict',
  'runner-lost': 'runner-capacity', 'no-space': 'runner-capacity', 'out-of-memory': 'runner-capacity',
  'admission-refused': 'admission-failure', 'publish-refused': 'deployment-failure', 'http-mismatch': 'smoke-failure', 'version-mismatch': 'smoke-failure',
};
/** What a step or job does, by its name. Used only when a signature does not settle it. */
const PURPOSE: [RegExp, Cause][] = [
  [/smoke|health.?check|verify (?:live|deployed|version)/i, 'smoke-failure'],
  [/admission|admit|release policy/i, 'admission-failure'],
  [/apply .*migration|deploy to|\bdeploy\b|publish|wrangler/i, 'deployment-failure'],
  [/type.?check|\btsc\b/i, 'typecheck-failure'],
  [/\bnpm ci\b|\binstall\b|dependenc|\baudit\b|lockfile/i, 'dependency-failure'],
  [/migration/i, 'migration-conflict'],
  [/\bbuild\b|bundle|\bvite\b/i, 'build-failure'],
  [/\btests?\b|test:|vitest|jest|pytest|shard|worker-\d|\bunit\b|\be2e\b|lint|drift/i, 'code-error'],
];
const purpose = (name: string | null): Cause | null => (name === null ? null : PURPOSE.find(([pattern]) => pattern.test(name))?.[1] ?? null);
/** A step that compiles, bundles and tests at once does not say which of them failed. */
const mixed = (name: string): boolean => new Set(PURPOSE.filter(([pattern, cause]) => ['typecheck-failure', 'dependency-failure', 'build-failure', 'code-error'].includes(cause) && pattern.test(name)).map(([, cause]) => cause)).size > 1;
const SECURITY = /\bscan\b|gitleaks|codeql|secret|security|\bsast\b/i;
/** Failures that a second attempt on the same commit may legitimately not show. */
/** The app that reports the jobs of GitHub Actions as checks. */
const ACTIONS_APP = 15_368;
const RETRY_SENSITIVE = new Set<Code>(['assertion', 'timeout', 'exit-nonzero']);
/** An error that says a file is absent, which can be the fault of whatever should have made it. */
/** A job or step that puts a version into service, also as part of a longer name. */
const PUBLISH_JOB = /(?:^|\/\s*)(?:deploy|publish)/i;
const MISSING_FILE = /module-not-found|\bTS2307\b|cannot find/i;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
/** Endings that let a reader say that nothing failed. A cancelled or stale record proves nothing. */
const CLEAN = new Set(['success', 'neutral', 'skipped']);
const WAITING = new Set(['queued', 'waiting', 'pending', 'requested']);
const ms = (time: string | null): number | null => (time === null ? null : Date.parse(time));
const between = (from: string | null, to: string | null): number | null => { const [a, b] = [ms(from), ms(to)]; return a === null || b === null ? null : Math.max(0, b - a); };
const minutes = (value: number): string => `${Math.round(value / 60_000)} min`;
const sameName = (name: string, entry: FailureSignature): boolean => name.replace(/^([a-z-]+)[: ]\s*/, '$1:') === `${entry.code}:${entry.subject}`;
const same = (a: FailureSignature, b: FailureSignature): boolean => a.code === b.code && a.subject === b.subject;

const ORDER: Cause[] = ['admission-failure', 'dependency-failure', 'migration-conflict', 'typecheck-failure', 'build-failure', 'code-error', 'red-main', 'security-check-missing', 'deployment-failure', 'smoke-failure', 'runner-capacity', 'flaky-test', 'queue-delay', 'insufficient-evidence'];
const DISCONFIRM: Record<Cause, string[]> = {
  'red-main': ['The same check passed on the base commit this change was tested against.'],
  'code-error': ['The same failure on the base commit.', 'The same test passing on this exact commit.'],
  'typecheck-failure': ['The same compiler error on the base commit.'],
  'build-failure': ['The same build error on the base commit.'],
  'dependency-failure': ['The install step succeeded and a later step failed on its own.'],
  'migration-conflict': ['Candidate and ledger digests that match, with a unique migration name.'],
  'security-check-missing': ['A completed run of the check on this exact commit.'],
  'runner-capacity': ['The job started within the limit and a step of its own failed.'],
  'queue-delay': ['A job that waited past its limit, or one that failed.'],
  'flaky-test': ['The two outcomes came from different commits or different tests.'],
  'admission-failure': ['An admission record that accepts this commit.'],
  'deployment-failure': ['A deployment record showing this version was published.'],
  'smoke-failure': ['The publish step failed first, so the old version answered.'],
  'insufficient-evidence': [],
};
const NEXT: Record<Cause, string> = {
  'red-main': 'Read the open issue or pull request that repairs the base branch. Do not port the repair here and do not run the job again.',
  'code-error': 'Read the failing test and the lines this change touches in the code it covers.',
  'typecheck-failure': 'Read the first compiler error and the declaration it names.',
  'build-failure': 'Read the first bundler error and the import it names.',
  'dependency-failure': 'Read the lockfile change, if any, and the status of the package registry.',
  'migration-conflict': 'Compare the migration names and digests on this commit with those on the base and in the ledger.',
  'security-check-missing': 'Read the trigger and path conditions of the missing check in its workflow file.',
  'runner-capacity': 'Read the runner group status for the labels this job asks for.',
  'queue-delay': 'Read the job status once more after the waiting limit has passed.',
  'flaky-test': 'Compare the two attempts of the same test and read its shared state, clock and ordering assumptions.',
  'admission-failure': 'Read the admission record for this commit and the rule it names.',
  'deployment-failure': 'Read the deployment record and the version that is active now.',
  'smoke-failure': 'Read the version each host reports, then the failing check.',
  'insufficient-evidence': 'Read the first missing record listed in this diagnosis.',
};
const OWNER: Record<Cause, Diagnosis['owner']> = {
  'red-main': 'main-repair', 'code-error': 'change-author', 'typecheck-failure': 'change-author', 'build-failure': 'change-author', 'dependency-failure': 'change-author', 'migration-conflict': 'change-author',
  'security-check-missing': 'change-author', 'runner-capacity': 'platform-operator', 'queue-delay': 'nobody-yet', 'flaky-test': 'main-repair', 'admission-failure': 'release-operator', 'deployment-failure': 'release-operator', 'smoke-failure': 'release-operator', 'insufficient-evidence': 'unknown',
};

interface Failure { job: JobRecord; signatures: FailureSignature[]; step: string | null }

export function diagnose(input: DiagnosisInput): Diagnosis {
  if (input.schemaVersion !== DIAGNOSIS_SCHEMA) throw new AxalError('DIAGNOSIS_VERSION_UNKNOWN', 'unknown input version');
  const { headSha, subject } = input;
  const now = Date.parse(input.asOf);
  if (!Number.isFinite(now)) throw new AxalError('DIAGNOSIS_INPUT_INVALID', 'asOf is not a time');

  // 1. Only evidence of this commit and repository counts.
  const rejected: Diagnosis['rejectedEvidence'] = [];
  const own = <T extends { headSha: string; repository: string }>(records: T[], ref: (record: T) => string, commit = headSha): T[] => records.filter((record) => {
    const late = ['createdAt', 'startedAt', 'completedAt'].some((key) => Date.parse(String((record as Record<string, unknown>)[key] ?? '')) > now);
    const reason = record.repository !== input.repository ? 'another repository' : record.headSha !== commit ? `another commit (${record.headSha.slice(0, 12)})` : late ? 'dated after the time of the read' : null;
    if (reason) rejected.push({ ref: ref(record), reason });
    return !reason;
  });
  /** One record that was read twice: the newer reading counts. Two of one time that disagree leave no reading. */
  const disagreeing = new Set<string>();
  const once = <T extends { status: string; conclusion: string | null; observedAt: string }>(records: T[], ref: (record: T) => string): T[] => {
    const byRef = new Map<string, T[]>();
    for (const record of records) byRef.set(ref(record), [...(byRef.get(ref(record)) ?? []), record]);
    return [...byRef].flatMap(([name, readings]) => {
      if (readings.length === 1) return readings;
      const newest = readings.reduce((at, item) => (item.observedAt > at ? item.observedAt : at), '');
      const last = readings.filter((item) => item.observedAt === newest);
      if (last.every((item) => item.status === last[0]!.status && item.conclusion === last[0]!.conclusion)) return [last[0]!];
      for (const _ of last) rejected.push({ ref: name, reason: 'two readings of one time disagree' });
      disagreeing.add(name);
      return [];
    });
  };
  const runRef = (run: RunRecord): string => `run:${run.runId}/${run.attempt}`;
  const runs = once(own(input.runs, runRef), runRef);
  const elsewhere = new Set(input.runs.filter((run) => run.headSha !== headSha && !runs.some((other) => other.runId === run.runId)).map((run) => run.runId));
  const jobs = once(own(input.jobs, (job) => `job:${job.jobId}`), (job) => `job:${job.jobId}`).filter((job) => {
    if (!elsewhere.has(job.runId)) return true;
    rejected.push({ ref: `job:${job.jobId}`, reason: 'its run is of another commit' });
    return false;
  });
  const checks = once(own(input.checks, (check) => `check:${check.checkId}`), (check) => `check:${check.checkId}`);
  const assertions = own(input.assertions, (item) => `assertion:${item.assertionId}`);
  const jobIds = new Set(jobs.map((job) => job.jobId));
  const stepOf = (list: JobRecord[], entry: FailureSignature): string | null => list.find((job) => job.jobId === entry.jobId)?.steps.find((step) => step.name === entry.step)?.conclusion ?? null;
  const signatures = input.signatures.filter((item) => {
    const reason = !jobIds.has(item.jobId) ? 'its job is not on this commit' : stepOf(jobs, item) === 'success' ? 'its step succeeded, so it does not explain the failure' : null;
    if (reason) rejected.push({ ref: `signature:${item.jobId}/${item.code}`, reason });
    return !reason;
  });
  const baseUsable = input.baseline !== null && input.baseline.commit === input.baseSha;
  if (input.baseline && !baseUsable) rejected.push({ ref: `baseline:${input.baseline.commit.slice(0, 12)}`, reason: 'not the commit this change was tested against' });
  const base = baseUsable ? input.baseline! : null;
  const baseJobs = base ? own(base.jobs, (job) => `job:${job.jobId}`, base.commit) : [];
  const baseSlot = new Map((base?.runs ?? []).map((run) => [run.runId, run.workflowPath]));
  const baseSignatures = base ? base.signatures.filter((item) => baseJobs.some((job) => job.jobId === item.jobId)) : [];

  // 2. Facts about jobs and attempts.
  const url = (job: JobRecord): string => job.sourceUrl;
  const workflow = new Map<number, RunRecord>(runs.map((run) => [run.runId, run]));
  const slot = (job: JobRecord): string => `${workflow.get(job.runId)?.workflowPath ?? job.runId}\0${job.name}`;
  /** Two workflows can each have a job of this name. */
  const onBaseToo = (other: JobRecord, job: JobRecord): boolean => { const [was, now] = [baseSlot.get(other.runId), workflow.get(job.runId)?.workflowPath]; return other.name === job.name && (was === undefined || now === undefined || was === now); };
  const signed = (job: JobRecord): FailureSignature[] => signatures.filter((item) => item.jobId === job.jobId);
  const failedStep = (job: JobRecord): string | null => job.steps.find((step) => step.conclusion !== null && FAILED.has(step.conclusion))?.name ?? null;
  const failed = jobs.filter((job) => job.conclusion !== null && (FAILED.has(job.conclusion) || (job.conclusion === 'cancelled' && signed(job).length > 0)));
  // A job that only reports that others failed is a consequence. It says nothing about the cause.
  const summary = (job: JobRecord): boolean => signed(job).every((item) => item.code === 'exit-nonzero') && failed.some((other) => other !== job && other.runId === job.runId && other.attempt === job.attempt
    && (signed(other).some((item) => item.code !== 'exit-nonzero') || (signed(other).length > signed(job).length)) && (ms(other.completedAt) ?? 0) <= (ms(job.startedAt) ?? ms(job.completedAt) ?? Infinity));
  const byTime = (a: JobRecord, b: JobRecord): number => a.attempt - b.attempt || (ms(a.completedAt) ?? 0) - (ms(b.completedAt) ?? 0) || a.jobId - b.jobId;
  const failures: Failure[] = failed.filter((job) => !summary(job)).sort(byTime).map((job) => ({ job, signatures: signed(job), step: failedStep(job) }));
  const passedOnHead = (failure: Failure): JobRecord | undefined => jobs.find((job) => job !== failure.job && slot(job) === slot(failure.job) && job.conclusion === 'success');
  const repeated = (failure: Failure): Failure | undefined => failures.find((other) => other.job !== failure.job && slot(other.job) === slot(failure.job) && failure.signatures.some((a) => other.signatures.some((b) => same(a, b))));

  // 3. Hypotheses.
  const missing = new Set<string>();
  for (const { ref, reason } of rejected) if (reason === 'its run is of another commit') missing.add(`which commit ${ref} ran on; it and its run disagree`);
  for (const ref of disagreeing) missing.add(`one later reading of ${ref}; two readings of one time disagree`);
  const hypotheses: Omit<Hypothesis, 'rank'>[] = [];
  const add = (cause: Cause, confidence: number, text: string, supporting: EvidenceItem[], contradicting: EvidenceItem[] = []): void => {
    const known = hypotheses.find((item) => item.cause === cause);
    if (known) { known.supporting.push(...supporting); known.contradicting.push(...contradicting); if (confidence > known.confidence) Object.assign(known, { confidence, summary: text }); } else hypotheses.push({ cause, confidence, summary: text, supporting, contradicting, disconfirmedBy: DISCONFIRM[cause] });
  };
  const item = (ref: string, commit: string | null, statement: string, sourceUrl: string | null): EvidenceItem => ({ ref, commit, statement, sourceUrl });
  const jobItem = (job: JobRecord, statement: string): EvidenceItem => item(`job:${job.jobId}`, job.headSha, statement, url(job));
  const describe = ({ job, signatures: found, step }: Failure): EvidenceItem[] => [
    jobItem(job, `${job.name}, attempt ${job.attempt}: ${job.conclusion}${step ? ` in step "${step}"` : ''}`),
    ...found.map((entry) => item(`signature:${entry.jobId}/${entry.code}`, job.headSha, `${entry.code}: ${entry.subject}`, url(job))),
  ];
  const { migration } = input;
  // `worker-3-of-6` promises six jobs. If one is not there, the list is incomplete even when no gap was reported.
  const shards = new Map<string, { total: number; seen: Set<number> }>();
  for (const job of jobs) {
    const match = /^(.*?)(\d+)-?(?:of|\/)-?(\d+)(.*)$/i.exec(job.name.replace(/\s+/g, ''));
    if (!match) continue;
    const key = `${job.runId}/${job.attempt}/${match[1]}/${match[3]}${match[4]}`;
    const group = shards.get(key) ?? { total: Number(match[3]), seen: new Set<number>() };
    group.seen.add(Number(match[2]));
    shards.set(key, group);
  }
  // A re-run repeats only the failed jobs, so only a first attempt must be complete.
  const shardMissing = (job: JobRecord): boolean => job.attempt === 1 && !/\d+\s*-?(?:of|\/)-?\s*\d+/i.test(job.name) && [...shards].some(([key, group]) => key.startsWith(`${job.runId}/${job.attempt}/`) && group.seen.size < group.total);
  const publishSeen = (): boolean => jobs.some((job) => job.steps.some((step) => step.conclusion === 'success' && /deploy to|publish/i.test(step.name)) || (PUBLISH_JOB.test(job.name) && job.conclusion === 'success'));
  /** When this commit was published, as far as a finished job says. */
  const published = jobs.filter((job) => job.conclusion === 'success' && (PUBLISH_JOB.test(job.name) || job.steps.some((step) => step.conclusion === 'success' && /deploy to|publish/i.test(step.name)))).map((job) => ({ job, at: ms(job.completedAt) }));
  /** Why a failed check of the service says nothing about this version, or null. */
  const untested = (jobId: number): string | null => {
    if (!publishSeen()) return 'the result of the publish step, which decides whether the old or the new version was checked';
    const started = ms(jobs.find((job) => job.jobId === jobId)?.startedAt ?? null);
    // After the publish step, every reading shows a version that is neither this one nor the one before it.
    const since = Math.max(...published.map(({ at }) => at ?? Infinity));
    const served = input.hosts.filter((host) => Date.parse(host.observedAt) >= since);
    if (served.length && served.every((host) => host.commit !== null && host.commit !== headSha && host.commit !== input.baseSha)) return 'a check of the service while it served this version; every host reports another one';
    return started !== null && published.length > 0 && published.every(({ job, at }) => job.jobId !== jobId && at !== null && started < at) ? 'a check of the service that began after this version was published' : null;
  };
  const jobsPartial = input.coverage.gaps.some((gap) => /job|run/i.test(gap.resource));
  const baseGaps = (base?.coverage.gaps ?? []).filter((gap) => /job|run|signature|check/i.test(gap.resource));
  if (failures.length) for (const gap of baseGaps) missing.add(`on the base commit, ${gap.resource}: ${gap.code}`);
  const digests = migration ? (migration.candidateDigest === null || migration.ledgerDigest === null ? 'unknown' : migration.candidateDigest === migration.ledgerDigest ? 'equal' : 'different') : 'unknown';

  for (const failure of failures) {
    const { job } = failure;
    const evidence = describe(failure);
    const place = purpose(failure.step) ?? purpose(job.name) ?? purpose(workflow.get(job.runId)?.workflowName ?? null);
    const primary = failure.signatures.find((entry) => entry.code !== 'exit-nonzero') ?? failure.signatures[0];
    if (!primary && failure.step === null) {
      missing.add(`failed step and failure signature of job:${job.jobId} (${job.name})`);
      add('insufficient-evidence', 0.5, `${job.name} failed, but neither its step nor its error was read.`, evidence);
      continue;
    }
    // With only an exit code, this may be the echo of a job that was not read.
    if ((!primary || primary.code === 'exit-nonzero') && (jobsPartial || shardMissing(job))) {
      missing.add('the complete job list of the run');
      add('insufficient-evidence', 0.6, `${job.name} reports only an exit code, and other jobs of its run were not read.`, evidence);
      continue;
    }
    let cause: Cause | null = primary ? CODES[primary.code] ?? null : null;
    if (primary?.code === 'module-not-found') cause = place === 'dependency-failure' || place === 'typecheck-failure' || place === 'code-error' ? place : 'build-failure';
    if (primary?.code === 'exit-nonzero' || !primary) cause = mixed(failure.step ?? job.name) || mixed(primary?.subject ?? '') ? null : place;
    // One attempt that ran out of memory or disk fits a leak in the code as well as a machine that is too small.
    if ((primary?.code === 'out-of-memory' || primary?.code === 'no-space') && !passedOnHead(failure)) {
      missing.add(`a second result of "${job.name}", or its result on the base commit, with the memory and disk of its runner`);
      add('insufficient-evidence', 0.6, `${job.name} ran out of machine resources once, which the code or the machine could cause.`, evidence);
      add('runner-capacity', 0.4, 'The machine may be too small or too busy.', evidence); add('code-error', 0.35, 'The change may use too much memory or disk.', evidence);
      continue;
    }
    // The same assertion means something else once it runs against the published service.
    if ((primary?.code === 'assertion' || primary?.code === 'timeout') && (place === 'smoke-failure' || place === 'admission-failure' || place === 'deployment-failure')) cause = place;
    if (primary?.code === 'migration-apply' || ((!primary || primary.code === 'exit-nonzero') && subject === 'release' && /migration/i.test(`${failure.step ?? ''} ${failure.step === null ? job.name : ''}`))) {
      if (digests === 'different') cause = 'migration-conflict';
      else if (digests === 'equal') cause = 'deployment-failure';
      else {
        missing.add('candidate and ledger digests of the migration step');
        add('insufficient-evidence', 0.6, 'The migration step failed, and the digests that separate a ledger conflict from a failed statement were not captured.', evidence);
        add('migration-conflict', 0.3, 'The ledger may not match the candidate.', evidence); add('deployment-failure', 0.3, 'A migration statement may have failed.', evidence);
        continue;
      }
      evidence.push(item('migration', headSha, `candidate and ledger digests are ${digests}`, null));
    }
    if (!cause) {
      missing.add(`failure signature of job:${job.jobId} (${job.name})`);
      add('insufficient-evidence', 0.5, `${job.name} failed for a reason that was not recorded.`, evidence);
      continue;
    }

    // A step or job name says where it stopped, not why. Without the error, or the run it belongs to, the name only ranks a guess.
    // Digests that differ explain a failed migration step without its error.
    const explained = cause === 'migration-conflict' && digests === 'different';
    const unread = explained ? null : !primary || primary.code === 'exit-nonzero' ? `failure signature of job:${job.jobId} (${job.name})` : !workflow.has(job.runId) ? `run:${job.runId} of job:${job.jobId} (${job.name})` : null;
    // One exception: a type check, which has a single purpose, when the same job passed on the base commit, and nothing else failed.
    const purposeful = failures.length === 1 && !mixed(job.name) && failure.step !== null && cause === 'typecheck-failure' && subject !== 'release' && subject !== 'main' && !passedOnHead(failure) && baseJobs.find((other) => onBaseToo(other, job) && other.conclusion === 'success');
    if (unread) missing.add(unread);
    if (unread && workflow.has(job.runId) && purposeful) {
      add(cause, 0.65, `${job.name} fails in "${failure.step}" and passes on the base commit. The error itself was not read.`, [...evidence, item(`job:${purposeful.jobId}`, purposeful.headSha, `${purposeful.name} passed on the base commit`, url(purposeful))]);
      continue;
    }
    if (unread) {
      add('insufficient-evidence', 0.6, `${job.name} failed${failure.step ? ` in "${failure.step}"` : ''}, and ${primary && workflow.has(job.runId) ? 'only its exit code' : primary ? 'its workflow run' : 'its error'} ${primary && workflow.has(job.runId) ? 'was read' : 'was not read'}.`, evidence);
      add(cause, 0.4, `The name of the failed step or job points to this.`, evidence);
      continue;
    }

    // The run was tried again and failed again. This attempt does not say why the newest one failed.
    const latest = runs.filter((run) => run.runId === job.runId).reduce((a, b) => (b.attempt > a.attempt ? b : a));
    if (latest.attempt > job.attempt && latest.conclusion !== null && FAILED.has(latest.conclusion) && !failures.some((other) => other.job.runId === job.runId && other.job.attempt === latest.attempt && other.signatures.some((entry) => entry.code !== 'exit-nonzero'))) {
      missing.add(`the failed job and error of run:${latest.runId}/${latest.attempt}, the newest attempt`);
      add('insufficient-evidence', 0.6, `${job.name} explains attempt ${job.attempt}. Attempt ${latest.attempt} failed too, and why was not read.`, evidence);
      add(cause, 0.4, 'The newest attempt may have failed for the same reason.', evidence);
      continue;
    }
    // The error comes from another kind of step than the job is for, and no step was read to say that this one failed.
    if (primary && primary.step !== null && !job.steps.length && purpose(primary.step) !== null && purpose(job.name) !== null && purpose(primary.step) !== purpose(job.name)) {
      missing.add(`the steps of job:${job.jobId} (${job.name}), to know whether "${primary.step}" is the one that failed`);
      add('insufficient-evidence', 0.6, `${job.name} reports an error from "${primary.step}", and its steps were not read.`, evidence);
      add(cause, 0.4, 'That step may be the one that failed.', evidence);
      continue;
    }
    // One attempt has one outcome. A run or a check that says otherwise was read at another moment, or the failure was allowed.
    const opposite = runs.find((run) => run.runId === job.runId && run.attempt === job.attempt && run.conclusion === 'success')
      ?? (passedOnHead(failure) ? undefined : checks.find((check) => check.conclusion === 'success' && (check.checkId === job.jobId || check.name === job.name)));
    if (opposite) {
      const ref = 'checkId' in opposite ? `check:${opposite.checkId}` : `run:${opposite.runId}/${opposite.attempt}`;
      missing.add(`one later reading of job:${job.jobId} (${job.name}) and ${ref}, which disagree`);
      add('insufficient-evidence', 0.6, `${job.name} is recorded as failed, and ${ref} as success.`, evidence);
      add(cause, 0.4, 'The record of the job may be right.', evidence, [item(ref, opposite.headSha, `${ref}: success`, opposite.sourceUrl)]);
      continue;
    }
    // A test that runs out of time is a failed test. Any other step that does so was stopped before it could say what is wrong.
    if (primary?.code === 'timeout' && cause === 'code-error' && place !== 'code-error') {
      missing.add(`what "${failure.step ?? job.name}" was waiting for when it ran out of time`);
      add('insufficient-evidence', 0.6, `${job.name} ran out of time${failure.step ? ` in "${failure.step}"` : ''}, before it gave a result.`, evidence);
      if (place) add(place, 0.35, 'The name of the step points to this.', evidence);
      continue;
    }

    // Infrastructure outcomes do not depend on the change, so the base does not matter.
    if (cause === 'runner-capacity' || primary?.code === 'registry-unreachable') { add(cause, 0.85, cause === 'runner-capacity' ? `${job.name} lost its runner or ran out of machine resources.` : 'The package registry could not be reached.', evidence); continue; }

    const passed = passedOnHead(failure);
    // A later attempt got past this, so it explains the past and not what is failing now.
    if (passed && passed.attempt > job.attempt && failures.some((other) => other.job !== job && other.job.attempt >= passed.attempt && !passedOnHead(other))) {
      add(cause, 0.45, `${job.name} failed on attempt ${job.attempt} and succeeded on attempt ${passed.attempt}.`, evidence, [jobItem(passed, 'a later attempt succeeded')]);
      continue;
    }
    const early = subject === 'release' && cause === 'smoke-failure' ? untested(job.jobId) : null;
    if (early) {
      missing.add(early);
      add('insufficient-evidence', 0.6, 'The service failed its check, and nothing shows that it served this version then.', evidence);
      add('smoke-failure', 0.4, 'The new version may be faulty.', evidence); add('deployment-failure', 0.35, 'The new version may never have been published.', evidence);
      continue;
    }
    // The whole job ran out of its time, and no test is named. A slow machine, a hanging test and a hanging change look the same.
    if (primary?.code === 'timeout' && job.conclusion === 'timed_out' && !repeated(failure)) {
      missing.add(`the test that was running when job:${job.jobId} (${job.name}) reached its limit`);
      add('insufficient-evidence', 0.6, `${job.name} reached its time limit, and nothing says what it was doing.`, evidence);
      add(cause, 0.4, 'The change may hang.', evidence); add('runner-capacity', 0.3, 'The machine may be slow.', evidence);
      continue;
    }
    // The second attempt is green, but it did not run what failed.
    const notRun = passed && primary && assertions.find((one) => one.jobId === passed.jobId && one.subject === primary.subject && (one.outcome === 'skipped' || one.outcome === 'unavailable'));
    if (notRun) {
      missing.add(`a second result of ${primary!.subject}; attempt ${passed!.attempt} did not run it`);
      add('insufficient-evidence', 0.6, `${primary!.subject} failed once, and the attempt that passed did not run it.`, evidence);
      add(cause, 0.4, 'The failure may still be there.', evidence); add('flaky-test', 0.3, 'It may be unstable.', evidence);
      continue;
    }
    // Two records of one attempt that disagree cannot both be right.
    const denied = assertions.find((one) => one.outcome === 'pass' && one.jobId === job.jobId && one.attempt === job.attempt && primary !== undefined && one.subject === primary.subject);
    if (denied) {
      missing.add(`the original report of job:${job.jobId} (${job.name}), whose log and result disagree about ${primary!.subject}`);
      add('insufficient-evidence', 0.6, `The log of ${job.name} says that ${primary!.subject} failed, and its result says that it passed.`, evidence);
      add(cause, 0.4, 'The log may be right.', evidence, [item(`assertion:${denied.assertionId}`, denied.headSha, `${denied.oracle} ${denied.subject}: pass`, denied.sourceUrl)]);
      continue;
    }
    // A job that failed first, for a reason nobody read, may have left this one without what it needs.
    const upstream = primary && MISSING_FILE.test(`${primary.code} ${primary.subject}`) ? failures.find((other) => other !== failure && other.job.runId === job.runId && other.job.attempt === job.attempt && other.signatures.every((entry) => entry.code === 'exit-nonzero') && (ms(other.job.completedAt) ?? Infinity) <= (ms(job.startedAt) ?? -Infinity)) : undefined;
    if (upstream) {
      missing.add(`failure signature of job:${upstream.job.jobId} (${upstream.job.name}), which failed first`);
      add('insufficient-evidence', 0.6, `${job.name} misses a file, and ${upstream.job.name} failed before it for a reason that was not read.`, [...evidence, ...describe(upstream)]);
      add(cause, 0.4, `${job.name} may also fail by itself.`, evidence);
      continue;
    }
    // Outside a build, a missing module can be a wrong import or a package nobody declared.
    if (primary?.code === 'module-not-found' && place === 'code-error' && !baseJobs.some((other) => onBaseToo(other, job) && other.conclusion === 'success')) {
      missing.add(`what this change did to the manifest and the imports of "${job.name}", and its result on the base commit`);
      add('insufficient-evidence', 0.6, `${job.name} cannot find a module, and whether an import or a declaration is wrong was not read.`, evidence);
      add('code-error', 0.4, 'The import may be wrong.', evidence); add('dependency-failure', 0.4, 'The package may not be declared.', evidence);
      continue;
    }
    if (passed && !(cause === 'code-error' && RETRY_SENSITIVE.has(primary!.code))) {
      missing.add(`why "${job.name}" both failed and passed on this commit`);
      add('insufficient-evidence', 0.6, `${job.name} failed and passed on the same commit, which this kind of error does not explain.`, [...evidence, jobItem(passed, 'the same job passed on this commit')]);
      add(cause, 0.4, `${job.name} failed once.`, evidence, [jobItem(passed, 'the same job passed on this commit')]);
      continue;
    }
    if (passed && RETRY_SENSITIVE.has(primary!.code) && cause === 'code-error') {
      add('flaky-test', 0.88, `${job.name} failed and passed on the same commit.`, [...evidence, jobItem(passed, `${passed.name}, attempt ${passed.attempt}: success on the same commit`)]);
      add('code-error', 0.2, 'A real defect that shows only sometimes.', evidence, [jobItem(passed, 'the same job passed on this commit')]);
      continue;
    }

    if (subject === 'pull-request' || subject === 'merge-queue') {
      const seenOnBase = failure.signatures.filter((entry) => baseSignatures.some((other) => same(entry, other)));
      const doubtful = seenOnBase.length ? baseJobs.find((other) => other.conclusion === 'success' && baseSignatures.some((entry) => entry.jobId === other.jobId && seenOnBase.some((one) => same(one, entry)))) : undefined;
      if (doubtful) {
        missing.add(`one later reading of job:${doubtful.jobId} (${doubtful.name}) on the base commit, whose error and result disagree`);
        add('insufficient-evidence', 0.6, `The base commit reports the same error from a job that succeeded, so one of the two is wrong.`, evidence);
        add(cause, 0.4, `${job.name} may fail because of this change.`, evidence); add('red-main', 0.35, 'The base commit may already be failing.', evidence);
        continue;
      }
      const recovered = seenOnBase.length ? baseJobs.find((other) => onBaseToo(other, job) && other.conclusion === 'success') : undefined;
      if (recovered && cause === 'code-error' && RETRY_SENSITIVE.has(seenOnBase[0]!.code)) {
        add('flaky-test', 0.7, `${job.name} failed the same way on the base commit and also passed there.`, [...evidence, jobItem(recovered, `${recovered.name} passed on the base commit after the same failure`)]);
        add('code-error', 0.4, 'This change may make the failure certain.', evidence);
        continue;
      }
      const onBase = recovered ? [] : seenOnBase;
      if (onBase.length) {
        const fresh = failure.signatures.filter((entry) => !onBase.includes(entry) && entry.code !== 'exit-nonzero');
        add('red-main', fresh.length ? 0.6 : 0.92, `The base commit already fails with ${onBase[0]!.code}: ${onBase[0]!.subject}.`, [...evidence, ...onBase.map((entry) => item(`baseline:${entry.code}`, base!.commit, `the base commit reports ${entry.code}: ${entry.subject}`, null))]);
        if (fresh.length) add(cause, 0.7, `Besides the failure on the base, this commit adds ${fresh[0]!.code}: ${fresh[0]!.subject}.`, evidence);
        continue;
      }
      const baseRun = baseJobs.filter((other) => onBaseToo(other, job) && other.status === 'completed');
      const basePassed = baseRun.find((other) => other.conclusion === 'success');
      const again = repeated(failure);
      const unreadOnBase = basePassed && primary && RETRY_SENSITIVE.has(primary.code) ? baseRun.find((other) => other.conclusion !== null && FAILED.has(other.conclusion) && baseSignatures.every((entry) => entry.jobId !== other.jobId || entry.code === 'exit-nonzero')) : undefined;
      if (unreadOnBase) {
        missing.add(`failure signature of job:${unreadOnBase.jobId} (${unreadOnBase.name}) on the base commit`);
        add('insufficient-evidence', 0.6, `${job.name} failed here, and on the base commit it failed once for a reason that was not read.`, [...evidence, item(`job:${unreadOnBase.jobId}`, unreadOnBase.headSha, `${unreadOnBase.name}: ${unreadOnBase.conclusion} on the base commit`, url(unreadOnBase))]);
        add(cause, 0.4, `${job.name} may fail because of this change.`, evidence); add('flaky-test', 0.4, 'It may be the same unstable test.', evidence);
      } else if (basePassed) {
        evidence.push(item(`job:${basePassed.jobId}`, basePassed.headSha, `${basePassed.name} passed on the base commit`, url(basePassed)));
        add(cause, 0.9, `${job.name} fails here and passes on the base commit.`, evidence);
      } else if (baseRun.length && !baseGaps.length && baseRun.every((other) => baseSignatures.some((entry) => entry.jobId === other.jobId))) {
        add(cause, 0.75, `${job.name} also fails on the base commit, but with a different error.`, evidence, baseRun.map((other) => item(`job:${other.jobId}`, other.headSha, `${other.name}: ${other.conclusion} on the base commit`, url(other))));
      } else if (cause === 'code-error' || (baseRun.length && cause !== 'migration-conflict')) {
        missing.add(`result and failure signature of "${job.name}" on the base commit${input.baseSha ? ` ${input.baseSha.slice(0, 12)}` : ''}`);
        if (again && !baseRun.length) add(cause, 0.65, `${job.name} fails the same way on every attempt. The base commit was not read.`, [...evidence, ...describe(again)]);
        else {
          add('insufficient-evidence', 0.6, `${job.name} failed, and whether the base commit already fails the same way was not read.`, evidence);
          add(cause, 0.4, `${job.name} may fail because of this change.`, evidence); add('red-main', 0.35, 'The base commit may already be failing.', evidence);
        }
      } else {
        missing.add(`result of "${job.name}" on the base commit, which decides who owns the repair`);
        // An open issue with this very error says that the base may have it too.
        const reported = input.relatedIssues.find((issue) => issue.state === 'open' && issue.signature !== null && failure.signatures.some((entry) => sameName(issue.signature!, entry)));
        if (reported) {
          add('insufficient-evidence', 0.6, `${job.name} failed with an error that open issue ${reported.number} already names, and the base commit was not read.`, evidence);
          add(cause, 0.4, 'This change may cause it.', evidence); add('red-main', 0.4, 'The base commit may already have it.', evidence);
          continue;
        }
        add(cause, 0.7, `${job.name} failed. The base commit was not read, so who owns the repair is open.`, evidence);
      }
      continue;
    }
    add(cause, 0.88, `${job.name} failed${failure.step ? ` in "${failure.step}"` : ''}.`, evidence);
  }

  // Different outcomes of one assertion on one commit.
  for (const one of assertions) if (one.outcome === 'fail') {
    const evidence = [item(`assertion:${one.assertionId}`, one.headSha, `${one.oracle} ${one.subject}: expected ${one.expected}, got ${one.actual}`, one.sourceUrl)];
    const other = assertions.find((entry) => entry.assertionId === one.assertionId && entry.outcome === 'pass');
    if (failures.some((failure) => failure.job.jobId === one.jobId && failure.signatures.length)) continue;
    if (other && one.oracle !== 'http-status' && one.oracle !== 'version-match') add('flaky-test', 0.8, `${one.subject} has two outcomes on one commit.`, evidence);
    else if ((one.oracle === 'http-status' || one.oracle === 'version-match') && subject === 'release' && untested(one.jobId)) {
      missing.add(untested(one.jobId)!);
      add('insufficient-evidence', 0.6, 'The service did not answer as expected, and nothing shows that it served this version then.', evidence);
      add('smoke-failure', 0.4, 'The new version may be faulty.', evidence);
    } else if (one.oracle === 'http-status' || one.oracle === 'version-match') add('smoke-failure', 0.85, `${one.subject} did not answer as expected.`, evidence);
    else if (one.oracle === 'ledger-digest') add('migration-conflict', 0.85, 'The ledger does not hold what this commit expects.', evidence);
  }

  // Jobs that never started.
  for (const job of jobs) if (job.conclusion === 'cancelled' && !job.runnerAssigned && job.startedAt === null && !signed(job).length) {
    const waited = between(job.createdAt, job.completedAt);
    if (waited !== null && waited > LIMITS.queueMs && !jobs.some((other) => other !== job && slot(other) === slot(job) && other.attempt > job.attempt)) add('runner-capacity', 0.8, `${job.name} waited past its limit for a runner and was cancelled.`, [jobItem(job, `${job.name} waited ${minutes(waited)}, never had a runner and was cancelled; the limit is ${minutes(LIMITS.queueMs)}`)]);
  }
  // A finished run has no waiting job, so one of the two records is out of date.
  const outdated = (job: JobRecord): RunRecord | undefined => runs.find((run) => run.runId === job.runId && run.attempt === job.attempt && run.status === 'completed');
  const waiting = jobs.filter((job) => WAITING.has(job.status) && !job.runnerAssigned && !outdated(job));
  for (const job of jobs) if (job.status !== 'completed' && outdated(job)) {
    missing.add(`one later reading of job:${job.jobId} (${job.name}) and its run, which disagree`);
    add('insufficient-evidence', 0.6, `${job.name} is recorded as ${job.status}, and its run as completed.`, [jobItem(job, `${job.name}: ${job.status}`)]);
  }
  for (const job of waiting) {
    const age = job.createdAt === null ? null : now - Date.parse(job.createdAt);
    if (age === null) { missing.add(`creation time of job:${job.jobId}`); continue; }
    // `queued` waits for a machine. `waiting` and `pending` wait for approval or for another run of the group.
    const hosted = job.status === 'queued' && !job.runnerLabels.some((label) => /self-hosted/i.test(label));
    const limit = hosted ? LIMITS.hostedStartMs : LIMITS.queueMs;
    const evidence = [jobItem(job, `${job.name} has waited ${minutes(age)} without a runner; the limit is ${minutes(limit)}`)];
    if (age > limit) add('runner-capacity', 0.85, `${job.name} has waited past its limit without a runner.`, evidence);
    else add('queue-delay', 0.8, `${job.name} is waiting within its limit. Nothing has failed.`, evidence);
  }
  const runsWithJobs = new Set(jobs.map((job) => `${job.runId}/${job.attempt}`));
  const gaps = input.coverage.gaps;
  const gapFor = (pattern: RegExp): boolean => gaps.some((gap) => pattern.test(gap.resource));
  for (const run of runs) if (!runsWithJobs.has(`${run.runId}/${run.attempt}`)) {
    const evidence = [item(`run:${run.runId}/${run.attempt}`, run.headSha, `${run.workflowName}: ${run.conclusion ?? run.status}, no jobs read`, run.sourceUrl)];
    if (WAITING.has(run.status) && !gapFor(/job/i)) {
      const age = now - Date.parse(run.createdAt);
      if (age > LIMITS.queueMs) add('runner-capacity', 0.75, `${run.workflowName} has waited ${minutes(age)}.`, evidence); else add('queue-delay', 0.75, `${run.workflowName} has not started yet.`, evidence);
    } else if (run.conclusion !== 'success' && run.conclusion !== 'skipped') {
      missing.add(`jobs of run:${run.runId}/${run.attempt}`);
      add('insufficient-evidence', 0.55, `The jobs of ${run.workflowName} were not read.`, evidence);
    }
  }

  // Required security checks. A skipped one lets GitHub merge, but nothing was scanned.
  const required = input.rules?.requiredChecks ?? [];
  /** The required app reported it, or the rule names no app. A job is a check of GitHub Actions. */
  const fits = (rule: { appId: number | null }, app: number | null): boolean => rule.appId === null || rule.appId === app;
  const seen = (rule: { appId: number | null }, name: string, digest?: string): { conclusion: string | null; status: string; ref: string; url: string }[] => [
    ...checks.filter((check) => check.name === name && check.nameDigest === digest && fits(rule, check.appId)).map((check) => ({ conclusion: check.conclusion, status: check.status, ref: `check:${check.checkId}`, url: check.sourceUrl })),
    ...jobs.filter((job) => digest === undefined && job.name === name && fits(rule, ACTIONS_APP)).map((job) => ({ conclusion: job.conclusion, status: job.status, ref: `job:${job.jobId}`, url: job.sourceUrl })),
  ];
  const checksComplete = !gapFor(/check|run|job/i) && (input.coverage.complete || gaps.length > 0);
  // A run that was cancelled or could not start leaves out every check it holds. That says nothing about this one.
  const halted = runs.find((run) => (run.conclusion === 'startup_failure' || run.conclusion === 'cancelled') && !runs.some((other) => other.runId === run.runId && other.attempt > run.attempt));
  /** The newest check of each app that has this name. The worst of them counts, because none replaces another. */
  const requiredStates = required.map((rule): RequiredState => {
    const named = checks.filter((check) => check.name === rule.context && check.nameDigest === rule.contextDigest);
    const latest = new Map<number | null, (typeof checks)[number]>();
    for (const check of named.filter((item) => fits(rule, item.appId))) { const known = latest.get(check.appId); if (!known || (check.startedAt ?? '9') > (known.startedAt ?? '9') || ((check.startedAt ?? '9') === (known.startedAt ?? '9') && check.checkId > known.checkId)) latest.set(check.appId, check); }
    const judge = (status: string, conclusion: string | null): RequiredState['state'] => (status !== 'completed' ? (WAITING.has(status) ? 'queued' : 'running') : conclusion === 'success' || conclusion === 'neutral' ? 'satisfied' : conclusion === 'skipped' ? 'skipped' : conclusion === 'cancelled' || conclusion === 'stale' ? 'cancelled' : conclusion === null ? 'contradictory' : 'failed');
    const own = jobs.filter((job) => rule.contextDigest === undefined && job.name === rule.context && fits(rule, ACTIONS_APP)).sort(byTime).at(-1);
    const entries = [...latest.values()].map((check) => ({ ref: `check:${check.checkId}`, state: judge(check.status, check.conclusion) }));
    if (own) entries.push({ ref: `job:${own.jobId}`, state: judge(own.status, own.conclusion) });
    const worst = ['failed', 'contradictory', 'cancelled', 'queued', 'running', 'skipped', 'satisfied'] as const;
    entries.sort((a, b) => worst.indexOf(a.state as never) - worst.indexOf(b.state as never));
    const [first] = entries;
    const base = { context: rule.context, appId: rule.appId };
    if (!first) return { ...base, state: !checksComplete ? 'unavailable' : named.length ? 'wrong-app' : 'missing', ref: named[0] ? `check:${named[0].checkId}` : null };
    // The check and the job of one name both ended, one well and one badly.
    if (own && latest.size === 1 && own.status === 'completed' && first.state === 'failed' && entries.at(-1)!.state === 'satisfied') return { ...base, state: 'contradictory', ref: first.ref };
    // A success may have been replaced by something that a cut list does not show.
    return { ...base, state: first.state === 'satisfied' && !checksComplete ? 'unavailable' : first.state, ref: first.ref };
  });
  for (const rule of required) {
    const { context, contextDigest } = rule;
    const found = seen(rule, context, contextDigest);
    if (found.some((entry) => entry.conclusion === 'success' || entry.conclusion === 'neutral' || (entry.conclusion !== null && FAILED.has(entry.conclusion)) || entry.status !== 'completed')) continue;
    const security = SECURITY.test(context);
    if (found.length) {
      const evidence = found.map((entry) => item(entry.ref, headSha, `${context}: ${entry.conclusion}`, entry.url));
      if (security && !(halted && found.every((entry) => entry.conclusion === 'cancelled'))) add('security-check-missing', 0.8, `${context} is required and was ${found[0]!.conclusion} on this commit.`, evidence);
      else missing.add(`a completed "${context}" on this commit; it was ${found[0]!.conclusion}`);
    } else if (!checksComplete) missing.add(`the complete list of checks on ${headSha.slice(0, 12)}, to know whether "${context}" exists`);
    else if (requiredStates.find((entry) => entry.context === context && entry.appId === rule.appId)!.state === 'wrong-app') {
      const others = checks.filter((check) => check.name === context).map((check) => item(`check:${check.checkId}`, headSha, `${context} from app ${check.appId ?? 'unknown'}: ${check.conclusion ?? check.status}`, check.sourceUrl));
      if (security) add('security-check-missing', 0.8, `${context} is required from app ${rule.appId}, and only another app reported it.`, [item('rules', null, `${context} is required from app ${rule.appId}`, input.rules!.sourceUrl)], others);
      else missing.add(`"${context}" from app ${rule.appId}; only another app reported a check of that name`);
    }
    else if (security && halted) missing.add(`"${context}" on this commit; run:${halted.runId}/${halted.attempt} ended as ${halted.conclusion}`);
    else if (security) add('security-check-missing', 0.8, `${context} is required and does not exist on this commit.`, [item('rules', null, `${context} is required`, input.rules!.sourceUrl)], rejected.length ? [item('rejected', null, 'results on other commits were found and do not count', null)] : []);
    else missing.add(`"${context}" on this commit; it is required and was never reported`);
  }
  if (input.rules?.unevaluated?.length) missing.add(`whether the rules ${input.rules.unevaluated.join(', ')} are met; they were not evaluated`);
  if (!input.rules) {
    const skipped = [...checks, ...jobs].filter((entry) => entry.conclusion === 'skipped' && SECURITY.test(entry.name));
    if (skipped.length || (!failures.length && !waiting.length)) missing.add('the required checks of the branch');
  }

  // 4. Release stages. A matching version says what is running, not that it works.
  const release = subject === 'release' ? stages() : null;
  function stages(): NonNullable<Diagnosis['release']> {
    const stage = (causes: Cause[], pattern: RegExp): Stage => {
      if (failures.some((failure) => { const own = purpose(failure.step) ?? purpose(failure.job.name); return own !== null && causes.includes(own) && pattern.test(`${failure.step ?? ''} ${failure.job.name}`); })) return 'no';
      const done = jobs.filter((job) => pattern.test(job.name) || job.steps.some((step) => pattern.test(step.name)));
      return done.some((job) => (pattern.test(job.name) && job.conclusion === 'success') || job.steps.some((step) => pattern.test(step.name) && step.conclusion === 'success')) ? 'yes' : 'unknown';
    };
    const versions = new Set(input.hosts.map((host) => host.commit));
    const healthy = stage(['smoke-failure'], /smoke|health/i);
    return {
      admitted: failures.some((failure) => failure.signatures.some((entry) => entry.code === 'admission-refused')) ? 'no' : stage(['admission-failure'], /admission|admit/i),
      migrated: migration?.outcome === 'applied' ? 'yes' : migration?.outcome === 'failed' ? 'no' : stage(['deployment-failure', 'migration-conflict'], /migration/i),
      published: failures.some((failure) => failure.signatures.some((entry) => entry.code === 'publish-refused')) ? 'no' : stage(['deployment-failure'], /deploy to|publish|^deploy$/i),
      versionMatches: input.hosts.length === 0 || versions.has(null) || (versions.size > 1 && versions.has(headSha)) ? 'unknown' : versions.size === 1 && versions.has(headSha) ? 'yes' : 'no',
      healthy: healthy === 'yes' && assertions.some((entry) => entry.outcome === 'unavailable' || entry.outcome === 'skipped') ? 'unknown' : healthy,
    };
  }
  if (release && !failures.length) {
    const versions = new Set(input.hosts.map((host) => host.commit));
    if (migration?.outcome === 'failed') {
      if (digests === 'different') add('migration-conflict', 0.8, 'The migration failed and the ledger does not match the candidate.', [item('migration', headSha, 'candidate and ledger digests differ', null)]);
      else if (digests === 'equal') add('deployment-failure', 0.8, 'The migration failed on a matching ledger.', [item('migration', headSha, 'candidate and ledger digests are equal', null)]);
      else missing.add('candidate and ledger digests of the migration step');
    } else if (digests === 'different' && migration?.outcome !== 'applied') add('migration-conflict', 0.7, 'The ledger does not match the candidate.', [item('migration', headSha, 'candidate and ledger digests differ', null)]);
    if (migration && (migration.outcome === 'unknown' || migration.outcome === 'not-started')) missing.add('outcome of the migration step');
    if (versions.size > 1) missing.add('one later version reading from every host; they disagree');
    if (release.published !== 'yes') missing.add('the deployment record of this commit');
    if (release.versionMatches === 'unknown' && versions.size <= 1) missing.add('the version each host reports');
    if (release.healthy !== 'yes') missing.add('a complete smoke result for this commit');
  }
  for (const gap of gaps) missing.add(`${gap.resource}: ${gap.code}`);

  // A failure that no job explains. Without this, a passing job would hide a failed check or run.
  const newest = new Map<number, RunRecord>();
  for (const run of runs) if (run.attempt >= (newest.get(run.runId)?.attempt ?? 0)) newest.set(run.runId, run);
  const judged = new Map<string, (typeof checks)[number]>();
  for (const check of checks) { const key = `${check.name}\0${check.nameDigest ?? ''}\0${check.appId}`; const known = judged.get(key); if (!known || (check.startedAt ?? '9') > (known.startedAt ?? '9') || ((check.startedAt ?? '9') === (known.startedAt ?? '9') && check.checkId > known.checkId)) judged.set(key, check); }
  const unexplained: EvidenceItem[] = [];
  const unsettled = (ref: string, name: string, state: string | null, sourceUrl: string, explained: boolean): void => {
    if (state !== null && CLEAN.has(state)) return;
    if (state !== null && FAILED.has(state)) { if (!explained) { unexplained.push(item(ref, headSha, `${name}: ${state}`, sourceUrl)); missing.add(`the failed job and step behind ${ref} (${name})`); } return; }
    if (!hypotheses.length) missing.add(`a final result of ${ref} (${name}); it is ${state ?? 'not finished'}`);
  };
  for (const run of newest.values()) if (run.status === 'completed') unsettled(`run:${run.runId}/${run.attempt}`, run.workflowName, run.conclusion, run.sourceUrl, failed.some((job) => job.runId === run.runId) || !runsWithJobs.has(`${run.runId}/${run.attempt}`));
  for (const check of judged.values()) unsettled(`check:${check.checkId}`, check.name, check.conclusion, check.sourceUrl, failed.some((job) => job.name === check.name));
  for (const job of jobs) if (job.status === 'completed' && !failed.includes(job) && !jobs.some((other) => other !== job && slot(other) === slot(job) && other.conclusion === 'success')) unsettled(`job:${job.jobId}`, job.name, job.conclusion, url(job), true);
  if (unexplained.length) {
    add('insufficient-evidence', 0.55, 'Something failed on this commit, and the job behind it was not read.', unexplained);
    for (const entry of hypotheses) if (entry.cause === 'queue-delay' || entry.cause === 'security-check-missing') entry.confidence = Math.min(entry.confidence, 0.45);
  }

  // 5. Rank. Waiting and missing checks never outrank a failure that was seen.
  const real = hypotheses.filter((entry) => !['queue-delay', 'security-check-missing', 'insufficient-evidence'].includes(entry.cause) && entry.confidence >= 0.5);
  if (real.length || failures.length) for (const entry of hypotheses) if (entry.cause === 'queue-delay' || entry.cause === 'security-check-missing') entry.confidence = Math.min(entry.confidence, 0.45);
  // Within a release the earliest failed stage explains the later ones.
  const stageOf = (cause: Cause): number => ORDER.indexOf(cause);
  if (subject === 'release') { const first = Math.min(...real.map((entry) => stageOf(entry.cause))); for (const entry of real) if (stageOf(entry.cause) > first && entry.cause !== 'runner-capacity') entry.confidence = Math.min(entry.confidence, 0.6); }
  hypotheses.sort((a, b) => b.confidence - a.confidence || stageOf(a.cause) - stageOf(b.cause));

  const active = [...jobs, ...newest.values(), ...judged.values()].some((record) => record.status !== 'completed');
  // Something has to have run. A commit on which all was skipped was not tested.
  const ran = [...jobs, ...checks].some((record) => record.conclusion === 'success' || record.conclusion === 'neutral');
  if (!hypotheses.length && !missing.size && !ran && jobs.length + checks.length) missing.add(`a job or check that ran on ${headSha.slice(0, 12)}; all of them were skipped`);
  if (!hypotheses.length && !missing.size) for (const entry of requiredStates) if (entry.state !== 'satisfied') missing.add(`a success of "${entry.context}" on this commit; it is ${entry.state}`);
  const everythingRead = missing.size === 0 && jobs.length + checks.length > 0 && !active;
  if (!hypotheses.length && !everythingRead) {
    if (!jobs.length && !checks.length) missing.add(`any run or check on ${headSha.slice(0, 12)}`);
    if (active) missing.add('the final state of the jobs that are still running');
    add('insufficient-evidence', 0.6, rejected.length ? 'Only results of other commits were found, and those prove nothing about this one.' : 'Nothing that was read shows a cause.', []);
  }
  const top = hypotheses[0];
  const verdict = !top ? 'nothing-failed' : top.cause === 'insufficient-evidence' ? 'inconclusive' : 'cause-identified';
  const ranked: Hypothesis[] = hypotheses.map((entry, index) => ({ rank: index + 1, ...entry }));

  // 6. Everything a reader needs to act once and not twice.
  const cause = top?.cause ?? 'insufficient-evidence';
  const topSignature = failures.flatMap((failure) => failure.signatures).filter((entry) => top?.supporting.some((support) => support.ref === `signature:${entry.jobId}/${entry.code}`)).map((entry) => `${entry.code}:${entry.subject}`).sort()[0] ?? null;
  const allSignatures = new Set(failures.flatMap((failure) => failure.signatures.map((entry) => `${entry.code}:${entry.subject}`)));
  const ownerOpen = [...missing].some((entry) => entry.includes('decides who owns')) && OWNER[cause] === 'change-author';
  return {
    schemaVersion: DIAGNOSIS_SCHEMA, classifierVersion: CLASSIFIER_VERSION, repository: input.repository, headSha, inputDigest: digestOf(input), verdict, hypotheses: ranked, missingReceipts: [...missing],
    // A similar title is not a link. Only the same signature is.
    relatedIssues: input.relatedIssues.filter((issue) => issue.signature !== null && allSignatures.has(issue.signature)).map(({ number, title, state, signature }) => ({ number, title, state, basis: `same signature ${signature}` })),
    owner: !top ? 'nobody-yet' : ownerOpen ? 'unknown' : subject === 'main' && OWNER[cause] === 'change-author' ? 'main-repair' : OWNER[cause],
    nextStep: !top ? 'No further step: every record that was asked for shows success.' : cause === 'insufficient-evidence' && missing.size ? `Read ${[...missing][0]}.` : NEXT[cause],
    dedupeKey: digestOf([input.repository, cause, topSignature ?? failures.map((failure) => failure.job.name).sort()[0] ?? null]),
    required: requiredStates,
    attempts: {
      original: failures[0] ? `run:${failures[0].job.runId}/${failures[0].job.attempt} ${failures[0].job.name}: ${failures[0].job.conclusion}` : null,
      later: failures[0] ? jobs.filter((job) => slot(job) === slot(failures[0]!.job) && job !== failures[0]!.job && byTime(failures[0]!.job, job) < 0).sort(byTime).map((job) => `run:${job.runId}/${job.attempt} ${job.name}: ${job.conclusion ?? job.status}`) : [],
    },
    release,
    timing: [...jobs].sort(byTime).map((job) => ({ jobId: job.jobId, name: job.name, queueMs: job.startedAt === null || !job.runnerAssigned ? (WAITING.has(job.status) ? between(job.createdAt, input.asOf) : null) : between(job.createdAt, job.startedAt), runMs: job.runnerAssigned ? between(job.startedAt, job.completedAt) : null, conclusion: job.conclusion })),
    rejectedEvidence: rejected,
  };
}
