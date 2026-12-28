/** What can happen between a plan, its approval, its run and the look afterwards. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase, RecordStore } from '#shared';
import { POLICY, SOURCE_SHA } from '#test-support/records';
import { finish, lab, type Lab } from '../../testing/exercises.ts';
import { approvalOf, buildArtifact, fullChange, QUEUE } from '../../testing/platform.ts';
import { configurationDiff, driftSince, dryRun, OperationEngine, PLAN_MAX_AGE_MS, receiptOf, stateDigest, verifyRemediation, type AfterCheck, type Change, type OperationResult, type Plan } from '../index.ts';

const refuses = (code: string) => (e: unknown): boolean => (e as { code?: string }).code === code;
const next: Change = { kind: 'worker.deploy', artifact: buildArtifact('next') };
const ready = async (change: Change = next, ref: string | null = null) => { const l = lab(); l.scope.ref = ref; const p = await l.plan(change); const eng = l.engine(); eng.submit(p, approvalOf(l.who, p)); return { ...l, p, eng }; };
const end = (r: OperationResult) => [r.state, r.reason];

test('a cancelled operation sends nothing, stays cancelled, and an answer to it cannot be used again', async () => {
  const s = await ready(); assert.equal(s.eng.cancel(s.p.id, 'not needed').state, 'approved'); s.eng.cancel(s.p.id, 'twice');
  assert.deepEqual([...end(await s.engine('other').run(s.p.id)), s.platform.calls], ['refused', 'CANCELLED', 0]);
  assert.throws(() => s.eng.submit(s.p, approvalOf(s.who, s.p)), refuses('CANCELLED')); assert.throws(() => s.eng.cancel('art_unknown', 'x'), refuses('NOT_FOUND'));
  const done = await ready(); await done.eng.run(done.p.id); const calls = done.platform.calls; assert.equal(done.eng.cancel(done.p.id, 'too late').state, 'succeeded'); assert.deepEqual([(await done.eng.run(done.p.id)).state, done.platform.calls], ['succeeded', calls]);
});
test('a cancellation in the middle takes back what was done, also from another process and after a crash', async () => {
  for (const crash of [false, true]) {
    const s = await ready(fullChange('next')); const before = stateDigest(s.platform.state); const at = s.platform.reads + 6; // after the deployment, before the triggers
    if (crash) { s.platform.crashAtRead = at; await Promise.race([s.eng.run(s.p.id), s.platform.crashed]); s.platform.restart(); s.clock.advance(65_000); s.engine('second').cancel(s.p.id, 'x'); } else s.platform.beforeRead.set(at, () => { s.engine('second').cancel(s.p.id, 'x'); });
    assert.notEqual(crash ? stateDigest(s.platform.state) : null, before); const r = await finish(s, s.engine('third'), s.p.id);
    assert.deepEqual([...end(r), stateDigest(s.platform.state)], ['recovered', 'CANCELLED', before], String(crash)); assert.equal(new Set(s.platform.applied).size, s.platform.applied.length, 'nothing is sent twice');
  }
});
test('other grants than at the submission stop the change, before it and in the middle of it', async () => {
  const before = await ready(next, 'scope-1'); before.scope.ref = 'scope-2'; assert.deepEqual([...end(await before.eng.run(before.p.id)), before.platform.calls], ['refused', 'SCOPE_CHANGED', 0]);
  const mid = await ready(fullChange('next'), 'scope-1'); mid.platform.beforeRead.set(mid.platform.reads + 6, () => { mid.scope.ref = 'scope-2'; });
  const r = await finish(mid, mid.eng, mid.p.id); const calls = mid.platform.calls; assert.deepEqual(end(r), ['needs_person', 'SCOPE_CHANGED']); await mid.eng.run(mid.p.id); assert.equal(mid.platform.calls, calls, 'nothing more is sent, not even the way back');
  const same = await ready(next, 'scope-1'); assert.equal((await same.eng.run(same.p.id)).state, 'succeeded');
  // The host began to name its scope after the plan was submitted, so nobody knows under which one that was.
  const old = await ready(); old.scope.ref = 'scope-1'; assert.deepEqual(end(await old.engine('new').run(old.p.id)), ['refused', 'SCOPE_CHANGED']);
  const again = await ready(next, 'scope-1'); again.scope.ref = 'scope-2'; assert.throws(() => again.eng.submit(again.p, approvalOf(again.who, again.p)), refuses('SCOPE_CHANGED'), 'a second submission does not renew the scope');
  // A host that cannot say what it may do gets nothing, whatever it said before.
  const mute = await ready(next, 'scope-1'); const silent = new OperationEngine({ db: mute.db, port: mute.platform, rules: mute.who.rules, clock: mute.clock, holder: 'silent', scopeIsCurrent: () => true, scopeRef: () => { throw new Error('down'); } });
  assert.deepEqual([silent.scopeNow(), end(await silent.run(mute.p.id)), mute.platform.calls], [null, ['refused', 'SCOPE_REVOKED'], 0]);
  const broken = await ready(next, 'scope-1'); broken.scope.live = false; assert.deepEqual([end(await broken.eng.run(broken.p.id)), broken.eng.scopeNow()], [['refused', 'SCOPE_REVOKED'], null]);
});
test('an old plan is refused, also with a new approval and an unchanged state', async () => {
  const at = async (age: number) => { const l = lab(); const p = await l.plan(next); l.clock.advance(age); return { l, p, eng: l.engine() }; };
  const fine = await at(PLAN_MAX_AGE_MS); fine.eng.submit(fine.p, approvalOf(fine.l.who, fine.p)); assert.equal((await fine.eng.run(fine.p.id)).state, 'succeeded');
  const late = await at(PLAN_MAX_AGE_MS + 1); assert.throws(() => late.eng.submit(late.p, approvalOf(late.l.who, late.p)), refuses('PLAN_STALE'));
  const ahead = await at(0); ahead.l.clock.advance(1); const early = await ahead.l.plan(next); const now = lab(); assert.throws(() => now.engine().submit(early, approvalOf(now.who, early)), refuses('PLAN_STALE'), 'a state that is read in the future');
  const waits = await at(PLAN_MAX_AGE_MS); waits.eng.submit(waits.p, approvalOf(waits.l.who, waits.p)); waits.l.clock.advance(1); assert.deepEqual([...end(await waits.eng.run(waits.p.id)), waits.l.platform.calls], ['refused', 'PLAN_STALE', 0]);
});
test('two approved plans for one wish: the second one finds another state and does nothing', async () => {
  const l = lab(); const a = await l.plan(next); l.clock.advance(1_000); const b = await l.plan(next); assert.notEqual(a.id, b.id); const eng = l.engine(); for (const p of [a, b]) eng.submit(p, approvalOf(l.who, p));
  assert.equal((await eng.run(a.id)).state, 'succeeded'); const calls = l.platform.calls; assert.deepEqual([...end(await eng.run(b.id)), l.platform.calls], ['refused', 'STALE_STATE', calls]);
  // The same wish at the same moment from the same state is the same plan.
  const m = lab(); const [x, y] = [await m.plan(next), await m.plan(next)]; const e = m.engine(); e.submit(x!, approvalOf(m.who, x!)); e.submit(y!, approvalOf(m.who, y!)); const runs = await Promise.allSettled([e.run(x!.id), e.run(y!.id), m.engine('other').run(x!.id)]);
  assert.deepEqual([runs.map((r) => (r.status === 'fulfilled' ? r.value.state : (r.reason as { code: string }).code)), m.platform.applied.length], [['succeeded', 'TARGET_BUSY', 'TARGET_BUSY'], 2]);
});
test('a stale state is explained: who else changed what, and whether the plan would have overwritten it', async () => {
  const drift = async (change: Change, act: (l: Lab) => void) => { const l = lab(); const was = structuredClone(l.platform.state); const p = await l.plan(change); act(l); const eng = l.engine(); eng.submit(p, approvalOf(l.who, p)); return { d: driftSince(p, was, l.platform.state), r: (await eng.run(p.id)).reason, p, l, was }; };
  const none = await drift(next, () => {}); assert.deepEqual([none.d.verdict, none.d.changes, none.d.next, none.r], ['same', [], 'run', null]);
  const other = await drift(next, (l) => { l.platform.state.queues['jobs'] = { ...QUEUE, batchSize: 99 }; }); assert.deepEqual([other.d.verdict, other.d.changes.map((c) => c.name), other.d.overlap, other.d.next, other.r], ['changed', ['jobs'], [], 'plan_and_approve_again', 'STALE_STATE']);
  const own = await drift(fullChange('next'), (l) => { l.platform.state.queues['jobs'] = { ...QUEUE, batchSize: 99 }; }); assert.deepEqual(own.d.overlap, ['queue:jobs']);
  const both = await drift(next, (l) => { const x = { artifact: buildArtifact('theirs'), bindings: {}, durableObjectTag: 'v1' }; l.platform.state.versions.unshift(x); l.platform.state.live = [{ artifact: x.artifact, percentage: 100 }]; }); assert.ok(both.d.overlap.includes('version'));
  assert.throws(() => driftSince(other.p, other.l.platform.state, other.was), refuses('STATE_NOT_FROM_PLAN')); assert.throws(() => driftSince({ ...other.p, owner: 'x' }, other.was, other.was), refuses('PLAN_CHANGED'));
});
test('a dry run names what a rollback after the success would leave behind', async () => {
  const l = lab(); const full = await l.plan(fullChange('next')); const d = dryRun(full, l.platform.state); assert.deepEqual(d.laterRollback, { to: buildArtifact('v0').digest, refusal: null, notUndone: ['route:dev-2.example.test/*', 'queue:jobs'] });
  assert.deepEqual(dryRun(await l.plan(next), l.platform.state).laterRollback?.notUndone, []); assert.equal(dryRun(await l.plan({ kind: 'queue.set', queue: 'jobs', settings: { ...QUEUE, batchSize: 5 } }), l.platform.state).laterRollback, null);
  // The mock agrees: roll the version back after a success, and compare.
  const was = structuredClone(l.platform.state); const eng = l.engine(); eng.submit(full, approvalOf(l.who, full)); await eng.run(full.id); l.clock.advance(1_000);
  const back: Plan = await l.plan({ kind: 'worker.rollback', artifactDigest: d.laterRollback!.to }); eng.submit(back, approvalOf(l.who, back)); assert.equal((await eng.run(back.id)).state, 'succeeded'); assert.deepEqual(configurationDiff(was, l.platform.state).map((c) => `${c.what}:${c.name}`), d.laterRollback!.notUndone);
  // The version to go back to is bound to a queue that the state no longer has.
  const gone = lab(); gone.platform.state.queues = {}; assert.equal(dryRun(await gone.plan(next), gone.platform.state).laterRollback?.refusal, 'BOUND_RESOURCE_GONE');
});
test('a look from before the end of a change proves nothing, whatever end the caller names', async () => {
  const s = await ready(); const start = new Date(s.clock.nowMs()).toISOString(); s.clock.advance(60_000); const result = await s.eng.run(s.p.id); s.clock.advance(60_000); assert.equal(result.finishedAt, '2026-12-24T12:01:00.000Z'); assert.equal((await ready()).eng.result(s.p.id).finishedAt, null);
  const recheck = await s.eng.recheck(s.p.id);
  const check = (from: string): AfterCheck => ({ name: 'errors', state: 'good', from, evidenceDigest: 'x' }); const look = (from: string, r = result) => verifyRemediation({ result: r, finishedAt: start, required: ['errors'], checks: [check(from)], recheck, clock: s.clock });
  assert.deepEqual(look('2026-12-24T12:00:30.000Z').reasons, ['CHECK_BEFORE_CHANGE:errors']); assert.equal(look('2026-12-24T12:01:30.000Z').verdict, 'verified');
  assert.deepEqual(look('2026-12-24T12:01:30.000Z', { ...result, state: 'unknown', finishedAt: null }).reasons, ['OPERATION_UNKNOWN'], 'an uncertain result is no success');
});
test('a receipt in the shared store survives a restart, a repeat adds nothing, and another story is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipts-')); const path = join(dir, 'receipts.db');
  try {
    const l = lab(); const plan = await l.plan({ kind: 'worker.deploy', artifact: buildArtifact('next') }); const decision = approvalOf(l.who, plan); const eng = l.engine(); eng.submit(plan, decision); const result = await eng.run(plan.id); assert.equal(result.state, 'succeeded');
    const at = { startedAt: '2026-12-24T12:00:00.000Z', finishedAt: '2026-12-24T12:01:00.000Z', policyVersion: POLICY, sourceSha: SOURCE_SHA }; const receipt = receiptOf(plan, result, decision, at);
    let db = openDatabase(path, { clock: l.clock }); assert.equal(new RecordStore(db, plan.project).put(receipt), 'inserted'); db.close();
    db = openDatabase(path, { clock: l.clock }); const store = new RecordStore(db, plan.project); assert.equal(store.put(receiptOf(plan, eng.result(plan.id), decision, at)), 'duplicate'); assert.deepEqual(store.get('OperationReceipt', receipt.id), receipt);
    const other = receiptOf(plan, { ...result, steps: [] }, decision, at); assert.equal(other.id, receipt.id); assert.throws(() => store.put(other), { code: 'DIGEST_CONFLICT' }); assert.throws(() => db.run("UPDATE records SET body = '{}'"), /append-only/); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
