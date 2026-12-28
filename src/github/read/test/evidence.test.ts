/** Incomplete pages, moved branches, stale results, missing permissions and records that cannot both be true (#10). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStatus, contradictions, ENDPOINTS, pullStatus, syncChecks, syncCommit, syncHistory, syncIssues, syncPull, syncPulls, syncRules, syncRuns, type ChangedFilesRecord, type SyncReport } from '../index.ts';
import { at, FakeGitHub, rawCheck, rawCommit, rawIssue, rawJob, rawPull, rawRun, reply, rule, sha } from './fake.ts';

const HEAD = sha(5);
type Json = Record<string, unknown>;
const codes = (report: SyncReport): string[] => report.coverage.gaps.map((gap) => gap.code);
const green = (): FakeGitHub => { const fake = new FakeGitHub(); fake.rules.set('main', [rule('ci')]); fake.checks.set(HEAD, [rawCheck(1, 'ci', HEAD, 'success')]); return fake; };
const status = (fake: FakeGitHub, context: ReturnType<FakeGitHub['setup']>, head = HEAD) => checkStatus(context.store, { headSha: head, branch: 'main', clock: fake.clock });

// --- incomplete pages -------------------------------------------------------
test('a record that comes twice does not stand in for one that never came', async () => {
  const fake = green();
  const all = Array.from({ length: 150 }, (_, i) => rawCheck(i + 1, `job ${i}`, HEAD, i === 120 ? 'failure' : 'success'));
  // While the pages were read, the list moved by one: the second page repeats a check, and the failed one is on neither.
  fake.before = (url) => (!url.pathname.endsWith('/check-runs') ? null : reply({ total_count: 150, check_runs: url.searchParams.get('page') === '1' ? all.slice(0, 100) : [...all.slice(99, 120), ...all.slice(121)] }));
  const context = fake.setup();
  const report = await syncChecks(context, HEAD);
  assert.deepEqual([codes(report), report.coverage.complete], [['partial-page'], false]);
  assert.match(report.coverage.gaps[0]!.detail, /read 149 of 150/);
});

test('a count that grew while the pages were read is the count that has to be met', async () => {
  const fake = green();
  const page = (n: number): Json[] => Array.from({ length: n === 1 ? 100 : 20 }, (_, i) => rawCheck((n - 1) * 100 + i + 1, `job ${n} ${i}`, HEAD, 'success'));
  fake.before = (url) => { if (!url.pathname.endsWith('/check-runs')) return null; const n = Number(url.searchParams.get('page')); return reply({ total_count: n === 1 ? 120 : 125, check_runs: page(n) }); };
  assert.match((await syncChecks(fake.setup(), HEAD)).coverage.gaps[0]!.detail, /read 120 of 125/);
});

test('a short page that names a next one is not the last', async () => {
  const next = { link: '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"' };
  const fake = green();
  const parts: Record<string, [Json[], Json[]]> = {
    '/issues': [[rawIssue(1, 1)], [rawIssue(2, 2)]], '/pulls': [[rawPull(8, 9)], [rawPull(7, 8)]], '/commits': [[rawCommit(5, 4)], [rawCommit(4)]],
  };
  const asked = new Map<string, number>();
  fake.before = (url) => {
    const key = Object.keys(parts).find((name) => url.pathname.endsWith(name));
    if (!key) return null;
    const n = asked.get(key) ?? 0;
    asked.set(key, n + 1);
    return n < 2 ? reply(parts[key]![n]!, 200, n === 0 ? next : {}) : reply([]);
  };
  const context = fake.setup();
  for (const [name, report] of [['issues', await syncIssues(context)], ['pulls', await syncPulls(context)], ['commits', await syncHistory(context, HEAD)]] as const) assert.deepEqual([name, report.records.new, report.coverage.complete], [name, 2, true]);
});

test('a file list that is shorter than the pull request says is not complete', async () => {
  const fake = green();
  fake.pulls = [rawPull(9, 1, { changed_files: 3 })];
  fake.files.set(9, ['a.ts', 'b.ts'].map((filename) => ({ filename, status: 'modified', sha: null, additions: 1, deletions: 0 })));
  const context = fake.setup();
  const report = await syncPull(context, 9);
  assert.match(report.coverage.gaps[0]!.detail, /read 2 of 3 changed files/);
  assert.equal(context.store.one<ChangedFilesRecord>('changed-files', `9@${sha(9)}`)!.complete, false);
});

// --- missing permissions ------------------------------------------------------
test('whichever permission is missing, the read is a gap and no verdict is green', async () => {
  const reads: Record<string, (context: ReturnType<FakeGitHub['setup']>) => Promise<SyncReport>> = {
    issues: syncIssues, pulls: syncPulls, 'pulls/': (c) => syncPull(c, 9), commits: (c) => syncHistory(c, HEAD), 'commits/': (c) => syncCommit(c, HEAD), 'check-runs': (c) => syncChecks(c, HEAD), status: (c) => syncChecks(c, HEAD), 'rules/': (c) => syncRules(c, 'main'), 'actions/runs': (c) => syncRuns(c, HEAD),
  };
  for (const [name, read] of Object.entries(reads)) for (const [answer, code] of [[401, 'access-lost'], [403, 'access-lost'], [404, 'not-found']] as const) {
    const fake = green();
    fake.pulls = [rawPull(9, 1)]; fake.commits = [rawCommit(5)];
    fake.before = (url) => (url.pathname.replace('/repos/fixture/repo/', '').includes(name) ? reply({}, answer) : null);
    const report = await read(fake.setup());
    assert.deepEqual([report.coverage.complete, codes(report)], [false, [code]], `${name} ${answer}`);
  }
  for (const lost of ['/check-runs', '/status', '/rules/']) {
    const fake = green();
    const context = fake.setup();
    await syncRules(context, 'main'); await syncChecks(context, HEAD);
    assert.equal(status(fake, context).verdict, 'all-satisfied');
    // The permission is taken away later. What was read before no longer vouches for the commit.
    fake.before = (url) => (url.pathname.includes(lost) ? reply({}, 403) : null);
    await syncRules(context, 'main'); await syncChecks(context, HEAD);
    assert.equal(status(fake, context).verdict, 'inconclusive', lost);
  }
  assert.ok(ENDPOINTS.every((item) => item.permission));
});

test('jobs that may not be read leave the run known and the reading open', async () => {
  const fake = green();
  fake.runs.set(HEAD, [rawRun(70, HEAD)]);
  fake.before = (url) => (url.pathname.endsWith('/jobs') ? reply({}, 403) : null);
  const context = fake.setup();
  assert.deepEqual(codes(await syncRuns(context, HEAD)), ['access-lost']);
  assert.deepEqual([context.store.onCommit('run', HEAD).length, contradictions(context.store, HEAD)], [1, []], 'an unread job list is no contradiction');
});

// --- stale results -----------------------------------------------------------------
test('a result that GitHub calls stale, that ended badly or that is old satisfies nothing', async () => {
  for (const conclusion of ['stale', 'timed_out', 'startup_failure', 'action_required', 'cancelled']) {
    const fake = green();
    fake.checks.set(HEAD, [rawCheck(1, 'ci', HEAD, conclusion)]);
    const context = fake.setup();
    await syncRules(context, 'main'); await syncChecks(context, HEAD);
    assert.equal(status(fake, context).verdict, 'not-satisfied', conclusion);
  }
  const fake = green();
  const context = fake.setup();
  await syncRules(context, 'main'); await syncChecks(context, HEAD);
  fake.clock.advance(5 * 60_000);
  assert.equal(status(fake, context).verdict, 'all-satisfied');
  fake.clock.advance(1);
  assert.equal(status(fake, context).verdict, 'inconclusive');
});

// --- moved branches ------------------------------------------------------------------
test('a push voids the answer for the pull request, until its new head was read', async () => {
  const fake = green();
  const pull = (head: string, minute: number): Json => rawPull(9, minute, { head: { sha: head, ref: 'topic' } });
  fake.pulls = [pull(HEAD, 1)];
  const context = fake.setup();
  await syncRules(context, 'main'); await syncPulls(context); await syncChecks(context, HEAD);
  const ask = (baseTip?: string) => pullStatus(context.store, { number: 9, clock: fake.clock, ...(baseTip ? { baseTip } : {}) });
  assert.deepEqual([ask().verdict, ask().headSha, ask().reasons], ['ready', HEAD, []]);
  fake.pulls = [pull(sha(6), 2)];
  await syncPulls(context);
  const moved = ask();
  assert.deepEqual([moved.headSha, moved.verdict, moved.checks!.required[0]!.state], [sha(6), 'inconclusive', 'unavailable']);
  assert.deepEqual(moved.checks!.ignoredOtherCommits.map((item) => item.headSha), [HEAD]);
  fake.checks.set(sha(6), [rawCheck(2, 'ci', sha(6), 'failure')]);
  await syncChecks(context, sha(6));
  assert.equal(ask().verdict, 'not-ready');
  assert.equal(pullStatus(context.store, { number: 10, clock: fake.clock }).verdict, 'inconclusive');
});

test('a head that nobody read again lately may have moved', async () => {
  const fake = green();
  fake.pulls = [rawPull(9, 1, { head: { sha: HEAD, ref: 'topic' } })];
  const context = fake.setup();
  await syncPulls(context);
  fake.clock.advance(6 * 60_000);
  await syncRules(context, 'main'); await syncChecks(context, HEAD);
  const result = pullStatus(context.store, { number: 9, clock: fake.clock });
  assert.deepEqual([result.checks!.verdict, result.verdict], ['all-satisfied', 'inconclusive']);
  assert.match(result.reasons[0]!, /may have moved/);
});

test('a base that moved counts where the rules ask for its tip', async () => {
  const fake = green();
  const strict = rule('ci') as { parameters: Json };
  strict.parameters['strict_required_status_checks_policy'] = true;
  fake.rules.set('main', [strict]);
  fake.pulls = [rawPull(9, 1, { head: { sha: HEAD, ref: 'topic' } })];
  // 5 builds on 3. The base went on to 4, which also builds on 3.
  fake.commits = [rawCommit(5, 3), rawCommit(3)];
  const context = fake.setup();
  await syncRules(context, 'main'); await syncPulls(context); await syncChecks(context, HEAD); await syncHistory(context, HEAD);
  const ask = (baseTip?: string) => { const { verdict, upToDate } = pullStatus(context.store, { number: 9, clock: fake.clock, ...(baseTip ? { baseTip } : {}) }); return [verdict, upToDate]; };
  assert.deepEqual(ask(), ['inconclusive', 'unknown']);
  assert.deepEqual(ask(sha(3)), ['ready', 'yes']);
  assert.deepEqual(ask(sha(4)), ['inconclusive', 'unknown'], 'the new tip was not read yet');
  fake.commits = [rawCommit(4, 3), rawCommit(3)];
  await syncHistory(context, sha(4));
  assert.deepEqual(ask(sha(4)), ['not-ready', 'no']);
});

test('what this reader does not read is said and not assumed', async () => {
  for (const [extra, wanted] of [[{ type: 'merge_queue', parameters: {} }, /merge queue tests another commit/], [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }, /does not read reviews/]] as const) {
    const fake = green();
    fake.rules.set('main', [rule('ci'), extra]);
    fake.pulls = [rawPull(9, 1, { head: { sha: HEAD, ref: 'topic' } })];
    const context = fake.setup();
    await syncRules(context, 'main'); await syncPulls(context); await syncChecks(context, HEAD);
    const result = pullStatus(context.store, { number: 9, clock: fake.clock });
    assert.equal(result.verdict, 'inconclusive');
    assert.match(result.reasons.join(' '), wanted);
  }
});

// --- records that cannot both be true ----------------------------------------------------
test('contradictory workflow records are named, and a green check that its job denies is not believed', async () => {
  const kinds = async (change: (fake: FakeGitHub) => void) => {
    const fake = green();
    change(fake);
    const context = fake.setup();
    await syncRules(context, 'main'); await syncChecks(context, HEAD); await syncRuns(context, HEAD);
    return { found: contradictions(context.store, HEAD), verdict: status(fake, context).verdict };
  };
  const jobs = (run: Json, ...list: Json[]) => (fake: FakeGitHub): void => { fake.runs.set(HEAD, [run]); fake.jobs.set(`${run['id']}/1`, list); };
  const only = async (change: (fake: FakeGitHub) => void) => (await kinds(change)).found.map((item) => item.kind);

  assert.deepEqual(await only(jobs(rawRun(70, HEAD), rawJob(1, 70, HEAD))), [], 'records that agree');
  const denied = await kinds(jobs(rawRun(70, HEAD, 1, { conclusion: 'failure' }), rawJob(1, 70, HEAD, 1, { conclusion: 'failure', steps: [{ number: 1, name: 'x', status: 'completed', conclusion: 'failure' }] })));
  assert.deepEqual([denied.found.map((item) => item.kind), denied.verdict], [['check-and-job-differ'], 'inconclusive']);
  assert.equal(denied.found[0]!.sourceUrls.length, 2);
  assert.deepEqual(await only(jobs(rawRun(70, HEAD), rawJob(2, 70, HEAD, 1, { conclusion: 'failure' }))), ['run-passed-job-failed']);
  assert.deepEqual(await only(jobs(rawRun(70, HEAD, 1, { conclusion: 'failure' }), rawJob(2, 70, HEAD))), ['run-failed-jobs-passed']);
  assert.deepEqual(await only(jobs(rawRun(70, HEAD), rawJob(2, 70, HEAD, 1, { status: 'in_progress', conclusion: null, completed_at: null }))), ['run-ended-job-open']);
  assert.deepEqual(await only(jobs(rawRun(70, HEAD))), ['run-passed-no-jobs']);
  assert.deepEqual(await only(jobs(rawRun(70, HEAD), rawJob(2, 70, HEAD, 1, { started_at: at(9), completed_at: at(3) }))), ['ended-before-it-started']);
  assert.deepEqual(await only((fake) => { fake.runs.set(HEAD, [rawRun(70, HEAD), rawRun(71, HEAD, 1, { conclusion: 'failure' })]); fake.jobs.set('70/1', [rawJob(2, 70, HEAD)]); fake.jobs.set('71/1', [rawJob(3, 71, HEAD, 1, { conclusion: 'failure' })]); }), ['runs-disagree']);
});
