import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OperationEngine, type MockExecutor } from '../index.ts';
import { finish, lab, type Lab } from '../../testing/exercises.ts';
import { approvalOf, buildArtifact, fullChange } from '../../testing/platform.ts';

/** One process that sleeps inside one call, for longer than its lease, while another process finishes the same operation. */
async function overtaken(at: 'read' | 'read_fails' | 'apply' | 'probe', nth: number, meanwhile: (l: Lab, heir: OperationEngine, id: string) => Promise<unknown>, prepare: (l: Lab) => void = () => {}) {
  const l = lab(); const plan = await l.plan(fullChange('next')); const heir = l.engine('engine-2'); let calls = 0; prepare(l);
  const sleep = async (): Promise<void> => { calls += 1; if (calls === nth) { l.clock.advance(61_000); await meanwhile(l, heir, plan.id); } };
  const port: MockExecutor = { kind: 'mock', read: async (t) => { const answer = await l.platform.read(t); if (at === 'read' || at === 'read_fails') { await sleep(); if (at === 'read_fails' && calls === nth) throw new Error('timeout'); } return answer; },
    apply: async (t, s, k) => { const answer = await l.platform.apply(t, s, k); if (at === 'apply') await sleep(); return answer; },
    probe: async (t) => { const answer = await l.platform.probe(t); if (at === 'probe') await sleep(); return answer; } };
  const slow = new OperationEngine({ db: l.db, port, rules: l.who.rules, clock: l.clock, holder: 'engine-1', scopeIsCurrent: () => true });
  slow.submit(plan, approvalOf(l.who, plan)); const own = await slow.run(plan.id).then((r) => r.state, (e: { code?: string }) => e.code);
  return { own, result: heir.result(plan.id), l };
}

test('a process that slept through its lease does not overwrite the end that its successor wrote down', async () => {
  const back = await overtaken('probe', 1, async (l, heir, id) => { l.platform.unhealthy.add(buildArtifact('next').digest); assert.equal((await heir.run(id)).state, 'recovered'); });
  assert.deepEqual([back.own, back.result.state], ['LEASE_LOST', 'recovered'], 'the old version serves again, so this is no success');
  const first = await overtaken('read', 1, async (_, heir, id) => { assert.equal((await heir.run(id)).state, 'succeeded'); }); assert.deepEqual([first.own, first.result.state], ['LEASE_LOST', 'succeeded'], 'it slept before its first note');
  // The first change got no answer. The third read asks what became of it, and fails after the successor found out.
  const lost = await overtaken('read_fails', 3, async (l, heir, id) => { assert.equal((await finish(l, heir, id)).state, 'refused'); }, (l) => { l.platform.faults.set(1, 'lost_before'); }); assert.deepEqual([lost.own, lost.result.state, lost.result.reason], ['LEASE_LOST', 'refused', 'NOT_APPLIED']);
  for (const nth of [1, 2, 3, 4]) {
    const done = await overtaken('apply', nth, async (_, heir, id) => { assert.equal((await heir.run(id)).state, 'succeeded'); });
    assert.deepEqual([nth, done.own, done.result.state, done.result.reason], [nth, 'LEASE_LOST', 'succeeded', null]); assert.ok(done.result.steps.every((s) => s.state === 'done'));
    assert.equal(new Set(done.l.platform.applied).size, done.l.platform.applied.length);
  }
});
