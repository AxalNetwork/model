import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AxalError } from '#shared';
import { checkStatus, evaluationView, EvidenceStore, ingestEvent, ReadOnlyGitHub, relatedWork, syncChecks, syncIssues, syncPull, syncPulls, syncRules, syncRuns, type CheckRecord, type IssueRecord, type JobRecord, type PullRecord, type RunRecord } from '../index.ts';
import { closingReferences } from '../normalize.ts';
import { redact } from '../redact.ts';
import { at, bytes, FakeGitHub, rawCheck, rawIssue, rawJob, rawPull, rawRun, REPO, reply, rule, sha } from './fake.ts';

const code = (expected: string) => (error: unknown): boolean => (error as AxalError).code === expected;

test('the transport refuses every mutation and every path off the list', async () => {
  const fake = new FakeGitHub();
  const { github } = fake.setup();
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'get']) await assert.rejects(github.request(method, 'issues'), code('GITHUB_MUTATION_REFUSED'));
  for (const path of ['actions/runs/1/rerun', 'actions/runs/1/logs', 'issues/1/comments', 'issues/../../other', 'actions/jobs/1/logs', 'contents/a', 'actions/artifacts/1/zip', '']) await assert.rejects(github.request('GET', path), code('GITHUB_PATH_REFUSED'));
  assert.equal(fake.requests.length, 0);
  assert.throws(() => new ReadOnlyGitHub({ repository: 'a/..', send: fake.send }), code('GITHUB_REPOSITORY_INVALID'));
});

test('redirects are not followed, and temporary errors are retried a bounded number of times', async () => {
  const fake = new FakeGitHub();
  const waits: number[] = [];
  const github = new ReadOnlyGitHub({ repository: REPO, send: fake.send, wait: async (ms) => { waits.push(ms); } });
  fake.before = () => ({ status: 301, headers: { location: 'https://example.com' }, body: bytes() });
  await assert.rejects(github.request('GET', 'issues'), code('GITHUB_TRANSPORT_ERROR'));
  assert.equal(fake.requests.length, 1);
  fake.before = () => reply({}, 502);
  await assert.rejects(github.request('GET', 'issues'), code('GITHUB_SERVER_ERROR'));
  assert.deepEqual([fake.requests.length, waits], [4, [500, 1000]]);
});

test('a network error does not repeat the request headers', async () => {
  const github = new ReadOnlyGitHub({ repository: REPO, credential: () => 'planted-value', maxAttempts: 1, send: async (request) => { throw new Error(JSON.stringify(request)); } });
  await assert.rejects(github.request('GET', 'issues'), (error: Error) => !JSON.stringify([error.message, error.cause, error.stack]).includes('planted-value'));
});

test('all pages are read, a second sync adds nothing, and no private field is stored', async () => {
  const fake = new FakeGitHub();
  fake.issues = Array.from({ length: 250 }, (_, i) => rawIssue(i + 1, i < 120 ? 5 : i, i === 3 ? { title: 'Mail me at a.person@example.com or ask @someone' } : {}));
  fake.issues.push(rawIssue(900, 300, { pull_request: {} }));
  const context = fake.setup();
  const first = await syncIssues(context);
  assert.deepEqual([first.coverage.complete, first.records.new], [true, 250]);
  const count = context.store.count();
  const second = await syncIssues(context);
  assert.deepEqual([second.records.new, second.records.changed, context.store.count()], [0, 0, count]);
  const text = JSON.stringify(context.store.current<IssueRecord>('issue'));
  for (const secret of ['private text', 'someone', 'example.com']) assert.ok(!text.includes(secret), secret);
});

test('an issue edited while pages are being read is not skipped', async () => {
  const fake = new FakeGitHub();
  fake.issues = Array.from({ length: 150 }, (_, i) => rawIssue(i + 1, i + 1));
  let edited = false;
  fake.before = (_, count) => { if (count === 2 && !edited) { edited = true; fake.issues[9] = rawIssue(10, 400); } return null; };
  const context = fake.setup();
  await syncIssues(context);
  assert.equal(context.store.current('issue').length, 150);
});

test('an interrupted sync keeps what it committed and continues from there', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'axal-read-'));
  try {
    const fake = new FakeGitHub();
    fake.issues = Array.from({ length: 250 }, (_, i) => rawIssue(i + 1, i + 1));
    fake.pulls = Array.from({ length: 250 }, (_, i) => rawPull(i + 1, i + 1));
    fake.before = (url) => (url.searchParams.get('since')?.startsWith('1970') === false || url.searchParams.get('page') === '2' ? reply({}, 500) : null);
    const path = join(directory, 'evidence.db');
    const before = fake.setup(path);
    for (const report of [await syncIssues(before), await syncPulls(before)]) assert.deepEqual([report.coverage.complete, report.coverage.gaps[0]!.code, report.records.new], [false, 'server-error', 100]);
    before.store.close();
    fake.before = () => null;
    const context = fake.setup(path);
    for (const report of [await syncIssues(context), await syncPulls(context)]) assert.equal(report.coverage.complete, true);
    assert.deepEqual([context.store.current('issue').length, context.store.current('pull').length], [250, 250]);
    const requests = fake.requests.length;
    fake.pulls.push(rawPull(251, 500));
    assert.equal((await syncPulls(context)).records.new, 1);
    assert.equal(fake.requests.length, requests + 1);
    context.store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a page that cannot be stored whole leaves the cursor where it was', async () => {
  const fake = new FakeGitHub();
  fake.issues = [rawIssue(1, 1), rawIssue(2, 2, { state: 'unheard-of' })];
  const context = fake.setup();
  const report = await syncIssues(context);
  assert.deepEqual([report.coverage.gaps[0]!.code, context.store.count(), context.store.cursor('issues')], ['malformed', 0, null]);
});

test('an unusable cursor starts again and says so', async () => {
  const fake = new FakeGitHub();
  fake.issues = [rawIssue(1, 1)];
  const context = fake.setup();
  context.store.setCursor('issues', { since: '2999-01-01T00:00:00.000Z', page: 1 }, at(0));
  const report = await syncIssues(context);
  assert.deepEqual([report.coverage.gaps[0]!.code, report.records.new], ['cursor-lost', 1]);
});

test('losing access is a gap; earlier records stay, but no longer give a verdict', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('unit')]);
  fake.checks.set(sha(5), [rawCheck(1, 'unit', sha(5), 'success')]);
  const context = fake.setup();
  await syncRules(context, 'main'); await syncChecks(context, sha(5));
  const ask = () => checkStatus(context.store, { headSha: sha(5), branch: 'main', clock: fake.clock });
  assert.equal(ask().verdict, 'all-satisfied');
  fake.before = () => reply({}, 403);
  assert.equal((await syncChecks(context, sha(5))).coverage.gaps[0]!.code, 'access-lost');
  assert.deepEqual([ask().verdict, ask().required[0]!.state], ['inconclusive', 'unavailable']);
  fake.before = () => reply({}, 403, { 'x-ratelimit-remaining': '0' });
  assert.equal((await syncChecks(context, sha(5))).coverage.gaps[0]!.code, 'rate-limited');
});

test('a success on another commit never satisfies this head', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('unit', 'scan')]);
  fake.checks.set(sha(5), [rawCheck(1, 'unit', sha(5), 'success'), rawCheck(2, 'scan', sha(5), 'success')]);
  fake.checks.set(sha(6), [rawCheck(3, 'unit', sha(6), 'success')]);
  const context = fake.setup();
  await syncRules(context, 'main'); await syncChecks(context, sha(5)); await syncChecks(context, sha(6));
  const report = checkStatus(context.store, { headSha: sha(6), branch: 'main', clock: fake.clock });
  assert.deepEqual([report.verdict, report.required.map((item) => item.state)], ['not-satisfied', ['missing', 'satisfied']]);
  assert.deepEqual(report.ignoredOtherCommits.map((item) => [item.context, item.headSha]), [['scan', sha(5)], ['unit', sha(5)]]);
});

test('an answer that names another commit is refused', async () => {
  const fake = new FakeGitHub();
  fake.checks.set(sha(6), [rawCheck(1, 'unit', sha(5), 'success')]);
  const context = fake.setup();
  const report = await syncChecks(context, sha(6));
  assert.deepEqual([report.coverage.gaps[0]!.code, context.store.count()], ['attribution-mismatch', 0]);
});

test('check states: skipped, wrong app, queued, replaced by a re-run, and an old commit status', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('skipped', ['app', 99], 'queued', 'rerun', 'status')]);
  fake.checks.set(sha(5), [rawCheck(1, 'skipped', sha(5), 'skipped'), rawCheck(2, 'app', sha(5), 'success'), rawCheck(3, 'queued', sha(5), null), rawCheck(4, 'rerun', sha(5), 'failure'), rawCheck(5, 'rerun', sha(5), 'success')]);
  fake.statuses.set(sha(5), [{ id: 1, context: 'status', state: 'success', created_at: at(1) }]);
  const context = fake.setup();
  await syncRules(context, 'main'); await syncChecks(context, sha(5));
  const report = checkStatus(context.store, { headSha: sha(5), branch: 'main', clock: fake.clock });
  assert.deepEqual(Object.fromEntries(report.required.map((item) => [item.context, item.state])), { app: 'wrong-app', queued: 'pending', rerun: 'satisfied', skipped: 'skipped', status: 'satisfied' });
  fake.clock.advance(3_600_000);
  assert.deepEqual((({ verdict, freshness }) => [verdict, freshness.state])(checkStatus(context.store, { headSha: sha(5), branch: 'main', clock: fake.clock })), ['inconclusive', 'stale']);
});

test('fewer records than GitHub counted is a partial read', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('unit')]);
  fake.before = (url) => (url.pathname.endsWith('/check-runs') ? reply({ total_count: 2, check_runs: [rawCheck(1, 'unit', sha(5), 'success')] }) : null);
  const context = fake.setup();
  await syncRules(context, 'main');
  assert.equal((await syncChecks(context, sha(5))).coverage.gaps[0]!.code, 'partial-page');
  assert.equal(checkStatus(context.store, { headSha: sha(5), branch: 'main', clock: fake.clock }).verdict, 'inconclusive');
});

test('a merge queue change and a renamed branch need their own reads', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('unit')]);
  fake.checks.set(sha(5), [rawCheck(1, 'unit', sha(5), 'success')]);
  const context = fake.setup();
  await syncRules(context, 'main'); await syncChecks(context, sha(5));
  fake.rules.set('main', [rule('unit', 'queue-only'), { type: 'merge_queue', parameters: {} }]);
  assert.equal((await syncRules(context, 'main')).records.changed, 1);
  assert.equal(checkStatus(context.store, { headSha: sha(5), branch: 'main', clock: fake.clock }).verdict, 'not-satisfied');
  fake.rules.set('main', [rule('unit')]);
  await syncRules(context, 'main');
  assert.equal(checkStatus(context.store, { headSha: sha(5), branch: 'main', clock: fake.clock }).verdict, 'all-satisfied');
  fake.rules.delete('main');
  assert.equal((await syncRules(context, 'main')).coverage.gaps[0]!.code, 'not-found');
  assert.equal(checkStatus(context.store, { headSha: sha(5), branch: 'main', clock: fake.clock }).verdict, 'inconclusive');
  fake.pulls = [rawPull(4, 1)];
  await syncPulls(context);
  fake.pulls = [rawPull(4, 2, { head: { sha: sha(4), ref: 'renamed' } })];
  await syncPulls(context);
  assert.deepEqual(context.store.current<PullRecord>('pull').map((item) => [item.number, item.headRef]), [[4, 'renamed']]);
});

test('a head that moves during the read drops the file list', async () => {
  const fake = new FakeGitHub();
  fake.pulls = [rawPull(4, 1)];
  fake.files.set(4, [{ filename: ['src', 'pages', 'home', 'index.ts'].join('/'), status: 'modified', sha: sha(8), additions: 1, deletions: 0 }]);
  const context = fake.setup();
  assert.equal((await syncPull(context, 4)).coverage.complete, true);
  assert.equal(context.store.current('changed-files').length, 1);
  fake.before = (url) => { if (url.pathname.endsWith('/files')) fake.pulls = [rawPull(4, 2, { head: { sha: sha(44), ref: 'b' } })]; return null; };
  assert.equal((await syncPull(context, 4)).coverage.gaps[0]!.code, 'head-moved');
  assert.deepEqual(context.store.onCommit('changed-files', sha(44)), []);
});

test('each attempt keeps its own jobs, and jobs of another run or commit are refused', async () => {
  const fake = new FakeGitHub();
  fake.runs.set(sha(5), [rawRun(70, sha(5), 2)]);
  fake.attempts.set('70/1', rawRun(70, sha(5), 1, { conclusion: 'failure' }));
  fake.jobs.set('70/1', [rawJob(1, 70, sha(5), 1, { conclusion: 'failure', steps: [] })]);
  fake.jobs.set('70/2', [rawJob(2, 70, sha(5), 2), rawJob(3, 71, sha(5), 2), rawJob(4, 70, sha(6), 2)]);
  const context = fake.setup();
  const report = await syncRuns(context, sha(5));
  assert.deepEqual(context.store.current<RunRecord>('run').map((item) => [item.attempt, item.conclusion]), [[1, 'failure'], [2, 'success']]);
  assert.deepEqual(context.store.current<JobRecord>('job').map((item) => item.jobId), [1, 2]);
  assert.deepEqual(report.coverage.gaps.map((gap) => gap.code), ['partial-page', 'attribution-mismatch', 'attribution-mismatch']);
  assert.ok(!JSON.stringify(context.store.current('job')).includes('machine-7'));
});

test('duplicate and late webhook deliveries change nothing', () => {
  const fake = new FakeGitHub();
  const context = fake.setup();
  const send = (id: string, minute: number, extra = {}) => ingestEvent(context, { id, event: 'issues', payload: { repository: { full_name: REPO }, issue: rawIssue(1, minute, extra) } });
  assert.deepEqual([send('a', 5), send('a', 5), send('b', 5), send('c', 3, { title: 'Older' }), send('d', 6, { state: 'closed' })], ['new', 'duplicate', 'same', 'older', 'changed']);
  assert.equal(context.store.one<IssueRecord>('issue', '1')!.state, 'closed');
  assert.throws(() => ingestEvent(context, { id: 'e', event: 'issues', payload: { repository: { full_name: 'other/repo' }, issue: rawIssue(1, 9) } }), code('GITHUB_ATTRIBUTION_MISMATCH'));
  assert.equal(ingestEvent(context, { id: 'f', event: 'issue_comment', payload: { repository: { full_name: REPO }, comment: { body: 'x' } } }), 'ignored');
  const queued = ingestEvent(context, { id: 'g', event: 'check_run', payload: { repository: { full_name: REPO }, check_run: rawCheck(9, 'unit', sha(5), 'success') } });
  const late = ingestEvent(context, { id: 'h', event: 'check_run', payload: { repository: { full_name: REPO }, check_run: rawCheck(9, 'unit', sha(5), null) } });
  assert.deepEqual([queued, late, context.store.one<CheckRecord>('check', 'check:9')!.conclusion], ['new', 'older', 'success']);
});

test('head, base and merge commits stay apart, and a test merge is not a merge', async () => {
  const fake = new FakeGitHub();
  fake.pulls = [rawPull(4, 1), rawPull(5, 2, { state: 'closed', merged_at: at(2), merge_commit_sha: sha(77) })];
  const context = fake.setup();
  await syncPulls(context);
  assert.deepEqual(context.store.current<PullRecord>('pull').map((item) => [item.headSha, item.baseSha, item.mergeSha]), [[sha(4), sha(1), null], [sha(5), sha(1), sha(77)]]);
});

test('related work names its basis, and says when the search was not complete', async () => {
  const fake = new FakeGitHub();
  fake.issues = [rawIssue(1, 1, { title: 'Billing webhook drops retries' }), rawIssue(2, 1, { title: 'Unrelated' })];
  fake.pulls = [rawPull(4, 1, { body: 'Fixes #1' }), rawPull(5, 1), rawPull(6, 1, { title: 'Stop billing webhook retries being dropped' })];
  fake.files.set(5, [{ filename: 'src/billing.ts', status: 'modified', sha: sha(8), additions: 1, deletions: 0 }]);
  const context = fake.setup();
  const ask = () => relatedWork(context.store, { issues: [1], paths: ['src/billing.ts'], title: 'Billing webhook loses retries', clock: fake.clock });
  assert.deepEqual([ask().results, ask().freshness.state, ask().coverage.complete], [[], 'never-read', false]);
  await syncIssues(context); await syncPulls(context);
  assert.equal(ask().coverage.complete, false);
  for (const number of [4, 5, 6]) await syncPull(context, number);
  const found = ask();
  assert.equal(found.coverage.complete, true);
  assert.deepEqual(found.results.map((item) => [item.kind, item.number, item.basis]), [['issue', 1, ['the issue itself', 'similar title']], ['pull', 6, ['similar title']], ['pull', 5, ['changes src/billing.ts']], ['pull', 4, ['closes #1']]]);
});

test('an evaluation sees nothing after its cutoff and no held-out solution', async () => {
  const fake = new FakeGitHub();
  fake.issues = [rawIssue(1, 5, { title: 'As first written' }), rawIssue(2, 90)];
  fake.pulls = [rawPull(4, 5), rawPull(5, 6)];
  const context = fake.setup();
  await syncIssues(context); await syncPulls(context);
  fake.issues[0] = rawIssue(1, 80, { title: 'Solved by the change to billing.ts' });
  await syncIssues(context);
  const view = evaluationView(context.store, { cutoff: new Date(at(60)).toISOString(), heldOutPulls: [5] });
  assert.deepEqual([view.issues.map((item) => item.title), view.pulls.map((item) => item.number), view.hidden], [['As first written'], [4], 2]);
});

test('closing keywords in code or for another repository do not count', () => {
  assert.deepEqual(closingReferences('Fixes #1, closes other/repo#2 and resolves fixture/repo#3. `fixes #4`\n```\ncloses #5\n```\nRefs #6 <!-- fixes #7 -->', REPO), [1, 3]);
});

test('redaction', () => {
  assert.equal(redact('ask @octo-cat at a@b.co from 10.0.0.1 about @scope/pkg and actions/checkout@v4'), 'ask [login] at [email] from [ip] about @scope/pkg and actions/checkout@v4');
  assert.ok(!redact(`key ${'gh'}p_${'a'.repeat(40)}`).includes('aaaa'));
});

test('the store refuses another repository', () => {
  const fake = new FakeGitHub();
  const { store } = fake.setup();
  const other = new EvidenceStore(':memory:', 'other/repo', fake.clock);
  ingestEvent({ github: new ReadOnlyGitHub({ repository: 'other/repo', send: fake.send }), store: other, clock: fake.clock }, { id: 'a', event: 'issues', payload: { repository: { full_name: 'other/repo' }, issue: rawIssue(1, 1) } });
  assert.throws(() => store.put(other.current<IssueRecord>('issue')[0]!), code('EVIDENCE_ATTRIBUTION'));
});
