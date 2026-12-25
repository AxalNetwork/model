/** Defects that the evaluation session (#5) found and reproduced. Each test failed before its fix. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AxalError, deriveId, linkTo } from '#shared';
import { actor, sourceRef, T2, T0 } from '#test-support/records';
import type { Outcome, StepLease } from './engine.ts';
import { createPlan, type Plan, type PlanStep } from './plan.ts';
import { runPlan } from './runner.ts';
import { approvedPlan, ASSIGN, decide, harness, receiptFor, request, reviewFor, rootTask, steps, SyntheticExecutor, type Harness } from './testing.ts';

const code = (o: Outcome<unknown>): string => (o.ok ? 'OK' : o.code);
const value = <T>(o: Outcome<T>): T => { if (!o.ok) throw new Error(`${o.code}: ${o.message}`); return o.value; };
const step = (plan: Plan, key: string): PlanStep => plan.steps.find((x) => x.key === key)!;
let n = 0;
const start = (h: Harness, plan: Plan, key: string, over = {}) => h.engine.start({ requestId: `start-${++n}`, taskId: step(plan, key).task.id, actorId: step(plan, key).assignee, ttlMs: 60_000, ...over });
const submit = (h: Harness, plan: Plan, key: string, lease: StepLease, over = {}) => { const s = step(plan, key); return h.engine.submit({ requestId: `submit-${++n}`, taskId: s.task.id, actorId: s.assignee, fence: lease.fence, receipt: receiptFor(h, s, lease), usage: { inputTokens: 1, outputTokens: 1 }, ...over }); };
const pass = (h: Harness, plan: Plan, key: string): void => { value(submit(h, plan, key, value(start(h, plan, key)))); };

test('a halt stops every writer even when another plan row is damaged', () => {
  const h = harness();
  const good = approvedPlan(h, rootTask('good'));
  const bad = approvedPlan(h, rootTask('bad'));
  pass(h, good, 'map');
  const lease = value(start(h, good, 'change-worker'));
  h.db.run("UPDATE planner_plans SET body = replace(body, 'agent:writer-1', 'agent:writer-9') WHERE id = ?", [bad.id]);
  let thrown = 'none';
  try { h.engine.halt({ actorId: 'human:operator', reason: 'Emergency.' }); } catch (e) { thrown = (e as AxalError).code; }
  const write = h.engine.writeRefusal({ taskId: lease.taskId, actorId: ASSIGN.writer, fence: lease.fence, path: 'cloudflare-worker/src/routes/example.ts' });
  assert.deepEqual({ thrown, write }, { thrown: 'none', write: 'HALTED' });
});

test('after a halt, a decision made before it cannot authorize a plan proposed again', () => {
  const live = harness();
  const plan = approvedPlan(live);
  const old = live.engine.records.listByTask('Decision', deriveId('task', 'decisions'))[0]!;
  // The restored copy predates the plan.
  const restored = harness({ clock: live.clock });
  live.clock.advance(3_600_000);
  const halt = restored.engine.afterRestore({ actorId: 'human:operator', reason: 'Restored.' });
  live.clock.advance(1);
  value(restored.engine.clearHalt({ requestId: 'lift', decision: decide(live, halt, ['planner.resume']) }));
  value(restored.engine.propose(request()));
  assert.equal(code(restored.engine.authorize({ requestId: 'old', planId: plan.id, decision: old })), 'REAUTHORIZATION_REQUIRED');
});

test('renewing the approval during an attempt does not void the attempt', () => {
  const h = harness();
  const plan = approvedPlan(h);
  pass(h, plan, 'map');
  const lease = value(start(h, plan, 'change-worker'));
  const receipt = receiptFor(h, step(plan, 'change-worker'), lease);
  h.clock.advance(1);
  value(h.engine.authorize({ requestId: 'renew', planId: plan.id, decision: decide(h, plan, ['plan.run']) }));
  assert.equal(code(submit(h, plan, 'change-worker', lease, { receipt })), 'OK');
});

test('a path that climbs out of the granted folder is refused', () => {
  const h = harness();
  const plan = approvedPlan(h, rootTask('dir', { writePaths: ['cloudflare-worker/src/routes/'] }));
  pass(h, plan, 'map');
  const lease = value(start(h, plan, 'change-worker'));
  assert.equal(h.engine.writeRefusal({ taskId: lease.taskId, actorId: ASSIGN.writer, fence: lease.fence, path: 'cloudflare-worker/src/routes/../../../.github/workflows/ci.yml' }), 'PATH_NOT_GRANTED');
});

test('a lease is not renewed past the deadline', () => {
  const h = harness();
  const plan = approvedPlan(h);
  h.clock.advance(Date.parse(T2) - Date.parse(T0) - 1000);
  const d = decide(h, plan, ['plan.run'], { expiresAt: '2027-01-31T00:00:00.000Z' });
  value(h.engine.authorize({ requestId: 'long', planId: plan.id, decision: d }));
  pass(h, plan, 'map');
  const lease = value(start(h, plan, 'change-worker'));
  h.clock.advance(2000);
  h.engine.recover();
  const w = h.engine.writeRefusal({ taskId: lease.taskId, actorId: ASSIGN.writer, fence: lease.fence, path: 'cloudflare-worker/src/routes/example.ts' });
  const renewed = code(h.engine.renew({ taskId: lease.taskId, actorId: ASSIGN.writer, fence: lease.fence, ttlMs: 60_000 }));
  assert.deepEqual({ w, renewed }, { w: 'DEADLINE_PASSED', renewed: 'DEADLINE_PASSED' });
});

test('a proposal that fails its seal is refused, not thrown', () => {
  const outcomes = [
    (s: any) => { s[1].tests = Array.from({ length: 60 }, (_, i) => `t${i}.test.ts`); },
    (s: any) => { s[1].objective = `Read ${['', 'home', 'somebody', 'x'].join('/')}`; },
  ].map((f) => { const list = steps(rootTask()); f(list); try { return createPlan(request(rootTask(), { steps: list })).ok ? 'accepted' : 'refused'; } catch (e) { return `threw ${(e as AxalError).code}`; } });
  assert.deepEqual(outcomes, ['refused', 'refused']);
});

const twoWriters = () => {
  const root = rootTask('two', { writePaths: ['frontend/src/a.jsx', 'cloudflare-worker/src/a.ts'], budget: { ...rootTask().budget, maxInputTokens: 200000 } });
  const list = steps(root);
  return { root, list };
};
test('a second change step must wait for the first itself, not only for its tests or one review', () => {
  const { root, list } = twoWriters();
  list.find((s) => s.key === 'change-react')!.dependsOn = ['map', 'test-worker'];
  const p = harness().engine.propose(request(root, { steps: list }));
  assert.ok(!p.ok && 'issues' in p && p.issues.some((i) => i.code === 'WRITERS_NOT_ORDERED'));
  // The second review alone is not enough either, because another review of the first change may still be open.
  list.find((s) => s.key === 'change-react')!.dependsOn = ['map', 'review-worker'];
  assert.equal(harness().engine.propose(request(root, { steps: list })).ok, false);
  list.find((s) => s.key === 'change-react')!.dependsOn = ['map', 'change-worker'];
  assert.equal(harness().engine.propose(request(root, { steps: list })).ok, true);
});

test('a repeated start never hands out a dead lease', async () => {
  const h = harness();
  const plan = approvedPlan(h);
  const dies = { execute: async () => { throw new Error('crash'); } };
  await runPlan(h.engine, plan.id, dies, { ttlMs: 1000, runId: 'nightly' });
  h.clock.advance(2000);
  h.engine.recover();
  const seen: (string | null)[] = [];
  await runPlan(h.engine, plan.id, { execute: async (s, l) => { seen.push(h.engine.leaseRefusal({ taskId: s.task.id, actorId: s.assignee, fence: l.fence })); throw new Error('stop'); } }, { ttlMs: 1000, runId: 'nightly' });
  assert.deepEqual(seen.filter((x) => x !== null), []);
});

test('whoever tests cannot also review', () => {
  const list = steps(rootTask());
  list.find((s) => s.key === 'review-worker')!.assignee = ASSIGN.tester;
  assert.equal(createPlan(request(rootTask(), { steps: list })).ok, false);
});

test('a test receipt produced by the author is not independent', () => {
  const h = harness();
  const plan = approvedPlan(h);
  pass(h, plan, 'map'); pass(h, plan, 'change-worker');
  const t = step(plan, 'test-worker');
  const tl = value(start(h, plan, 'test-worker'));
  const receipt = receiptFor(h, t, tl, { actor: actor('agent', 'writer-1') });
  value(submit(h, plan, 'test-worker', tl, { receipt }));
  const l = value(start(h, plan, 'review-worker'));
  const r = reviewFor(h, plan, step(plan, 'review-worker'), l, { checks: [{ name: 'tests', status: 'passed', receipt: linkTo('receipt', receipt) }] });
  assert.equal(code(submit(h, plan, 'review-worker', l, { ...r, evidence: [] })), 'EVIDENCE_NOT_INDEPENDENT');
});
test('a bad lease time and a source with changed content are refused, not thrown', () => {
  const h = harness();
  const plan = approvedPlan(h);
  assert.deepEqual([0, 1.5].map((ttlMs) => code(start(h, plan, 'map', { ttlMs }))), ['TTL_INVALID', 'TTL_INVALID']);
  const lease = value(start(h, plan, 'map'));
  assert.equal(code(h.engine.renew({ taskId: lease.taskId, actorId: ASSIGN.reader, fence: lease.fence, ttlMs: NaN })), 'TTL_INVALID');
  const changed = rootTask('other');
  assert.equal(code(h.engine.propose({ ...request(changed), sources: [sourceRef({ endLine: 9 })] })), 'DIGEST_CONFLICT');
  assert.equal(h.engine.records.get('Task', changed.id), undefined, 'a refused proposal stores nothing');
});

test('a halt records a damaged running step as unknown, and recovery still moves the healthy plans', () => {
  const h = harness();
  const good = approvedPlan(h, rootTask('good'));
  const bad = approvedPlan(h, rootTask('bad'));
  value(start(h, good, 'map'));
  value(start(h, bad, 'map'));
  h.db.run("UPDATE planner_plans SET body = 'not JSON' WHERE id = ?", [bad.id]);
  h.clock.advance(61_000);
  assert.deepEqual(h.engine.recover().map((s) => s.taskId), [step(good, 'map').task.id]);
  h.engine.halt({ actorId: 'human:operator', reason: 'Emergency.' });
  assert.equal(h.db.get('SELECT state FROM planner_steps WHERE task_id = ?', [step(bad, 'map').task.id])?.['state'], 'unknown');
  assert.equal(h.engine.events(bad.id).at(-1)?.reason, 'HALTED');
  assert.equal(code(start(h, bad, 'map')), 'STORAGE_CORRUPT');
});

test('a run that stopped goes on under the same run id', async () => {
  const h = harness();
  const plan = approvedPlan(h);
  await runPlan(h.engine, plan.id, { execute: async () => { throw new Error('crash'); } }, { ttlMs: 1000, runId: 'nightly' });
  h.clock.advance(2000);
  h.engine.recover();
  const end = await runPlan(h.engine, plan.id, new SyntheticExecutor(h, plan), { ttlMs: 60_000, runId: 'nightly' });
  assert.equal(end.reason, 'finished');
  assert.equal(h.engine.planState(plan.id), 'complete');
});

test('the text of a plan can be erased only when it has ended, and its history stays', () => {
  const h = harness();
  const plan = approvedPlan(h);
  assert.equal(code(h.engine.eraseText(plan.id)), 'NOT_ENDED');
  value(h.engine.cancel({ requestId: 'c', planId: plan.id, actorId: plan.requestedBy }));
  const before = [h.engine.status(plan.id), h.engine.events(plan.id), h.engine.recordsOf(plan.id)];
  value(h.engine.eraseText(plan.id));
  value(h.engine.eraseText(plan.id));
  assert.deepEqual([h.engine.status(plan.id), h.engine.events(plan.id), h.engine.recordsOf(plan.id)], before);
  const row = String(h.db.get('SELECT body FROM planner_plans WHERE id = ?', [plan.id])?.['body']);
  assert.ok(row.includes(plan.digest));
  assert.equal(row.includes(plan.steps[0]!.task.objective) || row.includes(plan.rollback), false);
  assert.equal(code(h.engine.authorize({ requestId: 'again', planId: plan.id, decision: decide(h, plan, ['plan.run']) })), 'CANCELLED');
  h.db.run("UPDATE planner_plans SET body = replace(body, 'writer-1', 'writer-2') WHERE id = ?", [plan.id]);
  assert.throws(() => h.engine.status(plan.id), { code: 'STORAGE_CORRUPT' });
});
