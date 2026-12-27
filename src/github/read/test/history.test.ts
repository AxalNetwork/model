import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPermissions, checkStatus, commitWindow, ENDPOINTS, ReadOnlyGitHub, syncChecks, syncHistory, syncIssues, syncPull, syncRules } from '../index.ts';
import { parseAnswer } from '../qualify.ts';
import { FakeGitHub, rawCommit, rawPull, REPO, reply, sha } from './fake.ts';

test('a history is read page by page from one fixed commit, back to the commit that was asked for', async () => {
  const fake = new FakeGitHub();
  fake.commits = Array.from({ length: 250 }, (_, i) => rawCommit(250 - i, ...(i === 249 ? [] : [249 - i])));
  const context = fake.setup();
  const report = await syncHistory(context, sha(240), sha(100));
  assert.deepEqual([report.coverage.complete, fake.requests.length, report.records.new], [true, 2, 200]);
  assert.ok(fake.requests.every((request) => new URL(request.url).searchParams.get('sha') === sha(240)));
  const window = commitWindow(context.store, sha(100), sha(240));
  assert.deepEqual([window.complete, window.commits.length, window.commits[0]!.commit.sha, window.commits.at(-1)!.commit.sha], [true, 140, sha(240), sha(101)]);
});

test('a history that stops early, starts elsewhere or never meets the commit is not complete', async () => {
  const fake = new FakeGitHub();
  fake.commits = Array.from({ length: 250 }, (_, i) => rawCommit(250 - i, 249 - i));
  const context = fake.setup();
  assert.deepEqual((await syncHistory({ ...context, maxPages: 1 }, sha(250), sha(1))).coverage.gaps.map((gap) => gap.code), ['page-limit']);
  assert.equal(commitWindow(context.store, sha(100), sha(250)).complete, false);
  assert.deepEqual((await syncHistory(context, sha(250), sha(9999))).coverage.gaps.map((gap) => gap.code), ['not-found']);
  fake.before = () => reply([rawCommit(7)]);
  assert.deepEqual((await syncHistory(context, sha(250))).coverage.gaps.map((gap) => gap.code), ['attribution-mismatch']);
});

test('a merge brings in the whole side branch, and a commit is tied to its pull request only by the merge commit', async () => {
  const fake = new FakeGitHub();
  // 1 - 2 ------- 5
  //  \- 3 - 4 --/
  fake.commits = [rawCommit(5, 2, 4), rawCommit(4, 3), rawCommit(3, 1), rawCommit(2, 1), rawCommit(1)];
  fake.pulls = [rawPull(40, 5, { state: 'closed', merged: true, merged_at: '2026-01-01T00:05:00Z', merge_commit_sha: sha(5) })];
  fake.files.set(40, [{ filename: 'db/1.sql', status: 'added', sha: sha(77), additions: 1, deletions: 0 }]);
  const context = fake.setup();
  await syncHistory(context, sha(5));
  await syncPull(context, 40);
  const window = commitWindow(context.store, sha(2), sha(5));
  assert.deepEqual(window.commits.map((item) => [item.commit.sha, item.pull, item.paths]).sort(), [[sha(3), null, null], [sha(4), null, null], [sha(5), 40, ['db/1.sql']]].sort());
  assert.equal(window.complete, true);
  assert.match(commitWindow(context.store, sha(2), sha(4)).gaps.join(), /not known to build on/);
  assert.match(commitWindow(context.store, sha(5), sha(2)).gaps.join(), /older than/);
});

test('every path that can be read names a read permission, and a token that can write is refused', () => {
  assert.ok(ENDPOINTS.every(({ permission, why }) => permission && why));
  const all = Object.fromEntries(ENDPOINTS.map(({ permission }) => [permission, 'read']));
  assert.deepEqual(checkPermissions({ ...all, deployments: 'read' }), { missing: [], unused: ['deployments'] });
  assert.deepEqual(checkPermissions({ metadata: 'read', issues: 'read' }).missing, ['actions', 'checks', 'contents', 'pull_requests', 'statuses']);
  assert.throws(() => checkPermissions({ ...all, contents: 'write' }), { code: 'GITHUB_PERMISSION_TOO_WIDE' });
  assert.throws(() => checkPermissions({ ...all, administration: 'admin' }), { code: 'GITHUB_PERMISSION_TOO_WIDE' });
});

test('a rate limit stops every later request until the time that GitHub named', async () => {
  const fake = new FakeGitHub();
  const { store, clock } = fake.setup();
  const github = new ReadOnlyGitHub({ repository: REPO, send: fake.send, clock });
  const reset = String(clock.nowMs() / 1000 + 600);
  fake.before = () => reply({}, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset });
  assert.deepEqual((await syncIssues({ github, store, clock })).coverage.gaps.map((gap) => gap.code), ['rate-limited']);
  assert.deepEqual(github.limit, { remaining: 0, resetAt: new Date(Number(reset) * 1000).toISOString() });
  fake.before = () => null;
  await syncIssues({ github, store, clock });
  assert.equal(fake.requests.length, 1, 'nothing is sent while the limit holds');
  clock.advance(600_000);
  assert.equal((await syncIssues({ github, store, clock })).coverage.complete, true);
});

test('retry-after without a clock-time is honoured, and an absurd one is cut to an hour', async () => {
  const fake = new FakeGitHub();
  const { clock } = fake.setup();
  for (const [header, blockedAt, freeAt] of [['30', 29_000, 30_000], ['99999999', 3_599_000, 3_600_000], ['soon', 59_000, 60_000]] as const) {
    const github = new ReadOnlyGitHub({ repository: REPO, send: fake.send, clock });
    fake.before = () => reply({}, 429, { 'retry-after': header });
    await assert.rejects(github.request('GET', 'issues', { since: '2026-01-01T00:00:00Z' }), { code: 'GITHUB_RATE_LIMITED' });
    fake.before = () => null;
    clock.advance(blockedAt);
    await assert.rejects(github.request('GET', 'issues', { since: '2026-01-01T00:00:00Z' }), { code: 'GITHUB_RATE_LIMITED' });
    clock.advance(freeAt - blockedAt);
    await github.request('GET', 'issues', { since: '2026-01-01T00:00:00Z' });
  }
});

test('found on real GitHub: a side branch that starts before the earlier commit is read to its start', async () => {
  const fake = new FakeGitHub();
  // The side branch 1 - 2 - 3 started long before commit 200 and was merged by 250.
  fake.commits = [rawCommit(250, 249, 3), ...Array.from({ length: 246 }, (_, i) => rawCommit(249 - i, i === 245 ? 1 : 248 - i)), rawCommit(3, 2), rawCommit(2, 1), rawCommit(1)];
  const context = fake.setup();
  assert.equal((await syncHistory(context, sha(250), sha(200))).coverage.complete, true);
  assert.equal(fake.requests.length, 3);
  const window = commitWindow(context.store, sha(200), sha(250));
  assert.deepEqual([window.complete, window.commits.length], [true, 52]);
});

test('found on real GitHub: a branch that requires no check never makes a commit look tested', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', []);
  const context = fake.setup();
  await syncChecks(context, sha(1));
  await syncRules(context, 'main');
  assert.equal(checkStatus(context.store, { headSha: sha(1), branch: 'main', clock: context.clock }).verdict, 'inconclusive');
});

test('the answer of the command is split into status, headers and body', () => {
  const read = parseAnswer(Buffer.from('HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\nLink: <https://x>; rel="next"\r\n\r\n{"a":"\n\n"}'));
  assert.deepEqual([read.status, read.headers['x-ratelimit-remaining'], read.content.toString()], [403, '0', '{"a":"\n\n"}']);
  for (const broken of ['', 'gh: not logged in\n\n', '{"a":1}']) assert.throws(() => parseAnswer(Buffer.from(broken)), { code: 'GITHUB_ANSWER_UNREADABLE' });
});
