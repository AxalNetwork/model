/**
 * The record of one complete run of a test suite, as a label for a replay (#222).
 *
 * It holds ids, digests, outcomes and times. It holds no title, log line, person or address. A record that is not
 * complete is refused with a code. There is no field that says "partly": such a run says nothing about the tests it left out.
 */
import { AxalError, compileSchema, digestOf, isUtc, scanValue, type Sha256Digest } from '#shared';
import type { CommitSha } from '../mirror/index.ts';
import { redact } from '../github/read/index.ts';
import type { Change } from './recommend.ts';
import type { ReplayLabel } from './replay.ts';

export const COMPLETE_RUN_SCHEMA = 'axal.complete-run/1' as const;
export const RUN_LIMITS = Object.freeze({ legs: 200, shards: 1_000, attempts: 50, tests: 100_000 });

export type RunOutcome = 'passed' | 'failed';
export interface RunShard { leg: string; /** From 1. */ index: number; jobId: number; conclusion: 'success' | 'failure'; startedAt: string; completedAt: string; /** Digest of the job record that was read from GitHub. */ evidenceDigest: Sha256Digest }
export interface RunAttempt { attempt: number; conclusion: 'success' | 'failure'; startedAt: string; /** When the last thing of this attempt was over. */ completedAt: string; evidenceDigest: Sha256Digest; shards: RunShard[] }
/** One result of one test in one attempt. `ms` is null when nobody measured it. */
export interface RunResult { attempt: number; outcome: RunOutcome; ms: number | null; evidenceDigest: Sha256Digest }
export interface RunTest { leg: string; path: string; shard: number; results: RunResult[] }
export interface CompleteRun {
  schemaVersion: typeof COMPLETE_RUN_SCHEMA;
  repository: string;
  /** `synthetic` was made for a test. `recorded` happened. A recorded run is only scored after a person approved its digest. */
  origin: 'synthetic' | 'recorded';
  headSha: CommitSha; baseSha: CommitSha;
  changes: { count: number; digest: Sha256Digest };
  /** The graph that an order may be made from. It is of the base or of the head, so it cannot hold anything later. */
  graph: { commit: CommitSha; digest: Sha256Digest };
  workflow: { id: number; path: string; event: string };
  runId: number;
  /** When GitHub made the run. An order for it may use nothing that ended at this time or later. */
  createdAt: string;
  /** Every combination that runs the suite, and in how many parts. */
  matrix: { leg: string; values: Record<string, string>; shards: number }[];
  /** All attempts from the first one. A later one never hides an earlier one. */
  attempts: RunAttempt[];
  tests: RunTest[];
  /** Tests that the repository requires, whatever changed. */
  required: string[];
  /** Digest of the tests by leg that were listed before the run. It equals what ran. */
  inventoryDigest: Sha256Digest;
  digest: Sha256Digest;
}

const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };
const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items: object, maxItems: number, minItems = 1): object => ({ type: 'array', minItems, maxItems, items });
const SHA = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const DIGEST = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const TEXT = { type: 'string', minLength: 1, maxLength: 300, pattern: '^\\S(?:.*\\S)?$' };
const TIME = { type: 'string', maxLength: 30 };
const ID = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const ENDED = { enum: ['success', 'failure'] };
const structure = compileSchema(closed({
  schemaVersion: { const: COMPLETE_RUN_SCHEMA }, repository: { type: 'string', pattern: '^[\\w.-]{1,100}/[\\w.-]{1,100}$' }, origin: { enum: ['synthetic', 'recorded'] }, headSha: SHA, baseSha: SHA,
  changes: closed({ count: { type: 'integer', minimum: 1, maximum: 100_000 }, digest: DIGEST }), graph: closed({ commit: SHA, digest: DIGEST }), workflow: closed({ id: ID, path: TEXT, event: TEXT }), runId: ID, createdAt: TIME,
  matrix: list(closed({ leg: TEXT, values: { type: 'object', maxProperties: 20, additionalProperties: TEXT }, shards: { type: 'integer', minimum: 1, maximum: RUN_LIMITS.shards } }), RUN_LIMITS.legs),
  attempts: list(closed({ attempt: ID, conclusion: ENDED, startedAt: TIME, completedAt: TIME, evidenceDigest: DIGEST, shards: list(closed({ leg: TEXT, index: ID, jobId: ID, conclusion: ENDED, startedAt: TIME, completedAt: TIME, evidenceDigest: DIGEST }), RUN_LIMITS.shards) }), RUN_LIMITS.attempts),
  tests: list(closed({ leg: TEXT, path: TEXT, shard: ID, results: list(closed({ attempt: ID, outcome: { enum: ['passed', 'failed'] }, ms: { type: ['integer', 'null'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, evidenceDigest: DIGEST }), RUN_LIMITS.attempts) }), RUN_LIMITS.tests),
  required: list(TEXT, RUN_LIMITS.tests, 0), inventoryDigest: DIGEST, digest: DIGEST,
}));

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const byTest = (a: { leg: string; path: string }, b: { leg: string; path: string }): number => compare(a.leg, b.leg) || compare(a.path, b.path);
/** The digest does not depend on the order in which the paths were listed. */
export const changesDigest = (changes: readonly Change[]): Sha256Digest => digestOf(changes.map((item) => [item.path, item.change, item.previousPath ?? null]).sort((a, b) => compare(a.join('\0'), b.join('\0'))));
export const inventoryDigest = (tests: readonly { leg: string; path: string }[]): Sha256Digest => digestOf(tests.map((item) => [item.leg, item.path]).sort((a, b) => compare(a.join('\0'), b.join('\0'))));

const slot = (leg: string, index: number): string => `${leg}\0${index}`;
const rising = (times: string[]): boolean => times.every(isUtc) && times.every((time, i) => i === 0 || times[i - 1]! <= time);

/** Checks a record on its own. What only GitHub's records can show is checked in `importRun`, before the record is made. */
export function verifyRun(value: unknown): CompleteRun {
  const issue = structure(value)[0];
  if (issue) return refuse('RUN_INVALID', `${issue.path || '/'} ${issue.message}`);
  const run = value as CompleteRun;
  const { digest, ...body } = run;
  if (digestOf(body) !== digest) return refuse('RUN_DIGEST', 'the digest does not follow from the content');
  // A name that has to be changed could become the name of another test, so it is refused and not replaced.
  if (scanValue(body).length || [run.workflow.path, run.workflow.event, ...run.matrix.flatMap((leg) => [leg.leg, ...Object.entries(leg.values).flat()]), ...run.tests.map((test) => test.path)].some((text) => redact(text) !== text)) return refuse('RUN_NOT_REDACTED', 'the record holds something that looks private');
  if (run.baseSha === run.headSha) return refuse('RUN_COMMITS', 'the base is the tested commit');
  if (run.graph.commit !== run.baseSha && run.graph.commit !== run.headSha) return refuse('RUN_GRAPH_COMMIT', 'the graph is of neither the base nor the tested commit');

  const legs = new Map(run.matrix.map((leg) => [leg.leg, leg.shards]));
  if (legs.size !== run.matrix.length || new Set(run.matrix.map((leg) => digestOf(leg.values))).size !== run.matrix.length) return refuse('RUN_MATRIX_DUPLICATE', 'two legs have the same name or values');
  if (run.matrix.reduce((sum, leg) => sum + leg.shards, 0) > RUN_LIMITS.shards) return refuse('RUN_INVALID', 'too many shards');
  const jobs = new Set<number>();
  /** Conclusion of every shard, by attempt. */
  const ran = new Map<number, Map<string, RunShard['conclusion']>>();
  for (const [position, attempt] of run.attempts.entries()) {
    if (attempt.attempt !== position + 1) return refuse('RUN_ATTEMPT_MISSING', `attempt ${position + 1} is not there, so what it found is not known`);
    const shards = new Map<string, RunShard['conclusion']>();
    for (const shard of attempt.shards) {
      if (shard.index > (legs.get(shard.leg) ?? 0)) return refuse('RUN_SHARD_UNKNOWN', `${shard.leg} has no shard ${shard.index}`);
      if (shards.has(slot(shard.leg, shard.index)) || jobs.has(shard.jobId)) return refuse('RUN_SHARD_DUPLICATE', `${shard.leg} ${shard.index}: this shard or its job is given twice`);
      if (!rising([attempt.startedAt, shard.startedAt, shard.completedAt, attempt.completedAt])) return refuse('RUN_TIME', `${shard.leg} ${shard.index}: the times are not in order`);
      jobs.add(shard.jobId);
      shards.set(slot(shard.leg, shard.index), shard.conclusion);
    }
    if (!rising([run.createdAt, attempt.startedAt, attempt.completedAt]) || (position && run.attempts[position - 1]!.completedAt > attempt.startedAt)) return refuse('RUN_TIME', `attempt ${attempt.attempt}: the times are not in order`);
    ran.set(attempt.attempt, shards);
  }
  for (const leg of run.matrix) for (let index = 1; index <= leg.shards; index += 1) if (!ran.get(1)!.has(slot(leg.leg, index))) return refuse('RUN_SHARD_MISSING', `${leg.leg}: shard ${index} of ${leg.shards} did not run`);

  const names = new Set<string>();
  const failed = new Set<string>();
  const used = new Set<string>();
  let ms = 0;
  for (const test of run.tests) {
    const name = `${test.leg}\0${test.path}`;
    if (names.has(name)) return refuse('RUN_TEST_DUPLICATE', `${test.path} is in two shards of ${test.leg}`);
    names.add(name);
    const attempts = new Set(test.results.map((result) => result.attempt));
    if (attempts.size !== test.results.length) return refuse('RUN_RETRY_CONFLICT', `${test.path}: one attempt has two results`);
    for (const attempt of run.attempts) if (ran.get(attempt.attempt)!.has(slot(test.leg, test.shard)) !== attempts.has(attempt.attempt)) return refuse('RUN_TEST_MISSING', `${test.path}: attempt ${attempt.attempt} of its shard and its results do not match`);
    if ([...attempts].some((attempt) => !ran.has(attempt))) return refuse('RUN_ATTEMPT_MISSING', `${test.path}: a result is of an attempt that is not there`);
    for (const result of test.results) {
      used.add(`${result.attempt}\0${slot(test.leg, test.shard)}`);
      if (result.outcome === 'failed') failed.add(`${result.attempt}\0${slot(test.leg, test.shard)}`);
      ms += result.ms ?? 0;
      if (!Number.isSafeInteger(ms)) return refuse('RUN_TOTAL_UNSAFE', 'the times add up to more than can be counted');
    }
  }
  const latest = new Map<string, RunShard['conclusion']>();
  for (const attempt of run.attempts) {
    for (const shard of attempt.shards) {
      const key = `${attempt.attempt}\0${slot(shard.leg, shard.index)}`;
      if (!used.has(key)) return refuse('RUN_TEST_MISSING', `${shard.leg} ${shard.index}: attempt ${attempt.attempt} reports no test`);
      // A job that failed while its tests passed stopped for another reason, perhaps before its last test.
      if (failed.has(key) !== (shard.conclusion === 'failure')) return refuse('RUN_OUTCOME_CONTRADICTORY', `${shard.leg} ${shard.index}: attempt ${attempt.attempt} ended ${shard.conclusion}, and its tests say otherwise`);
      latest.set(slot(shard.leg, shard.index), shard.conclusion);
    }
    if (attempt.conclusion === 'success' && [...latest.values()].includes('failure')) return refuse('RUN_OUTCOME_CONTRADICTORY', `attempt ${attempt.attempt} passed with a failed shard`);
  }
  const paths = new Set(run.tests.map((test) => test.path));
  if (new Set(run.required).size !== run.required.length || run.required.some((path) => !paths.has(path))) return refuse('RUN_REQUIRED_MISSING', 'a required test is given twice or did not run');
  if (inventoryDigest(run.tests) !== run.inventoryDigest) return refuse('RUN_TEST_MISSING', 'the tests that ran are not the tests that were listed');
  return run;
}

/**
 * What the run says about each test file. In one leg, a test that failed every time failed, and one that failed and
 * passed on the same code is flaky. A file fails when it fails in one leg, whatever it did in the others.
 */
export function runLabel(run: CompleteRun): ReplayLabel & { flaky: string[] } {
  const failing = new Set<string>();
  const flaky = new Set<string>();
  for (const test of run.tests) {
    const outcomes = new Set(test.results.map((result) => result.outcome));
    if (outcomes.size > 1) flaky.add(test.path); else if (outcomes.has('failed')) failing.add(test.path);
  }
  return { kind: 'complete-run', failing: [...failing].sort(compare), flaky: [...flaky].filter((path) => !failing.has(path)).sort(compare) };
}

/** Serial time of the first try of each file, over all legs. A file with an unknown time in one leg has no time. Retries are apart. */
export function runDurations(run: CompleteRun): { durations: Record<string, number>; retriesMs: number | null; /** From the first shard that began to the last one that ended, in the first attempt. */ elapsedMs: number } {
  const first = new Map<string, number | null>();
  let retriesMs: number | null = 0;
  for (const test of run.tests) for (const result of test.results) {
    if (result.attempt === 1) { const before = first.get(test.path); first.set(test.path, before === null || result.ms === null ? null : (before ?? 0) + result.ms); }
    else retriesMs = retriesMs === null || result.ms === null ? null : retriesMs + result.ms;
  }
  const shards = run.attempts[0]!.shards;
  return {
    durations: Object.fromEntries([...first].filter((entry): entry is [string, number] => entry[1] !== null).sort((a, b) => compare(a[0], b[0]))), retriesMs,
    elapsedMs: Math.max(...shards.map((shard) => Date.parse(shard.completedAt))) - Math.min(...shards.map((shard) => Date.parse(shard.startedAt))),
  };
}
