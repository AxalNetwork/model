import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { PROJECT } from '#test-support/records';
import { budgetPort, unitEconomics } from '../index.ts';
import { newLedger, opened, requestOf, settlement } from './support.ts';

const start = () => {
  const s = newLedger();
  const t = opened(s.ledger);
  const port = budgetPort(s.ledger);
  const reserve = (key: string, micros: number, over = {}) => port.reserve({ key, taskId: t.id, currency: 'USD', micros, ...over });
  return { ...s, t, port, reserve, left: () => s.ledger.account(t.id).available.costMicros };
};

test('an amount is held once per key, and a refusal is an answer, not an exception', () => {
  const { reserve, left, port } = start();
  assert.deepEqual(reserve('task:1', 6000), { ok: true });
  assert.deepEqual(reserve('task:1', 6000), { ok: true });
  assert.equal(left(), 4000);
  assert.deepEqual(reserve('task:1', 5000), { ok: false, code: 'INTENT_CHANGED' });
  assert.deepEqual(reserve('task:2', 4001), { ok: false, code: 'BUDGET_EXCEEDED' });
  assert.deepEqual(reserve('task:2', 10, { currency: 'EUR' }), { ok: false, code: 'CURRENCY_MISMATCH' });
  assert.deepEqual(reserve('task:2', 10, { taskId: 'task_missing00' }), { ok: false, code: 'ACCOUNT_MISSING' });
  assert.deepEqual(reserve('task:2', -1), { ok: false, code: 'QUANTITY_INVALID' });
  port.settle('task:1', 0);
  assert.equal(left(), 10_000);
  assert.deepEqual(reserve('task:1', 6000), { ok: false, code: 'RESERVATION_STATE' }, 'a used key cannot hold again');
});

test('an unknown charge stays held until somebody reconciles it', () => {
  const { reserve, left, port, ledger, t } = start();
  reserve('task:1', 6000);
  port.settle('task:1', null);
  port.settle('task:1', null);
  assert.equal(left(), 4000);
  assert.throws(() => port.settle('task:1', 0), { code: 'SETTLEMENT_CONFLICT' });
  const [r] = ledger.attempts([t.id]);
  ledger.reconcile(r!.id, { type: 'human', id: 'human:approver-1', profile: null }, { result: 'charged', micros: 2500 }, digestOf('invoice'));
  assert.equal(left(), 7500);
});

test('a settled hold is billed once, and an overrun is recorded', () => {
  const { reserve, left, port, ledger, t } = start();
  reserve('task:1', 1000);
  port.settle('task:1', 400);
  port.settle('task:1', 400);
  assert.equal(left(), 9600);
  assert.throws(() => port.settle('task:1', 401), { code: 'SETTLEMENT_CONFLICT' });
  reserve('task:2', 9600);
  port.settle('task:2', 9700);
  assert.equal(ledger.account(t.id).overrun, true);
  assert.deepEqual(reserve('task:3', 0), { ok: false, code: 'BUDGET_EXCEEDED' });
});

test('metered work replaces its hold in one step, so the money is never held twice or lost', () => {
  const { reserve, left, port, ledger, t } = start();
  assert.deepEqual(reserve('request:1', 9000), { ok: true });
  const price = ledger.reserve(requestOf(t, { holdKey: 'request:1' })).reservation;
  assert.ok(price.reservedMicros <= 9000);
  assert.equal(left(), 10_000 - price.reservedMicros);
  assert.throws(() => ledger.reserve(requestOf(t, { idempotencyKey: 'op:generate:0002', holdKey: 'request:1' })), { code: 'RESERVATION_STATE' });
  port.settle('request:1', 0);
  assert.throws(() => port.settle('request:1', 5), { code: 'SETTLEMENT_CONFLICT' });
  ledger.start(price.id);
  assert.equal(ledger.settle(price.id, settlement()).status, 'settled');
});

test('work that costs more than the authorized hold is refused and the hold survives', () => {
  const { reserve, left, ledger, t } = start();
  reserve('request:1', 10);
  assert.throws(() => ledger.reserve(requestOf(t, { holdKey: 'request:1' })), { code: 'BUDGET_EXCEEDED' });
  assert.throws(() => ledger.reserve(requestOf(t, { holdKey: 'request:other' })), { code: 'RESERVATION_STATE' });
  assert.equal(left(), 9990);
});

test('recovery leaves holds to their owner, and a hold cannot be disguised as metered work', () => {
  const { reserve, ledger, clock, t } = start();
  reserve('task:1', 1000);
  clock.advance(3_600_000);
  assert.deepEqual(ledger.recover(), { released: [], unresolved: [] });
  const [hold] = ledger.attempts([t.id]);
  assert.throws(() => ledger.settle(hold!.id, settlement()), { code: 'RESERVATION_STATE' });
  assert.throws(() => ledger.release(hold!.id), { code: 'RESERVATION_STATE' });
  assert.throws(() => ledger.reserve(requestOf(t, { operation: 'hold' })), { code: 'QUANTITY_INVALID' });
  assert.throws(() => ledger.close(t.id), { code: 'ACCOUNT_BUSY' });
  assert.equal(ledger.verify().events, 3);
});

test('a repeated hold is refused after the approval was revoked', () => {
  let approved = true;
  const { ledger } = newLedger({ isAuthentic: () => approved });
  const request = { key: 'twice', taskId: opened(ledger).id, currency: 'USD', micros: 100 };
  const port = budgetPort(ledger);
  assert.deepEqual([port.reserve(request), port.reserve(request)], [{ ok: true }, { ok: true }]);
  approved = false;
  assert.deepEqual(port.reserve(request), { ok: false, code: 'AUTHORIZATION_REFUSED' });
});

test('a hold that became a reservation is one attempt in the cost report', () => {
  const { ledger } = newLedger();
  const t = opened(ledger);
  ledger.hold({ key: 'one', taskId: t.id, currency: 'USD', micros: 5_000 });
  const { reservation } = ledger.reserve(requestOf(t, { holdKey: 'one' }));
  ledger.start(reservation.id);
  ledger.settle(reservation.id, settlement());
  const u = unitEconomics({ project: PROJECT, currency: 'USD', tasks: [{ taskId: t.id, outcome: 'abandoned', review: null, elapsedMs: null }], attempts: ledger.attempts([t.id]), notApplicable: {} });
  assert.deepEqual([u.attempts, u.coverage.started], [1, 1]);
  assert.equal(u.releasedMicros, reservation.reservedMicros - u.billedMicros);
});
