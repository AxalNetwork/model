import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf } from '#shared';
import { assertionId, type AssertionRecord, type CheckRecord, type EvidenceRecord, type JobRecord, type RunRecord } from '../../github/read/index.ts';
import { importRun, openBundle, type RunBundle } from '../replay-import.ts';
import { runDurations, runLabel, verifyRun, type CompleteRun } from '../replay-run.ts';
import { replayRuns, type RunReplay } from '../replay-runs.ts';
import { Workbench } from './helpers.ts';
import { APP, REGRESSIONS } from './impact-app.ts';
import { EXAMPLE, makeBundle, plantedRuns, readPlanted, recordOf, sealed, TreeSource, twoShards, type Made } from './run-bundles.ts';

const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const GRAPH = { commit: HEAD, digest: digestOf('graph') };
const made = (extra: Partial<Made> = {}): Made => ({ runId: 5, baseSha: BASE, headSha: HEAD, changes: [{ path: 'src/a.ts', change: 'modified' }], start: 0, legs: { linux: [['t/a.test.ts', 't/b.test.ts'], ['t/c.test.ts']], mac: [['t/a.test.ts']] }, attempts: [{}], ...extra });
const code = (work: () => unknown): string => { try { work(); return 'accepted'; } catch (error) { return (error as { code?: string }).code ?? String(error); } };
const importing = (bundle: unknown, graph = GRAPH): string => code(() => recordOf(bundle, graph));
/** Changes the bundle that `make` gives, and says how the import ends. */
const spoiled = (edit: (bundle: RunBundle) => void, extra: Partial<Made> = {}): string => { const bundle = makeBundle(made(extra)); edit(bundle); return importing(bundle); };
/** Changes a record of the evidence and seals it again, as if GitHub had said so. */
const say = <T extends EvidenceRecord>(bundle: RunBundle, type: T['type'], which: (record: T) => boolean, change: Partial<T>): void => { bundle.evidence = bundle.evidence.map((record) => (record.type === type && which(record as T) ? sealed<T>({ ...withoutSeal(record as T), ...change }) : record)); };
/** An assertion as another job would have reported it, or about another subject. */
const moved = (record: AssertionRecord, shard: { jobId: number; job: string; attempt: number }, change: Partial<AssertionRecord> = {}): AssertionRecord => { const body = { ...withoutSeal(record), jobId: shard.jobId, attempt: shard.attempt, ...change }; return sealed<AssertionRecord>({ ...body, assertionId: change.assertionId ?? assertionId(shard.job, body.oracle, body.subject) }); };
/** What a shard says it checked out. `actual` is what it found. */
const checkout = (bundle: RunBundle, shard: RunBundle['statement']['shards'][number], outcome: AssertionRecord['outcome'], expected: string, actual: string | null, subject = 'checkout'): AssertionRecord => moved(bundle.evidence.find((record): record is AssertionRecord => record.type === 'assertion')!, shard, { oracle: 'version-match', outcome, expected, actual, subject });
const withoutSeal = <T extends EvidenceRecord>({ evidenceDigest: _d, observedAt: _o, schemaVersion: _s, ...body }: T) => body;
const resealed = (run: CompleteRun, edit: (run: CompleteRun) => void): CompleteRun => { const copy = structuredClone(run); edit(copy); const { digest: _d, ...body } = copy; return { ...body, digest: digestOf(body) }; };

test('a complete run becomes a record with every shard, test and time, and the same input gives the same bytes', () => {
  const run = recordOf(makeBundle(made({ attempts: [{ 't/c.test.ts': 'failed' }], ms: { 't/a.test.ts': 10, 't/b.test.ts': 20, 't/c.test.ts': 30 }, required: ['t/b.test.ts'] })), GRAPH);
  assert.equal(run.schemaVersion, 'axal.complete-run/1');
  assert.deepEqual([run.baseSha, run.headSha, run.graph, run.runId, run.changes.count, run.required], [BASE, HEAD, GRAPH, 5, 1, ['t/b.test.ts']]);
  assert.deepEqual(run.attempts[0]!.shards.map((shard) => [shard.leg, shard.index, shard.conclusion]), [['linux', 1, 'success'], ['linux', 2, 'failure'], ['mac', 1, 'success']]);
  assert.deepEqual(run.tests.map((item) => [item.leg, item.path, item.results[0]!.outcome]), [['linux', 't/a.test.ts', 'passed'], ['linux', 't/b.test.ts', 'passed'], ['linux', 't/c.test.ts', 'failed'], ['mac', 't/a.test.ts', 'passed']]);
  assert.deepEqual(runLabel(run), { kind: 'complete-run', failing: ['t/c.test.ts'], flaky: [] });
  // The test of two legs costs both. The three shards ran side by side, each with half a second of its own.
  assert.deepEqual(runDurations(run), { durations: { 't/a.test.ts': 20, 't/b.test.ts': 20, 't/c.test.ts': 30 }, retriesMs: 0, elapsedMs: 530 });
  const shuffled = makeBundle(made({ attempts: [{ 't/c.test.ts': 'failed' }], ms: { 't/a.test.ts': 10, 't/b.test.ts': 20, 't/c.test.ts': 30 }, required: ['t/b.test.ts'] }));
  for (const list of [shuffled.evidence, shuffled.statement.results, shuffled.statement.shards, shuffled.statement.matrix, shuffled.statement.inventory]) list.reverse();
  assert.deepEqual(recordOf(shuffled, GRAPH), run);
});

test('the example of the documentation is accepted', () => assert.equal(recordOf(JSON.parse(readFileSync(EXAMPLE, 'utf8')), { ...GRAPH, commit: (JSON.parse(readFileSync(EXAMPLE, 'utf8')) as RunBundle).statement.headSha }).tests.length, 11));

test('a run that is not whole is refused, and never becomes a clean one', () => {
  const run = () => true;
  const cases: Record<string, [string, (bundle: RunBundle) => void, Partial<Made>?][]> = {
    unfinished: [
      ['RUN_NOT_COMPLETE', (b) => say<RunRecord>(b, 'run', run, { status: 'in_progress', conclusion: null })],
      ['RUN_NOT_COMPLETE', (b) => say<RunRecord>(b, 'run', run, { conclusion: 'cancelled' })],
      ['RUN_NOT_COMPLETE', (b) => say<RunRecord>(b, 'run', run, { conclusion: 'skipped' })],
      ['RUN_SHARD_NOT_COMPLETE', (b) => say<JobRecord>(b, 'job', (job) => job.name.includes('mac'), { conclusion: 'skipped' })],
      ['RUN_EVIDENCE_CONTRADICTORY', (b) => say<JobRecord>(b, 'job', (job) => job.name.includes('mac'), { conclusion: 'cancelled' })],
      ['RUN_TEST_NOT_RUN', () => {}, { attempts: [{ 't/b.test.ts': 'skipped' }] }],
      ['RUN_TEST_NOT_RUN', () => {}, { attempts: [{ 't/b.test.ts': 'cancelled' }] }],
    ],
    shards: [
      ['RUN_SHARD_UNKNOWN', (b) => { b.statement.shards = b.statement.shards.filter((shard) => shard.leg !== 'mac'); }],
      ['RUN_SHARD_MISSING', (b) => { const gone = b.statement.shards.pop()!; b.evidence = b.evidence.filter((record) => !('jobId' in record && record.jobId === gone.jobId)); }],
      ['RUN_SHARD_MISSING', (b) => { b.statement.matrix[1]!.shards = 2; }],
      ['RUN_SHARD_UNKNOWN', (b) => { b.statement.matrix[0]!.shards = 1; }],
      ['RUN_SHARD_DUPLICATE', (b) => { b.statement.shards.push(b.statement.shards[0]!); }],
      ['RUN_ATTRIBUTION', (b) => { b.statement.shards[0]!.job = 'suite (other-1-of-2)'; }],
      ['RUN_MATRIX_DUPLICATE', (b) => { b.statement.matrix[1]!.values = b.statement.matrix[0]!.values; }],
    ],
    tests: [
      ['RUN_TEST_MISSING', (b) => { b.statement.results.pop(); }],
      ['RUN_TEST_MISSING', (b) => { b.statement.inventory[0]!.tests.push('t/z.test.ts'); }],
      ['RUN_TEST_UNKNOWN', (b) => { b.statement.inventory[0]!.tests.pop(); }],
      ['RUN_TEST_DUPLICATE', (b) => { b.statement.inventory[0]!.tests.push('t/a.test.ts'); }],
      ['RUN_TEST_DUPLICATE', (b) => { b.statement.results.push({ ...b.statement.results[0]!, shard: 2 }); }],
      ['RUN_TEST_DUPLICATE', (b) => { b.statement.results.push(b.statement.results[0]!); }],
      ['RUN_RETRY_CONFLICT', (b) => { b.statement.results.push({ ...b.statement.results[0]!, outcome: 'failed' }); }],
      ['RUN_TEST_UNPROVEN', (b) => { b.evidence = b.evidence.filter((record) => record.type !== 'assertion' || record.subject !== 't/c.test.ts'); }],
      ['RUN_OUTCOME_CONTRADICTORY', (b) => { b.statement.results[0]!.outcome = 'failed'; }],
      ['RUN_OUTCOME_CONTRADICTORY', (b) => { say<RunRecord>(b, 'run', run, { conclusion: 'failure' }); say<JobRecord>(b, 'job', (job) => job.name.includes('mac'), { conclusion: 'failure' }); }],
      // The statement blames another test of the same shard than GitHub does.
      ['RUN_OUTCOME_CONTRADICTORY', (b) => { [b.statement.results[0]!.outcome, b.statement.results[1]!.outcome] = ['passed', 'failed']; }, { attempts: [{ 'linux:t/a.test.ts': 'failed' }] }],
      ['RUN_TEST_MISSING', (b) => { b.statement.results.splice(1, 1); b.statement.inventory[0]!.tests.splice(1, 1); }],
      ['RUN_TEST_MISSING', () => {}, { legs: { linux: [['t/a.test.ts'], []] } }],
      ['RUN_TEST_DUPLICATE', (b) => {
        const [one, two] = b.statement.results.filter((item) => item.attempt === 2);
        [one!.shard, two!.shard] = [2, 1];
        b.evidence = b.evidence.map((record) => (record.type === 'assertion' && record.attempt === 2 ? moved(record, b.statement.shards.find((item) => item.attempt === 2 && item.jobId !== record.jobId)!) : record));
      }, { legs: { linux: [['t/a.test.ts'], ['t/b.test.ts']] }, attempts: [{ 't/a.test.ts': 'failed', 't/b.test.ts': 'failed' }, { 't/a.test.ts': 'failed', 't/b.test.ts': 'failed' }] }],
      ['RUN_REQUIRED_MISSING', (b) => { b.statement.required = ['t/z.test.ts']; }],
      ['RUN_DURATION_INVALID', (b) => { b.statement.results[0]!.ms = -2; }], ['RUN_DURATION_INVALID', (b) => { b.statement.results[0]!.ms = NaN; }], ['RUN_DURATION_INVALID', (b) => { b.statement.results[0]!.ms = 1.5; }],
      ['RUN_TOTAL_UNSAFE', (b) => { b.statement.results[0]!.ms = Number.MAX_SAFE_INTEGER; }],
    ],
    evidence: [
      ['RUN_EVIDENCE_INCOMPLETE', (b) => { b.reads = []; }],
      ['RUN_EVIDENCE_INCOMPLETE', (b) => { b.reads[0]!.coverage.complete = false; }],
      ['RUN_EVIDENCE_INVALID', (b) => { (b.evidence.find((record) => record.type === 'assertion') as AssertionRecord).outcome = 'fail'; }],
      ['RUN_EVIDENCE_INVALID', (b) => { b.evidence.push(b.evidence[0]!); }],
      ['RUN_ATTRIBUTION', (b) => { b.statement.runId = 6; }],
      ['RUN_EVIDENCE_INCOMPLETE', (b) => { b.statement.headSha = 'd'.repeat(40); }],
      ['RUN_SOURCE_UNKNOWN', () => {}, { event: 'pull_request' }],
      ['RUN_NOT_REDACTED', () => {}, { legs: { linux: [['t/someone@example.com.test.ts']] } }],
      ['RUN_COMMITS', (b) => { b.statement.baseSha = HEAD; }],
      ['RUN_STATEMENT_INVALID', (b) => { Object.assign(b.statement, { clean: true }); }],
      ['RUN_STATEMENT_INVALID', (b) => { b.statement.changes[0]!.change = 'renamed'; }],
      ['RUN_STATEMENT_INVALID', (b) => { b.statement.changes.push(b.statement.changes[0]!); }],
      ['RUN_EVIDENCE_INVALID', (b) => { b.evidence.push({ type: 'run' } as RunRecord); }],
      ['RUN_BUNDLE_INVALID', (b) => { Object.assign(b, { schemaVersion: 'axal.run-bundle/0' }); }],
    ],
  };
  for (const [group, items] of Object.entries(cases)) for (const [index, [want, edit, extra]] of items.entries()) assert.equal(spoiled(edit, extra), want, `${group} ${index}`);
  assert.equal(importing(makeBundle(made()), { ...GRAPH, commit: 'd'.repeat(40) }), 'RUN_GRAPH_COMMIT');
  assert.equal(importing(null), 'RUN_BUNDLE_INVALID');
});

test('evidence is checked again when it comes from a store that somebody else filled', () => {
  const { statement, store } = openBundle(makeBundle(made()));
  try {
    const run = store.one<RunRecord>('run', '5/1')!;
    store.put({ ...run, event: 'schedule', evidenceDigest: digestOf('other') });
    assert.equal(code(() => importRun(store, statement, GRAPH)), 'RUN_EVIDENCE_INVALID');
  } finally { store.close(); }
});

test('an attempt ends with its last shard, whatever the run record says', () => {
  const bundle = makeBundle(made());
  say<RunRecord>(bundle, 'run', () => true, { updatedAt: '2026-01-01T00:00:01.000Z' });
  const attempt = recordOf(bundle, GRAPH).attempts[0]!;
  assert.equal(attempt.completedAt, attempt.shards.map((shard) => shard.completedAt).sort().at(-1));
});

test('a record that was changed and sealed again is still refused', () => {
  const run = recordOf(makeBundle(made({ attempts: [{ 'linux:t/a.test.ts': 'failed' }, {}] })), GRAPH);
  const cases: [string, (run: CompleteRun) => void][] = [
    ['accepted', () => {}],
    ['RUN_INVALID', (r) => { for (const leg of r.matrix) leg.shards = 600; }],
    ['RUN_TIME', (r) => { r.attempts[0]!.shards[0]!.startedAt = r.createdAt; }],
    ['RUN_TIME', (r) => { r.attempts[0]!.shards[0]!.completedAt = r.createdAt; }],
    ['RUN_TEST_DUPLICATE', (r) => { r.tests.push(r.tests[0]!); }],
    ['RUN_TEST_MISSING', (r) => { r.tests[1]!.results.pop(); }],
    ['RUN_TEST_MISSING', (r) => { r.tests.splice(1, 1); }],
    ['RUN_ATTEMPT_MISSING', (r) => { r.tests[0]!.results.push({ ...r.tests[0]!.results[0]!, attempt: 3 }); }],
    ['RUN_OUTCOME_CONTRADICTORY', (r) => { r.attempts[0]!.conclusion = 'success'; }],
  ];
  for (const [index, [want, edit]] of cases.entries()) assert.equal(code(() => verifyRun(resealed(run, edit))), want, `case ${index}`);
});

test('a run for a pull request counts when each shard shows the commit it checked out', () => {
  const bundle = makeBundle(made({ event: 'pull_request' }));
  const { shards } = bundle.statement;
  const proof = (shard: (typeof shards)[number], sha: string) => checkout(bundle, shard, 'pass', sha, sha);
  assert.equal(importing({ ...bundle, evidence: [...bundle.evidence, ...shards.map((shard) => proof(shard, HEAD))] }), 'accepted');
  assert.equal(importing({ ...bundle, evidence: [...bundle.evidence, ...shards.slice(1).map((shard) => proof(shard, HEAD))] }), 'RUN_SOURCE_UNKNOWN');
  assert.equal(importing({ ...bundle, evidence: [...bundle.evidence, ...shards.map((shard) => proof(shard, BASE))] }), 'RUN_SOURCE_UNKNOWN');
});

test('evidence that the reader of #10 would not have made, or that disagrees with itself, never becomes a clean run', () => {
  const subject = (record: AssertionRecord): boolean => record.subject === 't/a.test.ts' && record.attempt === 1;
  const more = (b: RunBundle, change: Partial<AssertionRecord>): void => { b.evidence.push(moved(b.evidence.find((record): record is AssertionRecord => record.type === 'assertion' && record.subject === 't/a.test.ts')!, b.statement.shards[0]!, change)); };
  const cases: Record<string, [string, (bundle: RunBundle) => void, Partial<Made>?]> = {
    'a second result with an id that sorts first': ['RUN_EVIDENCE_INVALID', (b) => more(b, { outcome: 'fail', actual: '1', assertionId: 'as_0' })],
    'a second result with an id that sorts last': ['RUN_EVIDENCE_INVALID', (b) => more(b, { outcome: 'fail', actual: '1', assertionId: 'as_z' })],
    'a second result with the right id': ['RUN_EVIDENCE_INVALID', (b) => more(b, { outcome: 'fail', actual: '1' })],
    'an id of another oracle': ['RUN_EVIDENCE_INVALID', (b) => more(b, { oracle: 'test-count', assertionId: 'as_0' })],
    'passed with exit code 1': ['RUN_EVIDENCE_INVALID', (b) => say<AssertionRecord>(b, 'assertion', subject, { actual: '1' })],
    'a failed exit-code assertion with a nonnumeric exit': ['RUN_EVIDENCE_INVALID', (b) => say<AssertionRecord>(b, 'assertion', subject, { actual: 'failed' }), { attempts: [{ 't/a.test.ts': 'failed' }] }],
    'passed without an exit code': ['RUN_EVIDENCE_INVALID', (b) => say<AssertionRecord>(b, 'assertion', subject, { actual: null })],
    'skipped with an exit code': ['RUN_EVIDENCE_INVALID', (b) => say<AssertionRecord>(b, 'assertion', subject, { outcome: 'skipped' })],
    'an unknown oracle': ['RUN_EVIDENCE_INVALID', (b) => more(b, { oracle: 'guess' as AssertionRecord['oracle'] })],
    'an attempt that is not the one of the job': ['RUN_ATTRIBUTION', (b) => say<AssertionRecord>(b, 'assertion', subject, { attempt: 7 })],
    'a job that GitHub did not report': ['RUN_ATTRIBUTION', (b) => more(b, { jobId: 77 })],
    'a push that checked out another commit': ['RUN_SOURCE_UNKNOWN', (b) => { b.evidence.push(checkout(b, b.statement.shards[1]!, 'fail', HEAD, BASE)); }],
    'a push that wanted another commit': ['RUN_SOURCE_UNKNOWN', (b) => { b.evidence.push(checkout(b, b.statement.shards[1]!, 'pass', BASE, BASE)); }],
    'a push that could not tell': ['RUN_SOURCE_UNKNOWN', (b) => { b.evidence.push(checkout(b, b.statement.shards[1]!, 'unavailable', HEAD, null)); }],
    'one shard with both answers': ['RUN_SOURCE_UNKNOWN', (b) => { for (const shard of b.statement.shards) b.evidence.push(checkout(b, shard, 'pass', HEAD, HEAD), checkout(b, shard, 'fail', HEAD, BASE, 'again')); }, { event: 'pull_request' }],
    'a push that shows its commit': ['accepted', (b) => { b.evidence.push(checkout(b, b.statement.shards[1]!, 'pass', HEAD, HEAD)); }],
    // The program was meant to fail, so its end says nothing about a test that has to pass.
    'another exit code was wanted': ['RUN_TEST_UNPROVEN', (b) => say<AssertionRecord>(b, 'assertion', subject, { expected: '1', actual: '1' })],
    'one job in two attempts': ['RUN_EVIDENCE_CONTRADICTORY', (b) => { b.evidence.push(sealed<JobRecord>({ ...withoutSeal(b.evidence.find((record): record is JobRecord => record.type === 'job')!), attempt: 2 })); }, { attempts: [{ 't/c.test.ts': 'failed' }, {}] }],
    'a job of an attempt that was not read': ['RUN_ATTEMPT_MISSING', (b) => { b.evidence.push(sealed<JobRecord>({ ...withoutSeal(b.evidence.find((record): record is JobRecord => record.type === 'job')!), attempt: 2, jobId: 88, name: 'lint' })); b.statement.otherJobs = ['lint']; }],
    'the job of another attempt': ['RUN_ATTRIBUTION', (b) => { const [one, two] = b.statement.shards.filter((shard) => shard.leg === 'mac'); [one!.jobId, two!.jobId] = [two!.jobId, one!.jobId]; }, { attempts: [{ 'mac:t/a.test.ts': 'failed' }, { 'mac:t/a.test.ts': 'failed' }] }],
  };
  assert.deepEqual(Object.fromEntries(Object.entries(cases).map(([name, [, edit, extra]]) => [name, spoiled(edit, extra)])), Object.fromEntries(Object.entries(cases).map(([name, [want]]) => [name, want])));
});

test('what a job without tests reports is no result of a test', () => {
  const lint = (oracle: AssertionRecord['oracle'], outcome: 'pass' | 'fail', expected: string, actual: string): string => spoiled((b) => {
    const job = b.evidence.find((record): record is JobRecord => record.type === 'job')!;
    b.evidence.push(sealed<JobRecord>({ ...withoutSeal(job), jobId: 88, name: 'lint' }), moved(b.evidence.find((record): record is AssertionRecord => record.type === 'assertion')!, { jobId: 88, job: 'lint', attempt: 1 }, { oracle, outcome, expected, actual, subject: 'lint' }));
    b.statement.otherJobs = ['lint'];
  });
  assert.equal(lint('exit-code', 'pass', '0', '0'), 'accepted');
  assert.equal(lint('version-match', 'fail', HEAD, BASE), 'accepted', 'a job that runs no test may look at another commit');
});

test('a result that was replaced in the store, or a check that differs from its job, refuses the run', () => {
  const [one, two] = [openBundle(makeBundle(made())), openBundle(makeBundle(made()))];
  try {
    const assertion = one.store.current<AssertionRecord>('assertion')[0]!;
    const shard = (one.statement as RunBundle['statement']).shards.find((item) => item.jobId === assertion.jobId)!;
    const failed = moved(assertion, shard, { outcome: 'fail', actual: '1' });
    one.store.put(failed); one.store.put(moved(assertion, shard, { artifactDigest: digestOf('later') }));
    assert.equal(code(() => importRun(one.store, one.statement, GRAPH)), 'RUN_EVIDENCE_CONTRADICTORY');
    const job = two.store.current<JobRecord>('job')[0]!;
    two.store.put(sealed<CheckRecord>({ type: 'check', repository: job.repository, sourceUrl: job.sourceUrl, checkId: job.jobId, appId: 1, headSha: HEAD, name: job.name, status: 'completed', conclusion: 'failure', startedAt: job.startedAt, completedAt: job.completedAt } as Parameters<typeof sealed<CheckRecord>>[0]));
    assert.equal(code(() => importRun(two.store, two.statement, GRAPH)), 'RUN_EVIDENCE_CONTRADICTORY');
  } finally { one.store.close(); two.store.close(); }
});

test('another run of the same workflow on the commit refuses the run, whatever it found', () => {
  const beside = (own: Made['attempts'], other: Partial<Made>, edit: (bundle: RunBundle) => void = () => {}): string => { const bundle = makeBundle(made({ attempts: own })); const sibling = makeBundle(made({ runId: 6, start: 9_000_000, ...other })); edit(sibling); bundle.evidence.push(...sibling.evidence); return importing(bundle); };
  assert.equal(beside([{ 'linux:t/a.test.ts': 'failed' }], { attempts: [{ 't/b.test.ts': 'failed' }] }), 'RUN_COMMIT_REPEATED');
  assert.equal(beside([{ 'linux:t/a.test.ts': 'failed' }], { event: 'workflow_dispatch' }), 'RUN_COMMIT_REPEATED');
  assert.equal(beside([{}], {}, (b) => say<RunRecord>(b, 'run', () => true, { status: 'in_progress', conclusion: null })), 'RUN_COMMIT_REPEATED');
  assert.equal(beside([{}], {}, (b) => say<RunRecord>(b, 'run', () => true, { workflowId: 8 })), 'accepted', 'another workflow is another suite');
});

test('a retry that passes makes a flaky test, and a retry that fails again a failed one', () => {
  const twice = (second: Made['attempts'][number]) => recordOf(makeBundle(made({ attempts: [{ 'linux:t/a.test.ts': 'failed', 'linux:t/b.test.ts': 'failed' }, second], ms: { 't/a.test.ts': 10, 't/b.test.ts': 20, 't/c.test.ts': 30 } })), GRAPH);
  const mixed = twice({ 'linux:t/b.test.ts': 'failed' });
  assert.deepEqual(runLabel(mixed), { kind: 'complete-run', failing: ['t/b.test.ts'], flaky: ['t/a.test.ts'] });
  assert.equal(runDurations(mixed).retriesMs, 30, 'the second try is not part of the serial time');
  assert.equal(runDurations(mixed).durations['t/a.test.ts'], 20);
  assert.deepEqual(runLabel(twice({})), { kind: 'complete-run', failing: [], flaky: ['t/a.test.ts', 't/b.test.ts'] }, 'GitHub calls this run a success, and it is not clean');
  // Without its first attempt, the same run would look clean.
  const bundle = makeBundle(made({ attempts: [{ 't/c.test.ts': 'failed' }, {}] }));
  assert.equal(importing({ ...bundle, evidence: bundle.evidence.filter((record) => !('attempt' in record) || record.attempt === 2) }), 'RUN_ATTEMPT_MISSING');
  const run = recordOf(bundle, GRAPH);
  const cut = (edit: (run: CompleteRun) => void): string => code(() => verifyRun(resealed(run, edit)));
  assert.equal(cut(() => {}), 'accepted');
  assert.equal(cut((r) => { r.attempts.shift(); }), 'RUN_ATTEMPT_MISSING');
  assert.equal(cut((r) => { r.attempts[1]!.attempt = 3; }), 'RUN_ATTEMPT_MISSING');
  assert.equal(cut((r) => { r.tests.find((item) => item.results.length === 2)!.results.shift(); }), 'RUN_TEST_MISSING');
  assert.equal(cut((r) => { r.tests.find((item) => item.results.length === 2)!.results[1]!.attempt = 1; }), 'RUN_RETRY_CONFLICT');
  assert.equal(cut((r) => { r.attempts[1]!.startedAt = r.createdAt; }), 'RUN_TIME');
  assert.equal(code(() => verifyRun({ ...run, runId: 9 })), 'RUN_DIGEST');
  assert.equal(code(() => verifyRun({ ...run, clean: true })), 'RUN_INVALID');
});

test('a test that failed in one leg and passed in another failed', () => {
  assert.deepEqual(runLabel(recordOf(makeBundle(made({ attempts: [{ 'mac:t/a.test.ts': 'failed' }] })), GRAPH)).failing, ['t/a.test.ts']);
  const both = recordOf(makeBundle(made({ attempts: [{ 't/a.test.ts': 'failed' }, { 'mac:t/a.test.ts': 'failed' }] })), GRAPH);
  assert.deepEqual(runLabel(both), { kind: 'complete-run', failing: ['t/a.test.ts'], flaky: [] }, 'it is flaky in one leg, and it counts once');
});

test('an unknown time in one leg leaves the test without a time', () => {
  assert.deepEqual(runDurations(recordOf(makeBundle(made({ ms: { 't/b.test.ts': 5 } })), GRAPH)).durations, { 't/b.test.ts': 5 });
  const bundle = makeBundle(made());
  bundle.statement.results.find((item) => item.leg === 'linux' && item.path === 't/a.test.ts')!.ms = null;
  assert.deepEqual(runDurations(recordOf(bundle, GRAPH)).durations, { 't/b.test.ts': 100, 't/c.test.ts': 100 });
});

// --- replay ------------------------------------------------------------------
const bench = new Workbench();
after(() => bench.remove());
let source: TreeSource;
let planted: Awaited<ReturnType<typeof plantedRuns>>;
let report: RunReplay;
before(async () => { source = new TreeSource(bench); planted = await plantedRuns(source, readPlanted()); report = await replayRuns(planted.map((item) => item.record), source); });
const scored = (replay: RunReplay) => { assert.equal(replay.synthetic.status, 'SCORED'); return replay.synthetic as Extract<RunReplay['synthetic'], { status: 'SCORED' }>; };

test('the fixture holds the outcomes of the planted changes', () => assert.deepEqual(readPlanted().runs.map((run) => [run.id, run.failing]), REGRESSIONS.map((item) => [item.id, item.failing])));

test('planted complete runs: the published figures', () => {
  const { comparison, runs } = scored(report);
  assert.deepEqual(report.refused, []);
  const of = (arm: string) => { const score = comparison.arms[arm]!; return [score.recallAt5, score.recallAt10, score.medianFirst, score.missed]; };
  assert.deepEqual([of('byPath'), of('recommended'), of('ranked'), of('rankedWithHistory')], [[0.45, 1, 5, 20], [0.9, 1, 1, 2], [0.95, 1, 1, 1], [0.95, 1, 1, 1]]);
  for (const arm of Object.values(comparison.arms)) {
    assert.deepEqual(arm.workload, comparison.arms['byPath']!.workload, 'no arm runs less');
    assert.deepEqual([arm.workload.labelled.cases, arm.workload.failing.cases, arm.workload.labelled.coverage], [13, 12, 1]);
    assert.ok(arm.workload.labelled.msSerial! > arm.workload.failing.msSerial!);
    assert.notEqual(arm.observedElapsed.ms, arm.workload.labelled.msSerial);
  }
  assert.equal(comparison.mandatory.tests, 2 * 13);
  assert.ok(runs.every((run) => run.scope === 'full-suite' && run.required === 2), 'a computed import is never resolved, so the whole suite stays');
  assert.deepEqual(report.recorded, { status: 'NOT_RUN', reason: 'NO_APPROVED_COMPLETE_HISTORY' });
});

test('the report does not depend on the order of the files', async () => assert.equal(JSON.stringify(await replayRuns(planted.map((item) => item.record).reverse(), source)), JSON.stringify(report)));

/** A run of the change with that id, with other failures or another time. */
const again = (id: string, extra: Partial<Made>): CompleteRun => {
  const { record, bundle } = planted.find((item) => item.id === id)!;
  return recordOf(makeBundle({ runId: record.runId, baseSha: record.baseSha, headSha: record.headSha, changes: bundle.statement.changes, start: 0, legs: { unit: twoShards(bundle.statement.inventory[0]!.tests) }, attempts: [{}], required: bundle.statement.required, ...extra }), record.graph);
};
/** Place of the first failing test of a run in one arm. */
const placeOf = (replay: RunReplay, arm: string, runId: number): number => scored(replay).comparison.arms[arm]!.perCase.find((item) => item.id === String(runId))!.firstFailing;
const UNRELATED = 'test/unrelated.test.ts';
const HOUR = 3_600_000;

test('only a run that had ended before this one can change its order', async () => {
  // Nothing but an earlier failure can link the unrelated test to `src/money.ts`.
  const target = again('format', { start: 10 * HOUR, attempts: [{ [UNRELATED]: 'failed' }] });
  const with_ = async (...others: CompleteRun[]) => { const replay = await replayRuns([target, ...others], source); const { orders } = scored(replay).runs.find((run) => run.runId === target.runId)!; return [placeOf(replay, 'ranked', target.runId), placeOf(replay, 'rankedWithHistory', target.runId), orders] as const; };
  const alone = await with_();
  assert.equal(alone[0], alone[1]);
  const failsAt = (start: number, attempts: Made['attempts'] = [{ [UNRELATED]: 'failed' }], extra: Partial<Made> = {}) => again('rounding', { start, attempts, ...extra });
  const [plain, informed] = await with_(failsAt(HOUR));
  assert.equal(plain, alone[0]);
  assert.ok(informed! < alone[1]!, `${informed} is before ${alone[1]}: an earlier failure is used`);
  assert.deepEqual(await with_(failsAt(11 * HOUR)), alone, 'a later run is not');
  assert.deepEqual(await with_(failsAt(10 * HOUR - 1_200)), alone, 'nor one that was still running');
  const took = Date.parse(failsAt(HOUR).attempts[0]!.completedAt) - Date.parse(failsAt(HOUR).createdAt);
  const touching = failsAt(10 * HOUR - took);
  assert.equal(touching.attempts[0]!.completedAt, target.createdAt);
  assert.deepEqual(await with_(touching), alone, 'nor one that ended in the same millisecond');
  assert.deepEqual(await with_(resealed(failsAt(HOUR), (run) => { run.repository = 'other/repo'; })), alone, 'nor one of another repository');
  assert.deepEqual(await with_(failsAt(HOUR, [{ [UNRELATED]: 'failed' }, {}])), alone, 'nor one whose retry passed');
  // The first attempt was over long before. The second one failed again, but ended after this run was made.
  const slow = failsAt(10 * HOUR - 3_000, [{ [UNRELATED]: 'failed' }, { [UNRELATED]: 'failed' }], { ms: { [UNRELATED]: 1 } });
  assert.ok(slow.attempts[0]!.completedAt < target.createdAt && slow.attempts[1]!.completedAt >= target.createdAt);
  assert.deepEqual(await with_(slow), alone, 'nor a retry that ended later');
});

test('what a run found, and how long it took, does not change its own order', async () => {
  const ordersOf = async (extra: Partial<Made>) => scored(await replayRuns([again('format', { start: 10 * HOUR, ...extra }), again('rounding', { start: HOUR, attempts: [{ [UNRELATED]: 'failed' }] })], source)).runs.find((run) => run.history.runs === 1)!.orders;
  const clean = await ordersOf({});
  assert.notEqual(clean.ranked, clean.rankedWithHistory);
  for (const extra of [{ attempts: [{ [UNRELATED]: 'failed' }] }, { attempts: [{ 'test/money.test.ts': 'failed' }] }, { attempts: [{ 'test/schema.test.ts': 'failed' }, {}] }, { ms: { [UNRELATED]: 9_000 } }] as Partial<Made>[]) assert.deepEqual(await ordersOf(extra), clean, JSON.stringify(extra));
});

test('a run is scored only with the graph and the change it names', async () => {
  const run = planted[0]!.record;
  const codes = async (records: unknown[], options = {}) => { const replay = await replayRuns(records, source, options); return replay.refused.map((item) => [item.code, item.scope]); };
  assert.deepEqual(await codes([resealed(run, (r) => { r.graph.digest = digestOf('other'); })]), [['RUN_GRAPH_MISMATCH', 'full-suite']]);
  assert.deepEqual(await codes([resealed(run, (r) => { r.changes.digest = digestOf('other'); })]), [['RUN_CHANGES_MISMATCH', 'full-suite']]);
  assert.deepEqual(await codes([resealed(run, (r) => { r.repository = 'other/repo'; })]), [['RUN_GRAPH_MISMATCH', 'full-suite']]);
  assert.deepEqual(await codes([run, run]), [['RUN_DUPLICATE', 'full-suite'], ['RUN_DUPLICATE', 'full-suite']]);
  assert.deepEqual(await codes([run, resealed(run, (r) => { r.runId = 99; })]), [['RUN_COMMIT_REPEATED', 'full-suite'], ['RUN_COMMIT_REPEATED', 'full-suite']]);
  assert.deepEqual(await codes([null, { ...run, runId: 3 }]), [['RUN_INVALID', 'full-suite'], ['RUN_DIGEST', 'full-suite']]);
  const none = { graph: () => null, changes: (base: string, head: string) => source.changes(base, head) };
  const missing = await replayRuns([run], none);
  assert.deepEqual([missing.synthetic, missing.refused[0]!.code], [{ status: 'NOT_RUN', reason: 'EVERY_RUN_REFUSED' }, 'RUN_GRAPH_MISSING']);
});

test('an earlier graph of another commit is refused, and a required test that nothing reaches counts as missed', async () => {
  const run = planted[0]!.record;
  const wrong = await replayRuns([run], { graph: (commit) => source.graph(commit === run.baseSha ? planted[1]!.record.headSha : commit), changes: (base, head) => source.changes(base, head) });
  assert.deepEqual(wrong.refused.map((item) => item.code), ['RUN_GRAPH_MISMATCH']);
  const replay = await replayRuns([again('format', { attempts: [{ [UNRELATED]: 'failed' }] })], source);
  assert.ok(planted[0]!.record.required.includes(UNRELATED));
  assert.deepEqual(scored(replay).comparison.arms['ranked']!.perCase[0]!.missed, [UNRELATED]);
});

test('a run of another workflow on the same commit is no history', async () => {
  const target = again('format', { start: 10 * HOUR });
  const other = resealed(again('format', { runId: 50, start: HOUR, attempts: [{ [UNRELATED]: 'failed' }] }), (run) => { run.workflow.id = 8; });
  const { runs } = scored(await replayRuns([target, other], source));
  assert.deepEqual(runs.map((run) => run.history.runs), [0, 0]);
});

test('only admitted runs of the same suite can influence later ranking', async () => {
  const target = again('format', { start: 10 * HOUR, attempts: [{ [UNRELATED]: 'failed' }] });
  const earlier = again('rounding', { start: HOUR, attempts: [{ [UNRELATED]: 'failed' }] });
  const refused = resealed(earlier, (run) => { run.graph.digest = digestOf('another graph'); });
  const anotherSuite = resealed(earlier, (run) => { run.workflow.id += 1; });
  const byRun = async (runs: CompleteRun[]) => scored(await replayRuns(runs, source)).runs.find((run) => run.runId === target.runId)!;
  const alone = await byRun([target]);
  assert.notDeepEqual((await byRun([target, earlier])).orders, alone.orders, 'admitted history changes the order');
  for (const contender of [refused, anotherSuite]) {
    const observed = await byRun([target, contender]);
    assert.deepEqual(observed.history, alone.history);
    assert.deepEqual(observed.orders, alone.orders);
  }
});

test('a recorded run needs an approval from outside, and synthetic runs are kept apart', async () => {
  const recorded = resealed(planted[1]!.record, (run) => { run.origin = 'recorded'; });
  const refused = await replayRuns([recorded, planted[0]!.record], source);
  assert.deepEqual([refused.recorded, refused.refused.map((item) => item.code)], [{ status: 'NOT_RUN', reason: 'NO_APPROVED_COMPLETE_HISTORY' }, ['RUN_NOT_APPROVED']]);
  const approved = await replayRuns([recorded, planted[0]!.record], source, { approved: [recorded.digest] });
  assert.ok(approved.recorded.status === 'SCORED' && approved.synthetic.status === 'SCORED');
  assert.deepEqual([approved.recorded.comparison.arms['ranked']!.cases, approved.synthetic.comparison.arms['ranked']!.cases], [1, 1]);
  assert.equal(approved.recorded.runs[0]!.history.runs, 0, 'the synthetic run was earlier, and it is no history of a real one');
  // Another run of the commit found a failure. Not approving it does not make the approved one certain.
  const [clean, red] = [again('format', { start: HOUR, origin: 'recorded' }), again('format', { runId: 60, start: 3 * HOUR, origin: 'recorded', attempts: [{ [UNRELATED]: 'failed' }] })];
  for (const approval of [[clean.digest, red.digest], [clean.digest]]) {
    const replay = await replayRuns([clean, red], source, { approved: approval });
    assert.deepEqual([replay.recorded, replay.refused.map((item) => item.code)], [{ status: 'NOT_RUN', reason: 'EVERY_RUN_REFUSED' }, ['RUN_COMMIT_REPEATED', approval.length > 1 ? 'RUN_COMMIT_REPEATED' : 'RUN_NOT_APPROVED']]);
  }
  const twin = resealed(clean, (run) => { run.required = []; });
  assert.deepEqual((await replayRuns([clean, twin], source, { approved: [clean.digest] })).refused.map((item) => item.code).sort(), ['RUN_DUPLICATE', 'RUN_NOT_APPROVED'], 'nor a second record of the same run');
  assert.deepEqual((await replayRuns([], source)).synthetic, { status: 'NOT_RUN', reason: 'NO_COMPLETE_RUN' });
});

test('a renamed test keeps its place, with the graph of either side', async () => {
  const [from, to] = ['test/money.test.ts', 'test/amounts.test.ts'];
  const { [from]: text, ...rest } = APP;
  const tree = { ...rest, [to]: text!, 'src/money.ts': APP['src/money.ts']!.replace('toFixed(2)', 'toFixed(1)') };
  const base = await source.add(APP);
  const head = await source.add(tree);
  const changes = [{ path: 'src/money.ts', change: 'modified' as const }, { path: to, change: 'renamed' as const, previousPath: from }];
  source.between(base.commit, head.commit, changes);
  const tests = Object.keys(tree).filter((path) => path.endsWith('.test.ts')).sort();
  for (const graph of [base, head]) {
    const run = recordOf(makeBundle({ runId: 40, baseSha: base.commit, headSha: head.commit, changes, start: 20 * HOUR, legs: { unit: twoShards(tests) }, attempts: [{ [to]: 'failed' }], required: [to] }), graph);
    const earlier = again('rounding', { start: HOUR, attempts: [{ [from]: 'failed' }] });
    const { comparison, runs } = scored(await replayRuns([run, earlier], source));
    const own = runs.find((item) => item.runId === 40)!;
    assert.deepEqual([own.notInGraph, own.notInRun, own.history], [0, 0, { runs: 1, pairs: 1, lost: 0 }]);
    const score = comparison.arms['rankedWithHistory']!.perCase.find((item) => item.id === '40')!;
    assert.deepEqual([score.firstFailing, score.missed, score.suite], [1, [], tests.length]);
  }
});

test('the command line: import, refuse, replay, and NOT_RUN without an approved history', () => {
  const root = mkdtempSync(join(tmpdir(), 'axal-runs-'));
  try {
    const git = (...args: string[]): string => { const out = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z', GIT_CONFIG_GLOBAL: '/dev/null' } }); assert.equal(out.status, 0, out.stderr); return out.stdout.trim(); };
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    const cli = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../cli.ts', import.meta.url)), ...args], { cwd: root, encoding: 'utf8', env });
    const write = (path: string, text: string): string => { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), text); return join(root, path); };
    // Paths that the policy of the mirror admits.
    git('init', '-q');
    write('frontend/src/money.js', 'export function toCents(n) { return Math.round(n * 100); }\n');
    write('frontend/test/money.test.mjs', "import { toCents } from '../src/money.js';\nif (toCents(1) !== 100) throw new Error('cents');\n");
    write('frontend/test/other.test.mjs', 'export const nothing = 1;\n');
    git('add', 'frontend'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    write('frontend/src/money.js', 'export function toCents(n) { return Math.round(n * 10); }\n');
    git('commit', '-qam', 'head');
    const head = git('rev-parse', 'HEAD');
    const [gitDir, out] = [join(root, '.git'), join(root, 'out')];
    mkdirSync(out);
    const bundle = makeBundle({ repository: 'AxalNetwork/StudioOS', runId: 3, baseSha: base, headSha: head, changes: [{ path: 'frontend/src/money.js', change: 'modified' }], start: 0, legs: { web: [['frontend/test/other.test.mjs'], ['frontend/test/money.test.mjs']] }, attempts: [{ 'frontend/test/money.test.mjs': 'failed' }], ms: { 'frontend/test/money.test.mjs': 10, 'frontend/test/other.test.mjs': 90 } });
    const input = write('bundle.json', JSON.stringify(bundle));
    const early = cli('import-run', input, '--out', out);
    assert.match(early.stderr, /RUN_GRAPH_MISSING/);
    for (const commit of [base, head]) { const built = cli('build', '--git-dir', gitDir, '--out', out, '--commit', commit, '--offline'); assert.equal(built.status, 0, built.stderr); }
    const imported = cli('import-run', input, '--out', out);
    assert.equal(imported.status, 0, imported.stderr);
    const record = JSON.parse(imported.stdout) as CompleteRun;
    assert.equal(record.graph.commit, head);
    const bad = cli('import-run', write('bad.json', JSON.stringify({ ...bundle, reads: [] })), '--out', out);
    assert.deepEqual([bad.status === 0, bad.stdout], [false, '']);
    assert.match(bad.stderr, /RUN_EVIDENCE_INCOMPLETE/);
    const file = write('run.json', imported.stdout);
    const [one, two] = [1, 2].map(() => cli('replay-runs', file, '--git-dir', gitDir, '--out', out));
    assert.equal(one!.status, 0, one!.stderr);
    assert.equal(one!.stdout, two!.stdout, 'the same files give the same bytes');
    const replay = JSON.parse(one!.stdout) as RunReplay;
    assert.deepEqual(replay.refused, []);
    assert.deepEqual([placeOf(replay, 'ranked', 3), scored(replay).comparison.arms['ranked']!.workload.labelled.msSerial, replay.recorded.status], [1, 100, 'NOT_RUN']);
    const mixed = cli('replay-runs', write('broken.json', '{bad'), file, join(root, 'absent.json'), '--git-dir', gitDir, '--out', out);
    assert.equal(mixed.status, 0, mixed.stderr);
    const rest = JSON.parse(mixed.stdout) as RunReplay;
    assert.deepEqual(rest.refused, [1, 2].map(() => ({ runId: null, code: 'RUN_FILE_INVALID', scope: 'full-suite' })));
    assert.deepEqual(rest.synthetic, replay.synthetic, 'the good file keeps its score');
    const real = write('real.json', cli('import-run', write('recorded.json', JSON.stringify({ ...bundle, statement: { ...bundle.statement, origin: 'recorded' } })), '--out', out, '--commit', base).stdout);
    const { digest, graph } = JSON.parse(readFileSync(real, 'utf8')) as CompleteRun;
    assert.equal(graph.commit, base);
    const recorded = (...approval: string[]) => (JSON.parse(cli('replay-runs', real, '--git-dir', gitDir, '--out', out, ...approval).stdout) as RunReplay).recorded.status;
    assert.deepEqual([recorded(), recorded('--approved', digest)], ['NOT_RUN', 'SCORED']);
    const none = cli('replay-runs');
    assert.deepEqual([none.status, (JSON.parse(none.stdout) as RunReplay).recorded], [0, { status: 'NOT_RUN', reason: 'NO_APPROVED_COMPLETE_HISTORY' }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
