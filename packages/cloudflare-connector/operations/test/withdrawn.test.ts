/** A "no" after a "yes", a permission that ends at the very end, work that was half done, and a state that moves on (#34). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actor } from '#test-support/records';
import { finish, lab, type Lab } from '../../testing/exercises.ts';
import { approvalOf, buildArtifact, fullChange, QUEUE, type Fault } from '../../testing/platform.ts';
import { effectsOf, stateDigest, verifyRemediation, type AfterCheck, type Change, type OperationResult, type Plan } from '../index.ts';

const refuses = (code: string) => (e: unknown): boolean => (e as { code?: string }).code === code;
const next: Change = { kind: 'worker.deploy', artifact: buildArtifact('next') };
const ready = async (change: Change = next) => { const l = lab(); const p = await l.plan(change); const eng = l.engine(); const yes = approvalOf(l.who, p); eng.submit(p, yes); l.clock.advance(1_000); return { ...l, p, eng, yes, no: approvalOf(l.who, p, { outcome: 'denied', actions: [], expiresAt: null }) }; };
const end = (r: OperationResult) => [r.state, r.reason];
/** The last read before the probe that ends a run. */
const lastRead = async (change: Change): Promise<number> => { const s = await ready(change); const before = s.platform.reads; await s.eng.run(s.p.id); return s.platform.reads - before; };

test('a no beats a yes, whichever came first, for every engine and for good', async () => {
  const after = await ready(); after.eng.object(after.p, after.no); assert.deepEqual([...end(await after.engine('other').run(after.p.id)), after.platform.calls], ['refused', 'APPROVAL_DISPUTED', 0]);
  const l = lab(); const p = await l.plan(next); const eng = l.engine(); eng.object(p, approvalOf(l.who, p, { outcome: 'denied', actions: [], expiresAt: null })); l.clock.advance(1_000); assert.throws(() => eng.submit(p, approvalOf(l.who, p)), refuses('APPROVAL_DISPUTED'), 'a later yes does not outvote it');
  const again = await l.plan({ kind: 'worker.deploy', artifact: buildArtifact('better') }); eng.submit(again, approvalOf(l.who, again)); assert.equal((await eng.run(again.id)).state, 'succeeded', 'another plan is another question');
});
test('an objection has to be a real no of a person about this plan', async () => {
  const s = await ready(); const other = await s.plan({ kind: 'worker.deploy', artifact: buildArtifact('x') }); const forged = { ...s.no, digest: `sha256:${'0'.repeat(64)}` } as typeof s.no;
  for (const [d, code] of [[s.yes, 'NOT_AN_OBJECTION'], [forged, 'NOT_AUTHENTIC'], [approvalOf(s.who, other, { outcome: 'denied', actions: [], expiresAt: null }), 'NOT_AUTHENTIC'], [approvalOf(s.who, s.p, { outcome: 'denied', actions: [], expiresAt: null, actor: actor('policy', 'rule-1') }), 'NOT_AUTHENTIC']] as const) assert.throws(() => s.eng.object(s.p, d), refuses(code), code);
  assert.throws(() => s.eng.object({ ...s.p, owner: 'x' }, s.no), refuses('PLAN_CHANGED')); assert.equal((await s.eng.run(s.p.id)).state, 'succeeded');
});
test('a permission that is withdrawn during the last step is noticed, and the change is taken back', async () => {
  const reads = await lastRead(fullChange('next'));
  for (const [code, act] of [['APPROVAL_DISPUTED', (s: any) => s.engine('b').object(s.p, s.no)], ['NOT_AUTHENTIC', (s: any) => s.who.revoked.add(s.yes.digest)]] as const) {
    const s = await ready(fullChange('next')); const was = stateDigest(s.platform.state); s.platform.beforeRead.set(s.platform.reads + reads, () => act(s)); const r = await finish(s, s.eng, s.p.id);
    assert.deepEqual([...end(r), stateDigest(s.platform.state)], ['recovered', code, was], code); assert.equal(new Set(s.platform.applied).size, s.platform.applied.length);
  }
  // These only ask that nothing more is sent. Everything was sent, so the finished change stays.
  for (const act of [(s: any) => s.engine('b').cancel(s.p.id, 'x'), (s: any) => s.engine('b').stop('x'), (s: any) => { s.scope.live = false; }]) { const s = await ready(fullChange('next')); s.platform.beforeRead.set(s.platform.reads + reads, () => act(s)); assert.deepEqual([...end(await s.eng.run(s.p.id)), s.platform.calls], ['succeeded', null, s.p.steps.length]); }
});
test('an approval that only runs out after the last step was sent does not undo a good change', async () => {
  const reads = await lastRead(next); const s = await ready(); s.platform.beforeRead.set(s.platform.reads + reads, () => { s.clock.advance(s.p.approval.maxAgeMs); }); assert.deepEqual(end(await s.eng.run(s.p.id)), ['succeeded', null]);
});
test('after a crash behind the last step, a withdrawn permission still counts', async () => {
  const s = await ready(); const reads = await lastRead(next); const was = stateDigest(s.platform.state); s.platform.crashAtRead = s.platform.reads + reads; await Promise.race([s.eng.run(s.p.id), s.platform.crashed]); s.platform.restart(); s.clock.advance(65_000);
  assert.notEqual(stateDigest(s.platform.state), was); s.engine('b').object(s.p, s.no); assert.deepEqual([...end(await finish(s, s.engine('c'), s.p.id)), stateDigest(s.platform.state)], ['recovered', 'APPROVAL_DISPUTED', was]);
});

const verified = async (s: Awaited<ReturnType<typeof ready>>, over: object = {}) => {
  const result = s.eng.result(s.p.id); s.clock.advance(60_000); const recheck = await s.eng.recheck(s.p.id); const check: AfterCheck = { name: 'errors', state: 'good', from: recheck.readAt, evidenceDigest: 'x' };
  return verifyRemediation({ result, finishedAt: result.finishedAt!, required: ['errors'], checks: [check], recheck, clock: s.clock, ...over });
};
test('a verification looks again at the permission and at the state', async () => {
  const good = await ready(); await good.eng.run(good.p.id); const calls = good.platform.calls; const v = await verified(good); assert.deepEqual([v.verdict, v.reasons], ['verified', []]); assert.equal(good.platform.calls, calls, 'looking sends nothing');
  const cases: [string, (s: Awaited<ReturnType<typeof ready>>) => void][] = [
    ['DECISION_WITHDRAWN:APPROVAL_DISPUTED', (s) => s.eng.object(s.p, s.no)], ['DECISION_WITHDRAWN:NOT_AUTHENTIC', (s) => { s.who.revoked.add(s.yes.digest); }], ['DECISION_WITHDRAWN:NOT_AUTHENTIC', (s) => { s.clock.advance(30 * 86_400_000); s.who.revoked.add(s.yes.digest); }], ['STATE_UNREADABLE', (s) => { s.scope.live = false; }],
    ['STATE_CHANGED_SINCE', (s) => { s.platform.state.queues['jobs'] = { ...QUEUE, batchSize: 99 }; }], ['STATE_UNREADABLE', (s) => { s.platform.read = async () => { throw new Error('down'); }; }],
  ];
  for (const [reason, act] of cases) { const s = await ready(); await s.eng.run(s.p.id); act(s); const w = await verified(s); assert.deepEqual([w.verdict, w.reasons], ['unverified', [reason]], reason); }
  const stopped = await ready(); await stopped.eng.run(stopped.p.id); stopped.eng.stop('x'); assert.equal((await verified(stopped)).verdict, 'verified', 'a stop ends sending and not looking');
  const late = await ready(); late.platform.faults.set(2, 'late'); assert.equal((await late.eng.run(late.p.id)).state, 'unknown'); late.eng.cancel(late.p.id, 'x'); assert.equal((await finish(late, late.eng, late.p.id)).state, 'succeeded'); assert.deepEqual((await verified(late)).reasons, ['DECISION_WITHDRAWN:CANCELLED'], 'the cancelled change arrived all the same');
  const old = await ready(); await old.eng.run(old.p.id); old.clock.advance(old.p.approval.maxAgeMs * 2); assert.equal((await verified(old)).verdict, 'verified', 'an approval may run out after the change');
});
test('a look at another operation, an unfinished one or from too long ago does not count', async () => {
  const [a, b] = [await ready(), await ready(fullChange('other'))]; await a.eng.run(a.p.id); const early = await b.eng.recheck(b.p.id); assert.deepEqual([early.state, early.decision], ['not_finished', null]); await b.eng.run(b.p.id);
  assert.deepEqual((await verified(a, { recheck: await b.eng.recheck(b.p.id) })).reasons, ['RECHECK_OF_ANOTHER_OPERATION']);
  const recheck = await a.eng.recheck(a.p.id); a.clock.advance(3_600_000); assert.deepEqual((await verified(a, { recheck })).reasons, ['RECHECK_STALE']); assert.deepEqual((await verified(a, { recheck: { ...recheck, readAt: '2026-12-24T12:00:00.000Z' } })).reasons, ['RECHECK_BEFORE_CHANGE']); assert.deepEqual((await verified(a, { recheck: { ...recheck, readAt: '2027-12-24T12:00:00.000Z' } })).reasons, ['RECHECK_STALE'], 'a look from the future');
  const undone = await ready(fullChange('bad')); undone.platform.unhealthy.add(buildArtifact('bad').digest); assert.equal((await undone.eng.run(undone.p.id)).state, 'recovered'); assert.equal((await undone.eng.recheck(undone.p.id)).state, 'as_planned', 'after a recovery the old state is the planned one');
});

const half = (fault: Fault, at: number, act: (l: Lab) => void = () => {}) => async (): Promise<{ p: Plan; l: Lab; was: Lab['platform']['state']; r: OperationResult }> => { const s = await ready(fullChange('next')); const was = structuredClone(s.platform.state); s.platform.faults.set(at, fault); const r = await s.eng.run(s.p.id); act(s); return { p: s.p, l: s, was, r }; };
test('half-made changes are named for the person who has to finish them', async () => {
  const none = await half('refuse', 1)(); assert.deepEqual([none.r.state, effectsOf(none.p, none.was, none.was).steps.map((x) => x.effect)], ['refused', ['absent', 'absent', 'absent', 'absent']]);
  const lost = await half('lost_after', 3)(); const l = effectsOf(lost.p, lost.was, lost.l.platform.state); assert.equal(l.steps.length, 4); assert.ok(l.steps.every((x) => x.effect === 'applied')); assert.deepEqual([l.verdict, l.foreign], ['complete', []]);
  const waits = await half('late', 3)(); const w = effectsOf(waits.p, waits.was, waits.l.platform.state); assert.deepEqual([waits.r.state, w.verdict, w.steps.map((x) => x.effect)], ['unknown', 'partial', ['applied', 'applied', 'absent', 'absent']]);
  // The service took one of two queue settings, and somebody else added a route.
  const odd = await half('late', 4, (s) => { s.platform.state.queues['jobs'] = { ...QUEUE, batchSize: 17 }; s.platform.state.routes.push('theirs.example.test/*'); })(); const o = effectsOf(odd.p, odd.was, odd.l.platform.state);
  assert.deepEqual([o.verdict, o.steps.at(-1)!.effect, o.steps.at(-1)!.unclear, o.foreign], ['unclear', 'unclear', ['queue:jobs'], ['route:theirs.example.test/*']]);
  const r = await finish(odd.l, odd.l.engine('b'), odd.p.id); assert.deepEqual(end(r), ['needs_person', 'CONCURRENT_CHANGE']); assert.equal(odd.l.platform.state.queues['jobs']!.batchSize, 17, 'nobody overwrites a state that the plan cannot explain');
  // One of two new addresses is there. No single value is wrong, and still the step is neither done nor missing.
  const two = lab(); const wasTwo = structuredClone(two.platform.state); const p = await two.plan({ kind: 'worker.deploy', artifact: buildArtifact('two'), routes: ['dev.example.test/*', 'a.example.test/*', 'b.example.test/*'] }); const some = structuredClone(wasTwo); some.routes.push('a.example.test/*'); assert.deepEqual(effectsOf(p, wasTwo, some).steps.at(-1), { action: 'set_routes', effect: 'unclear', unclear: [] });
  assert.throws(() => effectsOf(odd.p, odd.l.platform.state, odd.was), refuses('STATE_NOT_FROM_PLAN')); assert.equal(effectsOf(odd.p, odd.was, odd.l.platform.state).digest, o.digest);
});

test('rechecking after a change of the granted scope sends no read and proves no remediation', async () => {
  const l = lab(); l.scope.ref = 'scope-1';
  const p = await l.plan(next); const e = l.engine();
  e.submit(p, approvalOf(l.who, p));
  assert.equal((await e.run(p.id)).state, 'succeeded');
  const reads = l.platform.reads;
  l.scope.ref = 'scope-2';
  assert.equal((await e.recheck(p.id)).state, 'unreadable');
  assert.equal(l.platform.reads, reads);
});
