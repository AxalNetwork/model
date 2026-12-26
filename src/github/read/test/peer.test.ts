import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStatus, evaluationView, relatedWork } from '../query.ts';
import { syncChecks, syncIssues, syncPull, syncPulls, syncRules } from '../sync.ts';
import { at, FakeGitHub, rawCheck, rawIssue, rawPull, reply, rule, sha } from './fake.ts';
const H = sha(5);
const rawStatus = (id: number, context: string, state: string, minute: number) => ({ id, context, state, created_at: at(minute) });
async function ask(fake: FakeGitHub, ctx = fake.setup()) {
  assert.equal((await syncRules(ctx, 'main')).coverage.complete, true);
  const read = await syncChecks(ctx, H);
  return { ctx, read, status: checkStatus(ctx.store, { headSha: H, branch: 'main', clock: fake.clock }) };
}
test('G1 a failed check run is not hidden by a newer commit status of the same name', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('ci')]);
  fake.checks.set(H, [rawCheck(1, 'ci', H, 'failure')]);
  fake.statuses.set(H, [rawStatus(900, 'ci', 'success', 30)]);
  assert.equal((await ask(fake)).status.verdict, 'not-satisfied');
});
test('G2 two required checks that differ only in redacted text stay two checks', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('e2e @smoke', 'e2e @regression')]);
  fake.checks.set(H, [rawCheck(1, 'e2e @regression', H, 'failure'), rawCheck(2, 'e2e @smoke', H, 'success')]);
  const { status } = await ask(fake);
  assert.equal(status.verdict, 'not-satisfied', JSON.stringify(status.required));
});
test('G3 a check that its app reopened is pending', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('ci')]);
  fake.checks.set(H, [rawCheck(1, 'ci', H, 'success')]);
  const { ctx } = await ask(fake);
  fake.clock.advance(60_000);
  fake.checks.set(H, [rawCheck(1, 'ci', H, null, { status: 'in_progress' })]);
  const { status } = await ask(fake, ctx);
  assert.equal(status.verdict, 'pending', JSON.stringify(status.required));
});
test('G4 a rule that requires a workflow is not reported as all satisfied', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [{ type: 'workflows', parameters: { workflows: [{ path: '.github/workflows/ci.yml', repository_id: 1 }] } }]);
  const { status } = await ask(fake);
  assert.notEqual(status.verdict, 'all-satisfied', JSON.stringify(status));
});
test('G5 a short status list is a gap', async () => {
  const fake = new FakeGitHub();
  fake.before = (url) => (url.pathname.endsWith('/status') ? reply({ sha: H, total_count: 5, statuses: [rawStatus(1, 'x', 'success', 1)] }) : null);
  const ctx = fake.setup();
  assert.equal((await syncChecks(ctx, H)).coverage.complete, false);
});
test('G6 related work by path does not claim completeness for a merged PR whose files were never read', async () => {
  const fake = new FakeGitHub();
  fake.pulls = [rawPull(7, 3, { state: 'closed', merged_at: at(3) })];
  fake.files.set(7, [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }]);
  const ctx = fake.setup();
  await syncIssues(ctx); await syncPulls(ctx);
  const q = () => relatedWork(ctx.store, { paths: ['src/a.ts'], clock: fake.clock });
  const before = q();
  await syncPull(ctx, 7);
  assert.equal(q().results.length, 1); // it was related all along
  assert.deepEqual([before.results.length, before.coverage.complete], [0, false]);
});
test('G7 the cutoff is compared as a time', async () => {
  const fake = new FakeGitHub();
  fake.issues = [rawIssue(1, 0)]; // changed 2026-01-01T00:00Z
  const ctx = fake.setup(); await syncIssues(ctx);
  // The cutoff is 2025-12-31T22:00Z, two hours before the change.
  assert.equal(evaluationView(ctx.store, { cutoff: '2026-01-01T03:00:00+05:00', heldOutPulls: [] }).issues.length, 0);
});
test('G8 a path that looks like a key is a gap, not a crash that leaves the old coverage', async () => {
  const fake = new FakeGitHub();
  fake.pulls = [rawPull(7, 3)];
  fake.files.set(7, [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }]);
  const ctx = fake.setup(); await syncPull(ctx, 7);
  fake.files.set(7, [{ filename: ['locales/sk', 'translations-of-every-page.json'].join('-'), status: 'added', additions: 1, deletions: 0 }]);
  const outcome = await syncPull(ctx, 7).then((r) => `complete=${r.coverage.complete}`, (e: { code: string }) => `threw ${e.code}; stored coverage complete=${ctx.store.coverage('pull:7')?.coverage.complete}`);
  assert.equal(outcome, 'complete=false');
});
test('G3b an old event cannot restore the result of a reopened check', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('ci')]);
  fake.checks.set(H, [rawCheck(1, 'ci', H, 'success')]);
  const { ctx } = await ask(fake);
  const old = ctx.store.onCommit('check', H)[0]!;
  fake.checks.set(H, [rawCheck(1, 'ci', H, null, { status: 'in_progress' })]);
  await ask(fake, ctx);
  assert.equal(ctx.store.put(old), 'older');
  assert.equal((await ask(fake, ctx)).status.verdict, 'pending');
});
