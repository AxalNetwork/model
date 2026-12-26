import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountGate, fencePort } from './index.ts';
import { approvedPlan, harness } from './testing.ts';

test('the fence port checks paths for writes and only the lease for the rest', () => {
  const h = harness();
  const plan = approvedPlan(h);
  const [map] = plan.steps;
  assert.ok(map);
  const lease = h.engine.start({ requestId: 'a', taskId: map.task.id, actorId: map.assignee, ttlMs: 1000 });
  assert.ok(lease.ok);
  const { refusal } = fencePort(h.engine);
  const use = { taskId: map.task.id, actorId: map.assignee, fence: lease.value.fence };
  assert.equal(refusal({ ...use, resource: { type: 'snapshot', id: 'x' } }), null);
  assert.equal(refusal({ ...use, resource: { type: 'path', id: map.task.readPaths[0] ?? '' } }), 'PATH_NOT_GRANTED', 'a reader never writes');
  assert.equal(refusal({ ...use, fence: use.fence + 1, resource: { type: 'snapshot', id: 'x' } }), 'STALE_FENCE');
  h.engine.halt({ actorId: 'human:operator-1', reason: 'Test.' });
  assert.equal(refusal({ ...use, resource: { type: 'snapshot', id: 'x' } }), 'HALTED');
});

test('the account gate needs an open account in the same currency with enough left', () => {
  const account = { currency: 'USD', closed: false, overrun: false, available: { costMicros: 100 } };
  const ask = (a: Parameters<typeof accountGate>[0] extends (id: string) => infer R ? R : never, micros = 100) => accountGate(() => a).refusal({ taskId: 'task_00000001', currency: 'USD', micros });
  assert.equal(ask(account), null);
  assert.equal(ask(account, 101), 'BUDGET_EXCEEDED');
  assert.equal(ask({ ...account, overrun: true }, 0), 'BUDGET_EXCEEDED');
  assert.equal(ask({ ...account, currency: 'EUR' }), 'CURRENCY_MISMATCH');
  assert.equal(ask({ ...account, closed: true }), 'ACCOUNT_CLOSED');
  assert.equal(ask(null), 'ACCOUNT_MISSING');
});
