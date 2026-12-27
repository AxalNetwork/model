/** Defects that a second reading of this module found and reproduced (December 2026). Each test failed before its fix. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Outcome, StepLease } from './engine.ts';
import { overlaps } from './paths.ts';
import type { Plan, PlanStep } from './plan.ts';
import { approvedPlan, decide, failure, harness, receiptFor, request, reviewFor, rootTask, steps, type Harness } from './testing.ts';

const code = (o: Outcome<unknown>): string => (o.ok ? 'OK' : o.code);
const value = <T>(o: Outcome<T>): T => { if (!o.ok) throw new Error(`${o.code}: ${o.message}`); return o.value; };
const step = (plan: Plan, key: string): PlanStep => { const s = plan.steps.find((x) => x.key === key); if (!s) throw new Error(key); return s; };
const states = (h: Harness, plan: Plan) => Object.fromEntries(h.engine.status(plan.id).map((s) => [s.key, s.state]));
let n = 0;
const start = (h: Harness, plan: Plan, key: string, over = {}) => h.engine.start({ requestId: `start-${++n}`, taskId: step(plan, key).task.id, actorId: step(plan, key).assignee, ttlMs: 60_000, ...over });
const submit = (h: Harness, plan: Plan, key: string, lease: StepLease, over = {}) => { const s = step(plan, key); return h.engine.submit({ requestId: `submit-${++n}`, taskId: s.task.id, actorId: s.assignee, fence: lease.fence, receipt: receiptFor(h, s, lease), usage: { inputTokens: 1, outputTokens: 1 }, ...over }); };
const pass = (h: Harness, plan: Plan, key: string): void => { value(submit(h, plan, key, value(start(h, plan, key)))); };
const later = (h: Harness, ms: number) => new Date(h.clock.nowMs() + ms).toISOString();

test('a revoked decision does not let the last review complete the change', () => {
  for (const expires of [false, true]) {
    const h = harness();
    const plan = value(h.engine.propose(request()));
    const d = decide(h, plan, ['plan.run'], { expiresAt: later(h, 10_000) });
    value(h.engine.authorize({ requestId: 'a', planId: plan.id, decision: d }));
    pass(h, plan, 'map'); pass(h, plan, 'change-worker'); pass(h, plan, 'test-worker');
    const lease = value(start(h, plan, 'review-worker'));
    h.authority.revoked.add(d.id);
    if (expires) h.clock.advance(10_000);
    const r = reviewFor(h, plan, step(plan, 'review-worker'), lease);
    value(submit(h, plan, 'review-worker', lease, r));
    assert.notEqual(h.engine.planState(plan.id), 'complete', expires ? 'revoked, and then expired' : 'revoked');
  }
});

test('rework does not clear an unknown step that nobody reconciled', () => {
  const h = harness();
  const root = rootTask('rework');
  const list = steps(root);
  const t = list.find((s) => s.key === 'test-worker')!;
  list.push({ ...t, key: 'test-second' });
  list.find((s) => s.key === 'review-worker')!.dependsOn.push('test-second');
  for (const s of list) s.budget = { ...s.budget, maxCostMicros: 1_000_000, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxWallMs: 600_000 };
  const plan = value(h.engine.propose(request(root, { steps: list })));
  value(h.engine.authorize({ requestId: 'a', planId: plan.id, decision: decide(h, plan, ['plan.run']) }));
  pass(h, plan, 'map'); pass(h, plan, 'change-worker');
  const l = value(start(h, plan, 'test-worker'));
  value(submit(h, plan, 'test-worker', l, { receipt: receiptFor(h, step(plan, 'test-worker'), l, { ...failure('LOST'), status: 'unknown', effect: 'unknown', evidenceState: 'unavailable' }) }));
  assert.equal(states(h, plan)['test-worker'], 'unknown');
  h.clock.advance(1);
  value(h.engine.authorize({ requestId: 'b', planId: plan.id, decision: decide(h, plan, ['plan.run']) }));
  assert.equal(states(h, plan)['test-worker'], 'unknown', 'a new plan decision alone does not settle it');
  const l2 = value(start(h, plan, 'test-second'));
  value(submit(h, plan, 'test-second', l2, { receipt: receiptFor(h, step(plan, 'test-second'), l2, failure('RED')) }));
  assert.equal(states(h, plan)['test-worker'], 'unknown');
});

test('a denied plan does not write again, or can at least still finish', () => {
  const h = harness();
  const plan = approvedPlan(h);
  pass(h, plan, 'map');
  value(start(h, plan, 'change-worker'));
  h.clock.advance(1);
  value(h.engine.authorize({ requestId: 'no', planId: plan.id, decision: decide(h, plan, [], { outcome: 'denied' }) }));
  h.clock.advance(1);
  value(h.engine.reconcile({ requestId: 'r', taskId: step(plan, 'change-worker').task.id, result: 'discarded', decision: decide(h, plan, ['step.reconcile']) }));
  h.clock.advance(1);
  h.engine.authorize({ requestId: 'yes', planId: plan.id, decision: decide(h, plan, ['plan.run']) });
  const again = start(h, plan, 'change-worker');
  if (again.ok) value(submit(h, plan, 'change-worker', again.value));
  assert.deepEqual([code(again), states(h, plan)], ['NOT_AUTHORIZED', { map: 'complete', 'change-worker': 'refused', 'test-worker': 'refused', 'review-worker': 'refused' }]);
});

test('an approval from before a halt is void, also in the same millisecond', () => {
  const h = harness();
  const plan = value(h.engine.propose(request()));
  h.clock.advance(5000);
  const old = decide(h, plan, ['plan.run']);
  value(h.engine.authorize({ requestId: 'a', planId: plan.id, decision: old }));
  const halt = h.engine.halt({ actorId: 'human:operator', reason: 'Stop.' });
  h.clock.advance(1000);
  value(h.engine.clearHalt({ requestId: 'c', decision: decide(h, halt, ['planner.resume']) }));
  assert.equal(code(h.engine.authorize({ requestId: 'b', planId: plan.id, decision: old })), 'REAUTHORIZATION_REQUIRED');
});

test('one damaged plan does not stop the writers of every other plan', () => {
  const h = harness();
  const good = approvedPlan(h, rootTask('good', { writePaths: ['frontend/src/a.jsx'] }));
  const bad = approvedPlan(h, rootTask('bad'));
  pass(h, good, 'map'); pass(h, bad, 'map');
  value(start(h, bad, 'change-worker'));
  h.db.run("UPDATE planner_plans SET body = 'not JSON' WHERE id = ?", [bad.id]);
  h.clock.advance(1);
  const c1 = code(h.engine.cancel({ requestId: 'x', planId: bad.id, actorId: bad.requestedBy }));
  assert.equal(code(start(h, good, 'change-react')), 'OK', `cancel of the damaged plan: ${c1}`);
});

test('a file and a folder of the same name conflict', () => {
  assert.equal(overlaps(['src/tools'], ['src/tools/broker.ts']), true);
});

test('a completed step stays complete when a late test of it fails', () => {
  const h = harness();
  const root = rootTask('late');
  const list = steps(root);
  list.push({ ...list.find((s) => s.key === 'test-worker')!, key: 'test-map', verifies: 'map', dependsOn: ['map', 'change-worker'] });
  for (const s of list) s.budget = { ...s.budget, maxCostMicros: 1_000_000, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxWallMs: 600_000 };
  const plan = value(h.engine.propose(request(root, { steps: list })));
  value(h.engine.authorize({ requestId: 'a', planId: plan.id, decision: decide(h, plan, ['plan.run']) }));
  for (const k of ['map', 'change-worker', 'test-worker']) pass(h, plan, k);
  const l0 = value(start(h, plan, 'review-worker')); value(submit(h, plan, 'review-worker', l0, reviewFor(h, plan, step(plan, 'review-worker'), l0)));
  const l = value(start(h, plan, 'test-map'));
  value(submit(h, plan, 'test-map', l, { receipt: receiptFor(h, step(plan, 'test-map'), l, failure('RED')) }));
  assert.equal(states(h, plan)['map'], 'complete', JSON.stringify(states(h, plan)));
});

test('an unresolved charge counts what the receipt reserved', () => {
  const h = harness();
  const plan = approvedPlan(h);
  const l = value(start(h, plan, 'map'));
  value(submit(h, plan, 'map', l, { receipt: receiptFor(h, step(plan, 'map'), l, { cost: { currency: 'USD', state: 'unresolved', reservedMicros: 5_000_000, billedMicros: null } }) }));
  assert.equal(h.db.get('SELECT spent_cost AS n FROM planner_steps WHERE position = 0')?.['n'], 5_000_000);
});

test('a rollback text without a canonical form is refused, not thrown', () => {
  assert.equal(harness().engine.propose(request(rootTask(), { rollback: 'undo \ud800' })).ok, false);
});
