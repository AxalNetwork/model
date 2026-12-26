import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, linkTo, ManualClock, type Task } from '#shared';
import { PROJECT, review } from '#test-support/records';
import { convertMicros, energyRate, hardwareRate, Pacer, percentiles, priceMicros, unitEconomics, type BudgetLedger, type CohortTask, type CohortInput } from '../index.ts';
import { newLedger, opened, requestOf, settlement } from './support.ts';

const NA = { energy: 'not metered in this fixture', execution: 'no sandbox', indexing: 'no index', cloud: 'offline' };
const accept = (t: Task): CohortTask => ({ taskId: t.id, outcome: 'accepted', review: review({ taskId: t.id, id: deriveId('rev', t.id), subject: linkTo('subject', t) }), elapsedMs: 1000 });
const reject = (t: Task): CohortTask => ({ taskId: t.id, outcome: 'rejected', review: null, elapsedMs: null });
function work(l: BudgetLedger, t: Task): void {
  l.settle(l.start(l.reserve(requestOf(t)).reservation.id).id, settlement());
  const r = requestOf(t, { operation: 'review.human', idempotencyKey: 'op:review:0001', model: null, ceiling: { review_ms: 60_000 }, wallMs: 60_000 });
  l.settle(l.start(l.reserve(r).reservation.id).id, settlement({ usage: { review_ms: 30_000 }, wallMs: 30_000 }));
}
const cohort = (l: BudgetLedger, tasks: CohortTask[], over: Partial<CohortInput> = {}) => unitEconomics({ project: PROJECT, currency: 'USD', tasks, attempts: l.attempts(tasks.map((t) => t.taskId)), notApplicable: NA, ...over });

test('the cost of failures is divided over the accepted tasks', () => {
  const { ledger } = newLedger();
  const big = { maxCostMicros: 3_000_000 };
  const [a, b] = [opened(ledger, 'a', big), opened(ledger, 'b', big)];
  work(ledger, a); work(ledger, b);
  const r = cohort(ledger, [accept(a), reject(b)]);
  const each = 595 + 500_000;
  assert.deepEqual([r.billedMicros, r.wastedMicros, r.costPerAcceptedMicros, r.withheld], [each * 2, each, each * 2, []]);
  assert.deepEqual([r.byCategory.model, r.byCategory.hardware, r.byCategory.review, r.reviewMs, r.imputedMicros], [1180, 10, 1_000_000, 60_000, each * 2]);
});

test('full cost is withheld when nothing is accepted, a charge is unknown or a category is missing', () => {
  const { ledger } = newLedger();
  const t = opened(ledger, 'a', { maxCostMicros: 3_000_000 });
  work(ledger, t);
  assert.deepEqual(cohort(ledger, [reject(t)]).withheld, ['NO_ACCEPTED_TASK']);
  assert.deepEqual(cohort(ledger, [accept(t)], { notApplicable: {} }).withheld, ['CATEGORY_NOT_RECORDED']);
  const { id } = ledger.start(ledger.reserve(requestOf(t, { idempotencyKey: 'op:lost:0001' })).reservation.id);
  ledger.markUnknown(id, 'RECEIPT_LOST', digestOf('log'));
  const r = cohort(ledger, [accept(t)]);
  assert.deepEqual([r.costPerAcceptedMicros, r.withheld, r.unresolvedMicros, r.coverage.known, r.coverage.started], [null, ['UNRESOLVED_COST'], 1110, 2, 3]);
  const half = opened(ledger, 'half');
  ledger.settle(ledger.start(ledger.reserve(requestOf(half)).reservation.id).id, settlement());
  assert.deepEqual(cohort(ledger, [accept(t), reject(half)]).coverage.missingCategories, ['review']);
  const idle = opened(ledger, 'idle');
  assert.ok(cohort(ledger, [accept(t), reject(idle)]).withheld.includes('TASK_WITHOUT_RECORDS'));
});

test('an acceptance needs an accepted review of that task', () => {
  const { ledger } = newLedger();
  const [a, b] = [opened(ledger, 'a'), opened(ledger, 'b')];
  assert.throws(() => cohort(ledger, [{ ...accept(a), review: null }]), { code: 'COHORT_INVALID' });
  assert.throws(() => cohort(ledger, [{ ...accept(a), review: accept(b).review }]), { code: 'COHORT_INVALID' });
  assert.throws(() => cohort(ledger, [accept(a), accept(a)]), { code: 'COHORT_INVALID' });
});

test('currencies are never added without a dated rate', () => {
  const eur = { from: 'EUR', to: 'USD', numerator: 11, denominator: 10, date: '2026-12-24', source: 'synthetic' };
  assert.equal(convertMicros(1001, 'EUR', 'USD', [eur]), 1102);
  assert.throws(() => convertMicros(1, 'EUR', 'USD', []), { code: 'CURRENCY_MISMATCH' });
  assert.throws(() => convertMicros(1, 'EUR', 'USD', [{ ...eur, date: 'today' }]), { code: 'CURRENCY_MISMATCH' });
  const { ledger } = newLedger();
  const t = opened(ledger, 'a', { maxCostMicros: 3_000_000 });
  work(ledger, t);
  assert.throws(() => cohort(ledger, [accept(t)], { currency: 'EUR' }), { code: 'CURRENCY_MISMATCH' });
});

test('percentiles need enough observations beyond them', () => {
  const n = (k: number): number[] => Array.from({ length: k }, (_, i) => i + 1);
  assert.deepEqual(percentiles(n(9)), { n: 9, p50: null, p95: null, p99: null });
  assert.deepEqual(percentiles(n(50)), { n: 50, p50: 25, p95: null, p99: null });
  assert.deepEqual(percentiles(n(100)), { n: 100, p50: 50, p95: 95, p99: null });
  assert.equal(percentiles(n(500)).p99, 495);
});

test('owned hardware and energy have exact rates', () => {
  // 3600 USD over 36 months at 100 productive hours: 1 USD per hour.
  const rate = hardwareRate({ purchaseMicros: 3_600_000_000, residualMicros: 0, months: 36, productiveHoursPerMonth: 100 });
  assert.equal(priceMicros(3_600_000, rate), 1_000_000);
  assert.throws(() => hardwareRate({ purchaseMicros: 1, residualMicros: 0, months: 36, productiveHoursPerMonth: 0 }), { code: 'RATE_CARD_INVALID' });
  assert.equal(priceMicros(500_000, energyRate(150_000)), 75_000);
  assert.equal(priceMicros(1, { micros: 1, per: 1_000_000 }), 1);
  assert.throws(() => priceMicros(Number.MAX_SAFE_INTEGER, { micros: 1000, per: 1 }), { code: 'QUANTITY_INVALID' });
});

test('pacing delays work and grants nothing', () => {
  const clock = new ManualClock(0);
  const p = new Pacer(clock, 60, 2);
  assert.deepEqual([p.delayMs(), p.delayMs(), p.delayMs()], [0, 0, 1000]);
  clock.advance(1000);
  assert.equal(p.delayMs(), 0);
});
