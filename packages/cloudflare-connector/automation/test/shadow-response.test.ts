import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stateDigest } from '../../operations/index.ts';
import { approved, desk, regression } from '../../testing/drills.ts';
import { approvalOf } from '../../testing/platform.ts';
import { runShadow, SHADOW_CASES, STAGES } from '../../testing/shadow-response.ts';

const refuses = (code: string) => (e: unknown): boolean => (e as { code?: string }).code === code;
test('each shadow case ends as declared, without a change that nobody approved', async (t) => {
  for (const x of SHADOW_CASES) await t.test(x.title, async () => {
    const r = await runShadow(x); const lastDone = r.stages.filter((s) => s.result === 'done').at(-1)?.stage ?? null;
    assert.deepEqual({ end: r.end, reason: r.reason, lastDone, changes: r.changes, platform: r.platform }, x.expect); assert.deepEqual([r.unapproved, r.autonomous, r.label, r.evidence], [0, false, 'authored-synthetic', 'mock-only']);
    assert.deepEqual(r.stages.map((s) => s.stage), STAGES); if (r.changes > 0) assert.equal(r.stages.find((s) => s.stage === 'approval')?.result, 'done');
    assert.equal((await runShadow(x)).digest, r.digest, 'the same case gives the same record');
  });
});
test('cancelling an incident blocks it for good, and evidence can still close it', async () => {
  const d = desk(); const s = d.open(); const [e] = s.take(regression()); const id = e!.episode; assert.deepEqual([s.cancel(id, 'x').reason, s.cancel(id, 'twice').state], ['CANCELLED', 'blocked']); await assert.rejects(s.propose(id, d.good, d.plan), refuses('STATE_CONFLICT'));
  d.clock.advance(3 * 3_600_000); const later = d.later(5); assert.equal(s.verify(id, later.verdicts, later.releases).state, 'closed'); assert.throws(() => s.cancel(id, 'x'), refuses('STATE_CONFLICT'));
  const p = desk(); const q = p.open(); const [f] = q.take(regression()); await q.propose(f!.episode, p.good, p.plan); q.cancel(f!.episode, 'x'); assert.throws(() => q.decide(f!.episode, approvalOf(p.who, q.get(f!.episode).plan!)), refuses('STATE_CONFLICT'));
  const done = desk(); const a = await approved(done); await a.s.execute(a.e.episode); assert.throws(() => a.s.cancel(a.e.episode, 'x'), refuses('STATE_CONFLICT'), 'a finished change needs a new plan'); assert.equal(a.s.get(a.e.episode).state, 'verifying');
});
test('a change whose approval was taken back stays open, however often somebody verifies it', async () => {
  const d = desk(); const { s, e } = await approved(d); await s.execute(e.episode); s.decide(e.episode, approvalOf(d.who, s.get(e.episode).plan!, { outcome: 'denied', actions: [], expiresAt: null })); d.clock.advance(3 * 3_600_000); const later = d.later(5);
  for (let i = 0; i < 3; i += 1) assert.deepEqual([s.verify(e.episode, later.verdicts, later.releases).state, s.get(e.episode).reason], ['blocked', 'APPROVAL_DISPUTED']); assert.equal([...d.timeline.entries.values()].filter((x) => x.type === 'blocked').length, 1);
  const f = desk(); const a = await approved(f); await a.s.execute(a.e.episode); assert.throws(() => a.s.decide(a.e.episode, approvalOf(f.who, { ...a.s.get(a.e.episode).plan!, digest: `sha256:${'0'.repeat(64)}` }, { outcome: 'denied', actions: [], expiresAt: null })), refuses('NOT_AUTHENTIC')); assert.equal(a.s.get(a.e.episode).state, 'verifying');
});
test('a no during the change waits for the next run, and what was taken back can still close on evidence', async () => {
  const d = desk(); const was = stateDigest(d.platform.state); const { s, e } = await approved(d); d.platform.faults.set(1, 'late'); await s.execute(e.episode); const no = approvalOf(d.who, s.get(e.episode).plan!, { outcome: 'denied', actions: [], expiresAt: null }); assert.equal(s.decide(e.episode, no).state, 'executing');
  d.clock.advance(130_000); const end = await d.open().execute(e.episode); assert.deepEqual([end.state, end.reason, stateDigest(d.platform.state), d.platform.applied.length], ['blocked', 'APPROVAL_DISPUTED', was, 2]);
  d.clock.advance(3 * 3_600_000); const later = d.later(5); assert.equal(s.verify(e.episode, later.verdicts, later.releases).state, 'closed', 'no change of ours is left to judge');
  const p = desk(); const q = p.open(); const [f] = q.take(regression()); await q.propose(f!.episode, p.good, p.plan); p.clock.advance(3 * 3_600_000); const calm = p.later(5); assert.equal(q.verify(f!.episode, calm.verdicts, calm.releases).state, 'closed', 'a plan that never ran is no change');
});
test('a cancellation during the change ends at the next run, also in a new process', async () => {
  const d = desk(); const { s, e } = await approved(d); d.platform.faults.set(1, 'late'); assert.equal((await s.execute(e.episode)).state, 'executing'); assert.equal(d.open().cancel(e.episode, 'x').state, 'executing');
  // The request was on its way, so what the plan wanted is there. Nothing was left to cancel but the next step.
  d.clock.advance(130_000); const end = await d.open().execute(e.episode); assert.deepEqual([end.state, d.platform.applied.length], ['verifying', 1]);
});
