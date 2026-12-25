import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, linkTo, type Task } from '#shared';
import { PROJECT, review } from '#test-support/records';
import { unitEconomics, type BudgetLedger, type CohortInput, type CohortTask } from '../index.ts';
import { newLedger, opened, requestOf, settlement } from './support.ts';

const PROOF = digestOf('proof');
const start = (l: BudgetLedger, t: Task, over = {}): string => l.start(l.reserve(requestOf(t, over)).reservation.id).id;
const NA = { energy: 'none', execution: 'none', indexing: 'none', cloud: 'none' };
const accepted = (t: Task): CohortTask => ({ taskId: t.id, outcome: 'accepted', review: review({ taskId: t.id, id: deriveId('rev', t.id), subject: linkTo('subject', t) }), elapsedMs: 1000 });
function work(l: BudgetLedger, t: Task): void {
  l.settle(start(l, t), settlement());
  l.settle(start(l, t, { operation: 'review.human', idempotencyKey: 'op:review:0001', model: null, ceiling: { review_ms: 60_000 }, wallMs: 60_000 }), settlement({ usage: { review_ms: 30_000 }, wallMs: 30_000 }));
}
const report = (l: BudgetLedger, tasks: CohortTask[], over: Partial<CohortInput> = {}) => {
  const f = l.family(tasks.map((t) => t.taskId));
  return unitEconomics({ project: PROJECT, currency: 'USD', tasks, attempts: l.attempts(f.taskIds), parents: f.parents, notApplicable: NA, ...over });
};
function family() {
  const { ledger, clock } = newLedger();
  const big = { maxCostMicros: 9_000_000, maxOutputTokens: 60_000 };
  const root = opened(ledger, 'root', big);
  const child = opened(ledger, 'child', { parent: root.id, maxCostMicros: 3_000_000, maxInputTokens: 40_000, maxWallMs: 200_000 }, 4);
  const grandchild = opened(ledger, 'grandchild', { parent: child.id, maxCostMicros: 1_000_000, maxOutputTokens: 5000, maxInputTokens: 10_000, maxWallMs: 50_000 }, 2);
  return { ledger, clock, root, child, grandchild };
}

test('the work of children counts once, for the task that ordered it', () => {
  const { ledger, root, child, grandchild } = family();
  work(ledger, root); ledger.settle(start(ledger, child), settlement()); ledger.settle(start(ledger, grandchild), settlement({ outcome: 'failed' }));
  const r = report(ledger, [accepted(root)]);
  assert.deepEqual([r.tasks, r.attempts, r.billedMicros, r.costPerAcceptedMicros, r.withheld], [1, 4, 3 * 595 + 500_000, 3 * 595 + 500_000, []]);
  assert.equal(r.wastedMicros, 0, 'work of a child of an accepted task is not wasted');
  // A child that is judged by itself keeps its own cost and that of the task below it.
  work(ledger, opened(ledger, 'other', { maxCostMicros: 3_000_000 }));
  const split = report(ledger, [accepted(root), { taskId: child.id, outcome: 'rejected', review: null, elapsedMs: null }]);
  assert.deepEqual([split.billedMicros, split.wastedMicros], [r.billedMicros, 2 * 595]);
  assert.equal(ledger.account(root.id).used.costMicros + ledger.account(child.id).used.costMicros + ledger.account(grandchild.id).used.costMicros, r.billedMicros);
});

test('an unknown charge of a child withholds the cost of the whole family', () => {
  const { ledger, root, grandchild } = family();
  work(ledger, root);
  const id = start(ledger, grandchild);
  ledger.markUnknown(id, 'the process ended', PROOF);
  const r = report(ledger, [accepted(root)]);
  assert.deepEqual([r.costPerAcceptedMicros, r.withheld, r.unresolvedMicros], [null, ['UNRESOLVED_COST'], 1110]);
  // The receipt arrives late.
  ledger.settle(id, settlement());
  assert.deepEqual(report(ledger, [accepted(root)]).withheld, []);
});

test('an attempt without a listed task above it is refused, also when the parents form a circle', () => {
  const { ledger, root, child } = family();
  work(ledger, root); ledger.settle(start(ledger, child), settlement());
  assert.throws(() => report(ledger, [accepted(root)], { parents: {} }), { code: 'COHORT_INVALID' });
  assert.throws(() => report(ledger, [accepted(root)], { parents: { [child.id]: 'task_other0000', task_other0000: child.id } }), { code: 'COHORT_INVALID' });
});

test('a call cancelled before it started costs nothing and can never start or be billed later', () => {
  const { ledger, root } = family();
  const { id } = ledger.reserve(requestOf(root)).reservation;
  const before = ledger.account(root.id).available.costMicros;
  assert.equal(ledger.release(id).state, 'released');
  assert.equal(ledger.account(root.id).available.costMicros, before + 1110);
  assert.throws(() => ledger.start(id), { code: 'RESERVATION_STATE' });
  assert.throws(() => ledger.settle(id, settlement()), { code: 'NOT_STARTED' });
  assert.equal(ledger.account(root.id).used.costMicros, 0);
});

test('a call cancelled after it started is never free: it stays held until its receipt arrives, once', () => {
  const { ledger, root } = family();
  const id = start(ledger, root);
  assert.throws(() => ledger.release(id), { code: 'RESERVATION_STATE' });
  ledger.markUnknown(id, 'cancelled', PROOF);
  assert.deepEqual([ledger.account(root.id).used.costMicros, ledger.reservation(id).billedMicros, ledger.reservation(id).state], [0, null, 'unresolved']);
  assert.equal(ledger.settle(id, settlement({ outcome: 'cancelled' })).status, 'settled');
  assert.equal(ledger.settle(id, settlement({ outcome: 'cancelled' })).status, 'duplicate');
  assert.equal(ledger.account(root.id).used.costMicros, 595);
});
