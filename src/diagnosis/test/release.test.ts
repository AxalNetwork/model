import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommitWindow } from '../../github/read/index.ts';
import { FakeGitHub, rawCheck, rawJob, rawRun, rule, sha } from '../../github/read/test/fake.ts';
import { syncChecks, syncRules, syncRuns } from '../../github/read/index.ts';
import { collectDiagnosis, diagnose, investigateRelease, type Diagnosis, type ReleaseStage, type Stage } from '../index.ts';

type Stages = Partial<Record<ReleaseStage, Stage>>;
const base = diagnose(collectDiagnosis({ ...new FakeGitHub().setup(), headSha: sha(1), baseSha: null, branch: 'main', subject: 'release' }));
const ALL: Record<ReleaseStage, Stage> = { admitted: 'yes', migrated: 'yes', published: 'yes', versionMatches: 'yes', healthy: 'yes' };
const release = (n: number, stages: Stages = {}, over: Partial<Diagnosis> = {}): Diagnosis => {
  const all = { ...ALL, ...stages };
  const fine = Object.values(all).every((stage) => stage === 'yes');
  return { ...base, headSha: sha(n), missingReceipts: [], verdict: fine ? 'nothing-failed' : 'inconclusive', release: all, ...over };
};
const window = (paths: Record<number, string[] | null>): CommitWindow => ({ complete: true, gaps: [], commits: Object.entries(paths).sort(([a], [b]) => Number(b) - Number(a)).map(([n, list]) => ({
  commit: { schemaVersion: 'axal.ci-evidence/1', repository: base.repository, sourceUrl: '', observedAt: '', evidenceDigest: '' as never, type: 'commit', sha: sha(Number(n)), parents: [], committedAt: '', subject: `Change ${n}` }, pull: null, paths: list,
})) });

test('a failed migration points first at the commit that holds a migration, then at the unread one', () => {
  const asked: string[][] = [];
  const out = investigateRelease({ release: release(9, { migrated: 'no', published: 'unknown', versionMatches: 'unknown', healthy: 'unknown' }), history: [release(5)], historyComplete: true,
    window: (from, to) => { asked.push([from, to]); return window({ 9: ['src/a.ts'], 8: null, 7: ['sql/migrations/3.sql', 'src/b.ts'] }); } });
  assert.deepEqual([out.verdict, out.failedStage, out.lastGood, out.startedBefore], ['failed', 'migrated', sha(5), 'no']);
  assert.deepEqual(asked, [[sha(5), sha(9)]]);
  assert.deepEqual(out.suspects.map((item) => [item.commit, item.basis, item.paths]), [[sha(7), 'touches-stage', ['sql/migrations/3.sql']], [sha(8), 'not-read', []], [sha(9), 'other', []]]);
  assert.match(out.nextStep, new RegExp(`Read commit ${sha(7)}`));
  assert.ok(out.unknowns.includes('the files of some commits were not read'));
});

test('a stage that failed before this release was not started by it', () => {
  const failed = (n: number): Diagnosis => release(n, { published: 'no', versionMatches: 'unknown', healthy: 'unknown' });
  assert.equal(investigateRelease({ release: failed(9), history: [failed(8), release(5)], historyComplete: true, window: () => window({ 9: [], 8: ['wrangler.toml'] }) }).startedBefore, 'yes');
  // The release between them never came as far as this stage, so it cannot say.
  const blocked = release(8, { admitted: 'no', migrated: 'unknown', published: 'unknown', versionMatches: 'unknown', healthy: 'unknown' });
  assert.equal(investigateRelease({ release: failed(9), history: [blocked, release(5)], historyComplete: true, window: () => window({ 9: [] }) }).startedBefore, 'unknown');
  assert.equal(investigateRelease({ release: failed(9), history: [release(5)], historyComplete: false, window: () => window({ 9: [] }) }).startedBefore, 'unknown');
});

test('nothing is a success, and nobody is a suspect, without evidence', () => {
  const open = investigateRelease({ release: release(9, { healthy: 'unknown' }), history: [release(5)], historyComplete: true, window: () => assert.fail('no stage failed, so no range is needed') });
  assert.deepEqual([open.verdict, open.failedStage, open.suspects], ['inconclusive', null, []]);
  const alone = investigateRelease({ release: release(9, { healthy: 'no' }), history: [release(5, { healthy: 'unknown' })], historyComplete: true, window: () => assert.fail('there is no good release to start from') });
  assert.deepEqual([alone.lastGood, alone.suspects.length, alone.startedBefore], [null, 0, 'unknown']);
  assert.ok(alone.unknowns.includes('no earlier release is shown to have ended well'));
  const foreign = investigateRelease({ release: release(9, { healthy: 'no' }), history: [release(5, {}, { repository: 'other/repo' })], historyComplete: true, window: () => null });
  assert.equal(foreign.lastGood, null);
  assert.equal(investigateRelease({ release: release(9), history: [], historyComplete: true, window: () => null }).verdict, 'released');
  assert.equal(investigateRelease({ release: { ...release(9), release: null }, history: [], historyComplete: true, window: () => null }).verdict, 'inconclusive');
});

test('stored evidence becomes a diagnosis, and an unread or old resource keeps it open', async () => {
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('unit')]);
  fake.checks.set(sha(1), [rawCheck(1, 'unit', sha(1), 'success')]);
  fake.runs.set(sha(1), [rawRun(1, sha(1))]);
  fake.jobs.set('1/1', [rawJob(1, 1, sha(1))]);
  const context = fake.setup();
  const ask = (): Diagnosis => diagnose(collectDiagnosis({ store: context.store, clock: context.clock, headSha: sha(1), baseSha: null, branch: 'main', subject: 'main' }));
  assert.equal(ask().verdict, 'inconclusive', 'nothing was read');
  await syncChecks(context, sha(1));
  await syncRules(context, 'main');
  assert.equal(ask().verdict, 'inconclusive', 'the runs were not read');
  await syncRuns(context, sha(1));
  assert.equal(ask().verdict, 'nothing-failed', JSON.stringify(ask().missingReceipts));
  context.clock.advance(3_600_000);
  assert.equal(ask().verdict, 'inconclusive', 'the read is an hour old');
});
