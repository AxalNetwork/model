/**
 * Makes the record of a complete run from GitHub evidence that was read before (#10) and a statement of what ran (#222).
 *
 * The statement comes from a file, so it proves nothing by itself. The run, its attempts, its jobs and the result of each
 * test must be in the evidence store with the same values. Nothing here asks GitHub, starts a run or writes a file.
 */
import { AxalError, compileSchema, digestOf, ManualClock, type Sha256Digest } from '#shared';
import { assertionId, contradictions, EvidenceStore, type AssertionRecord, type Coverage, type EvidenceRecord, type JobRecord, type RunRecord } from '../github/read/index.ts';
import type { CommitSha } from '../mirror/index.ts';
import type { Change } from './recommend.ts';
import { byTest, changesDigest, COMPLETE_RUN_SCHEMA, inventoryDigest, RUN_LIMITS, verifyRun, type CompleteRun, type RunAttempt, type RunTest } from './replay-run.ts';

export const RUN_STATEMENT_SCHEMA = 'axal.run-statement/1' as const;
export const RUN_BUNDLE_SCHEMA = 'axal.run-bundle/1' as const;
export interface StatedResult { leg: string; path: string; shard: number; attempt: number; outcome: 'passed' | 'failed' | 'skipped' | 'cancelled'; ms: number | null }
export interface RunStatement {
  schemaVersion: typeof RUN_STATEMENT_SCHEMA;
  origin: CompleteRun['origin'];
  runId: number; baseSha: CommitSha; headSha: CommitSha;
  changes: Change[];
  matrix: CompleteRun['matrix'];
  /** The job of each shard in each attempt that ran it. `job` is the name GitHub shows. */
  shards: { leg: string; index: number; attempt: number; jobId: number; job: string }[];
  /** Names of the jobs that run no test of the suite. A job that is in neither list refuses the run. */
  otherJobs: string[];
  /** What had to run, listed before the run. */
  inventory: { leg: string; tests: string[] }[];
  results: StatedResult[];
  required: string[];
}
/** A statement with the evidence for it in one file. */
export interface RunBundle { schemaVersion: typeof RUN_BUNDLE_SCHEMA; repository: string; statement: RunStatement; evidence: EvidenceRecord[]; reads: { resource: string; coverage: Coverage; observedAt: string }[] }

const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };
const closed = (properties: Record<string, object>, optional: Record<string, object> = {}): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties: { ...properties, ...optional } });
const list = (items: object, maxItems: number, minItems = 0): object => ({ type: 'array', minItems, maxItems, items });
const SHA = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const TEXT = { type: 'string', minLength: 1, maxLength: 300, pattern: '^\\S(?:.*\\S)?$' };
const ID = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const TIME = { type: 'string', pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' };
const statementIssues = compileSchema(closed({
  schemaVersion: { const: RUN_STATEMENT_SCHEMA }, origin: { enum: ['synthetic', 'recorded'] }, runId: ID, baseSha: SHA, headSha: SHA,
  changes: list(closed({ path: TEXT, change: { enum: ['added', 'modified', 'deleted', 'renamed'] } }, { previousPath: TEXT }), 100_000, 1),
  matrix: list(closed({ leg: TEXT, values: { type: 'object', maxProperties: 20, additionalProperties: TEXT }, shards: { type: 'integer', minimum: 1, maximum: RUN_LIMITS.shards } }), RUN_LIMITS.legs, 1),
  shards: list(closed({ leg: TEXT, index: ID, attempt: ID, jobId: ID, job: TEXT }), RUN_LIMITS.shards * RUN_LIMITS.attempts, 1), otherJobs: list(TEXT, 10_000),
  inventory: list(closed({ leg: TEXT, tests: list(TEXT, RUN_LIMITS.tests, 1) }), RUN_LIMITS.legs, 1),
  results: list(closed({ leg: TEXT, path: TEXT, shard: ID, attempt: ID, outcome: { enum: ['passed', 'failed', 'skipped', 'cancelled'] }, ms: { type: ['integer', 'null'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }), RUN_LIMITS.tests * 2, 1),
  required: list(TEXT, RUN_LIMITS.tests),
}));
/** Only what is read here. The reader of #10 made the records, and their digest covers every other field. */
const open = (properties: Record<string, object>): object => ({ type: 'object', required: Object.keys(properties), properties });
const COMMON = { schemaVersion: { const: 'axal.ci-evidence/1' }, repository: TEXT, observedAt: TIME, headSha: SHA, runId: ID, attempt: ID };
const maybe = (type: object): object => ({ anyOf: [type, { type: 'null' }] });
const STATE = { status: { type: 'string' }, conclusion: maybe({ type: 'string' }) };
const recordIssues: Record<string, ReturnType<typeof compileSchema>> = {
  run: compileSchema(open({ ...COMMON, ...STATE, workflowId: ID, workflowPath: TEXT, event: TEXT, createdAt: TIME, startedAt: maybe(TIME), updatedAt: TIME })),
  job: compileSchema(open({ ...COMMON, ...STATE, jobId: ID, name: TEXT, startedAt: maybe(TIME), completedAt: maybe(TIME) })),
  assertion: compileSchema(open({ ...COMMON, jobId: ID, assertionId: TEXT, oracle: { enum: ['exit-code', 'test-count', 'http-status', 'version-match', 'ledger-digest'] }, outcome: { enum: ['pass', 'fail', 'skipped', 'unavailable'] }, subject: TEXT, expected: { type: 'string' }, actual: maybe({ type: 'string' }) })),
};
function genuine<T extends EvidenceRecord>(record: T): T {
  const { observedAt: _at, evidenceDigest, ...body } = record;
  if (!Object.hasOwn(recordIssues, record.type) || recordIssues[record.type]!(record).length || digestOf(body) !== evidenceDigest) return refuse('RUN_EVIDENCE_INVALID', 'an evidence record has a wrong shape, or its digest does not follow from it');
  return record;
}

/** Puts the evidence of a bundle into a store in memory. The caller closes it. */
export function openBundle(value: unknown): { statement: unknown; store: EvidenceStore } {
  const bundle = value as RunBundle | null;
  if (bundleIssues(bundle).length) return refuse('RUN_BUNDLE_INVALID', 'the file is not a run with its evidence');
  const { repository, statement, evidence, reads } = bundle!;
  // The store only needs a clock for its own bookkeeping, which nobody reads here.
  const store = new EvidenceStore(':memory:', repository, new ManualClock(0));
  try {
    for (const record of evidence) if (store.put(genuine(record)) !== 'new') return refuse('RUN_EVIDENCE_INVALID', 'an evidence record is given twice');
    for (const read of reads) store.setCoverage(read.resource, read.coverage, read.observedAt);
  } catch (error) { store.close(); throw error; }
  return { statement, store };
}
const bundleIssues = compileSchema(closed({
  schemaVersion: { const: RUN_BUNDLE_SCHEMA }, repository: { type: 'string', pattern: '^[\\w.-]{1,100}/[\\w.-]{1,100}$' }, statement: { type: 'object' }, evidence: list({ type: 'object', required: ['type'] }, 1_000_000),
  reads: list(closed({ resource: TEXT, coverage: closed({ complete: { type: 'boolean' }, gaps: list({ type: 'object' }, 10_000) }), observedAt: TIME }), 10_000),
}));

/** Events for which GitHub checks out the commit that the run names. For the others, each shard has to show what it tested. */
const TESTS_ITS_HEAD = new Set(['push', 'schedule', 'workflow_dispatch', 'merge_group']);

/** `graph` is the graph that an order will be made from. The record binds it, so another one is refused later. */
export function importRun(store: EvidenceStore, value: unknown, graph: { commit: CommitSha; digest: Sha256Digest }): CompleteRun {
  const issue = statementIssues(value)[0];
  if (issue) return refuse(/^\/results\/\d+\/ms$/.test(issue.path) ? 'RUN_DURATION_INVALID' : 'RUN_STATEMENT_INVALID', `${issue.path || '/'} ${issue.message}`);
  const stated = value as RunStatement;
  const { runId, headSha } = stated;
  if (new Set(stated.changes.map((item) => item.path)).size !== stated.changes.length) return refuse('RUN_STATEMENT_INVALID', 'a changed path is given twice');
  if (stated.changes.some((item) => (item.change === 'renamed') !== (item.previousPath !== undefined))) return refuse('RUN_STATEMENT_INVALID', 'a renamed path needs its earlier name, and no other has one');

  // A run or attempt that was not read could hold the failure, so a gap in what was read refuses the run.
  if (store.coverage(`runs:${headSha}`)?.coverage.complete !== true) return refuse('RUN_EVIDENCE_INCOMPLETE', 'not every run and attempt of this commit was read');
  const records = store.onCommit<RunRecord>('run', headSha).filter((item) => item.runId === runId).map(genuine).sort((a, b) => a.attempt - b.attempt);
  if (!records.length) return refuse('RUN_ATTRIBUTION', 'GitHub reported no such run on this commit');
  const first = records[0]!;
  // Another run of the workflow is a retry under another number. What it found, or will find, is not in this record.
  if (store.onCommit<RunRecord>('run', headSha).some((item) => item.runId !== runId && item.workflowId === first.workflowId)) return refuse('RUN_COMMIT_REPEATED', 'the workflow ran more than once on this commit');
  if (records.some((item, index) => item.attempt !== index + 1)) return refuse('RUN_ATTEMPT_MISSING', 'an attempt of the run was not read');
  for (const item of records) if (item.status !== 'completed' || (item.conclusion !== 'success' && item.conclusion !== 'failure')) return refuse('RUN_NOT_COMPLETE', `attempt ${item.attempt} is ${item.status}, ${item.conclusion ?? 'without a conclusion'}`);
  const jobRecords = store.onCommit<JobRecord>('job', headSha).filter((item) => item.runId === runId).map(genuine);
  if (jobRecords.some((item) => item.attempt > records.length)) return refuse('RUN_ATTEMPT_MISSING', 'a job is of an attempt that was not read');
  const jobs = new Map(jobRecords.map((item) => [item.jobId, item]));
  if (jobs.size !== jobRecords.length) return refuse('RUN_EVIDENCE_CONTRADICTORY', 'a job is in two attempts');
  const disagree = contradictions(store, headSha).find((item) => item.id === runId || item.id === first.workflowId || jobs.has(item.id));
  if (disagree) return refuse('RUN_EVIDENCE_CONTRADICTORY', `${disagree.kind}: ${disagree.detail}`);

  const attempts = records.map((item): RunAttempt => ({ attempt: item.attempt, conclusion: item.conclusion as RunAttempt['conclusion'], startedAt: item.startedAt ?? refuse('RUN_TIME', 'an attempt has no start'), completedAt: item.updatedAt, evidenceDigest: item.evidenceDigest as Sha256Digest, shards: [] }));
  const assertions = store.onCommit<AssertionRecord>('assertion', headSha).filter((item) => item.runId === runId).map(genuine);
  // The reader of #10 never replaces an assertion, so an earlier text of one is a result that somebody took away.
  if (store.revisions<AssertionRecord>('assertion').filter((item) => item.runId === runId).length !== assertions.length) return refuse('RUN_EVIDENCE_CONTRADICTORY', 'an assertion was replaced by another one');
  // What that reader guarantees is checked again, because a bundle comes from a file. With the id, a job has one result for each subject.
  for (const item of assertions) {
    const job = jobs.get(item.jobId);
    if (!job || job.attempt !== item.attempt) return refuse('RUN_ATTRIBUTION', 'an assertion is of a job that GitHub did not report in its attempt');
    const truth = item.actual === null ? item.outcome === 'skipped' || item.outcome === 'unavailable' : item.outcome === (item.actual === item.expected ? 'pass' : 'fail');
    if (!truth || item.assertionId !== assertionId(job.name, item.oracle, item.subject)) return refuse('RUN_EVIDENCE_INVALID', 'an assertion contradicts its own values, or its id does not follow from its job, oracle and subject');
  }
  const checkedOut = new Set(assertions.filter((item) => item.oracle === 'version-match').map((item) => item.jobId));
  const elsewhere = new Set(assertions.filter((item) => item.oracle === 'version-match' && (item.outcome !== 'pass' || item.expected !== headSha)).map((item) => item.jobId));
  const shardOf = new Map<string, number>();
  const known = new Set<number>();
  for (const shard of [...stated.shards].sort((a, b) => a.attempt - b.attempt || (a.leg < b.leg ? -1 : a.leg > b.leg ? 1 : a.index - b.index))) {
    const attempt = attempts[shard.attempt - 1];
    const job = jobs.get(shard.jobId);
    if (!attempt || !job || job.attempt !== shard.attempt || job.name !== shard.job) return refuse('RUN_ATTRIBUTION', `${shard.leg} ${shard.index}: GitHub reported no such job in attempt ${shard.attempt}`);
    if (job.status !== 'completed' || (job.conclusion !== 'success' && job.conclusion !== 'failure') || job.startedAt === null || job.completedAt === null) return refuse('RUN_SHARD_NOT_COMPLETE', `${shard.leg} ${shard.index}: attempt ${shard.attempt} is ${job.status}, ${job.conclusion ?? 'without a conclusion'}`);
    if (!TESTS_ITS_HEAD.has(first.event) && !checkedOut.has(job.jobId)) return refuse('RUN_SOURCE_UNKNOWN', `${shard.leg} ${shard.index}: a run for ${first.event} can test a merge, and nothing shows that it tested this commit`);
    if (elsewhere.has(job.jobId)) return refuse('RUN_SOURCE_UNKNOWN', `${shard.leg} ${shard.index}: its own evidence does not show that it tested this commit`);
    shardOf.set(`${shard.attempt}\0${shard.leg}\0${shard.index}`, job.jobId);
    known.add(job.jobId);
    attempt.shards.push({ leg: shard.leg, index: shard.index, jobId: job.jobId, conclusion: job.conclusion, startedAt: job.startedAt, completedAt: job.completedAt, evidenceDigest: job.evidenceDigest as Sha256Digest });
    if (job.completedAt > attempt.completedAt) attempt.completedAt = job.completedAt;
  }
  for (const job of jobs.values()) if (!known.has(job.jobId) && !stated.otherJobs.includes(job.name)) return refuse('RUN_SHARD_UNKNOWN', `a job of attempt ${job.attempt} is neither a shard nor stated to run no test`);

  const proof = new Map<string, AssertionRecord>();
  for (const item of assertions) if (item.oracle === 'exit-code' && known.has(item.jobId)) proof.set(`${item.jobId}\0${item.subject}`, item);
  const tests = new Map<string, RunTest>();
  const seen = new Map<string, StatedResult>();
  for (const result of stated.results) {
    const key = `${result.attempt}\0${result.leg}\0${result.path}`;
    const other = seen.get(key);
    if (other) return refuse(other.shard === result.shard && other.outcome !== result.outcome ? 'RUN_RETRY_CONFLICT' : 'RUN_TEST_DUPLICATE', `${result.path}: attempt ${result.attempt} has two results in ${result.leg}`);
    seen.set(key, result);
    if (result.outcome === 'skipped' || result.outcome === 'cancelled') return refuse('RUN_TEST_NOT_RUN', `${result.path} was ${result.outcome}, so the run is not complete`);
    const jobId = shardOf.get(`${result.attempt}\0${result.leg}\0${result.shard}`);
    if (jobId === undefined) return refuse('RUN_SHARD_MISSING', `${result.path}: its shard is not stated for attempt ${result.attempt}`);
    const evidence = proof.get(`${jobId}\0${result.path}`);
    if (!evidence || evidence.expected !== '0' || (evidence.outcome !== 'pass' && evidence.outcome !== 'fail')) return refuse('RUN_TEST_UNPROVEN', `${result.path}: no evidence shows how it ended in attempt ${result.attempt}`);
    if ((evidence.outcome === 'pass') !== (result.outcome === 'passed')) return refuse('RUN_OUTCOME_CONTRADICTORY', `${result.path}: the evidence of attempt ${result.attempt} says otherwise`);
    proof.delete(`${jobId}\0${result.path}`);
    const name = `${result.leg}\0${result.path}`;
    const test = tests.get(name) ?? { leg: result.leg, path: result.path, shard: result.shard, results: [] };
    if (test.shard !== result.shard) return refuse('RUN_TEST_DUPLICATE', `${result.path} moved to another shard of ${result.leg}`);
    test.results.push({ attempt: result.attempt, outcome: result.outcome, ms: result.ms, evidenceDigest: evidence.evidenceDigest as Sha256Digest });
    tests.set(name, test);
  }
  if (proof.size) return refuse('RUN_TEST_MISSING', `${proof.size} results that GitHub holds are not stated`);
  const listed = stated.inventory.flatMap((leg) => leg.tests.map((path) => ({ leg: leg.leg, path })));
  if (new Set(listed.map((item) => `${item.leg}\0${item.path}`)).size !== listed.length) return refuse('RUN_TEST_DUPLICATE', 'the inventory lists a test twice in one leg');
  const missing = listed.find((item) => !tests.has(`${item.leg}\0${item.path}`));
  if (missing) return refuse('RUN_TEST_MISSING', `${missing.path} was listed for ${missing.leg} and did not run`);
  if (listed.length !== tests.size) return refuse('RUN_TEST_UNKNOWN', `${tests.size - listed.length} tests ran that were not listed`);

  const body: Omit<CompleteRun, 'digest'> = {
    schemaVersion: COMPLETE_RUN_SCHEMA, repository: store.repository, origin: stated.origin, headSha, baseSha: stated.baseSha, changes: { count: stated.changes.length, digest: changesDigest(stated.changes) },
    graph: { commit: graph.commit, digest: graph.digest }, workflow: { id: first.workflowId, path: first.workflowPath, event: first.event }, runId, createdAt: first.createdAt,
    matrix: [...stated.matrix].sort((a, b) => (a.leg < b.leg ? -1 : 1)), attempts, tests: [...tests.values()].map((test) => ({ ...test, results: test.results.sort((a, b) => a.attempt - b.attempt) })).sort(byTest),
    required: [...stated.required].sort(), inventoryDigest: inventoryDigest(listed),
  };
  return verifyRun({ ...body, digest: digestOf(body) });
}
