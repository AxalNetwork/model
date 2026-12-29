import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { actor, POLICY, PROJECT, T1 } from '#test-support/records';
import { BudgetLedger, type Reservation } from '../index.ts';
import { approve, CARD, newLedger, opened, requestOf, settlement, taskOf } from './support.ts';

// 1000 input at 0.1 + 1000 output at 1 + 10 s of hardware = 100 + 1000 + 10
const HELD = 1110;
const EVIDENCE = digestOf('evidence');
const running = (l: BudgetLedger, r: Parameters<typeof l.reserve>[0]): Reservation => l.start(l.reserve(r).reservation.id);

test('reserve holds the worst case, settle bills the real usage and returns the rest', () => {
  const { ledger } = newLedger();
  const t = opened(ledger);
  const { reservation, status } = ledger.reserve(requestOf(t));
  assert.deepEqual([status, reservation.reservedMicros], ['created', HELD]);
  assert.equal(ledger.account(t.id).available.costMicros, 10_000 - HELD);
  assert.deepEqual(ledger.costOf(reservation.id), { currency: 'USD', state: 'reserved', reservedMicros: HELD, billedMicros: null });
  ledger.start(reservation.id);
  assert.equal(ledger.settle(reservation.id, settlement()).reservation.billedMicros, 90 + 500 + 5);
  const a = ledger.account(t.id);
  assert.deepEqual([a.used, a.reserved.costMicros], [{ costMicros: 595, inputTokens: 900, outputTokens: 500, wallMs: 5000, calls: 1 }, 0]);
  assert.equal(ledger.verify().events, 4);
});

test('a duplicate settlement changes nothing and a different one is refused', () => {
  const { ledger } = newLedger();
  const t = opened(ledger);
  const { id } = running(ledger, requestOf(t));
  ledger.settle(id, settlement());
  const head = ledger.verify().head;
  assert.equal(ledger.settle(id, settlement()).status, 'duplicate');
  assert.equal(ledger.verify().head, head);
  assert.throws(() => ledger.settle(id, settlement({ wallMs: 1 })), { code: 'SETTLEMENT_CONFLICT' });
});

test('a repeated reservation is the same reservation, and only one worker can start it', () => {
  const { ledger } = newLedger();
  const t = opened(ledger);
  const { id } = running(ledger, requestOf(t));
  assert.deepEqual([ledger.reserve(requestOf(t)).status, ledger.reserve(requestOf(t)).reservation.id], ['existing', id]);
  assert.throws(() => ledger.start(id), { code: 'ALREADY_STARTED' });
  assert.throws(() => ledger.reserve(requestOf(t, { inputDigest: digestOf('other') })), { code: 'INTENT_CHANGED' });
  assert.throws(() => ledger.reserve(requestOf(t, { attempt: 2, model: 'other' })), { code: 'INTENT_CHANGED' });
  assert.throws(() => ledger.reserve(requestOf(t, { wallMs: 9 })), { code: 'INTENT_CHANGED' });
});

test('every dimension of the budget is a hard limit', () => {
  const { ledger } = newLedger();
  const t = opened(ledger, 'root', {}, 1);
  const op = (n: number, over = {}) => requestOf(t, { idempotencyKey: `op:limit:000${n}`, ...over });
  const refused = (over: object, message: RegExp) => assert.throws(() => ledger.reserve(op(1, over)), (e: any) => e.code === 'BUDGET_EXCEEDED' && message.test(e.message));
  refused({ ceiling: { output_tokens: 10_001 } }, /costMicros/);
  refused({ ceiling: { output_tokens: 20_001 } }, /costMicros|outputTokens/);
  refused({ wallMs: 600_001 }, /wallMs/);
  ledger.reserve(op(1));
  assert.throws(() => ledger.reserve(op(2, { ceiling: { input_tokens: 0 } })), /calls/);
});

test('missing, expired, foreign and out-of-range prices refuse instead of costing zero', () => {
  const { ledger, clock } = newLedger();
  const t = opened(ledger);
  const reserve = (over: object) => () => ledger.reserve(requestOf(t, over));
  assert.throws(reserve({ rateCard: { id: 'absent', version: 1 } }), { code: 'RATE_MISSING' });
  assert.throws(reserve({ ceiling: { energy_mwh: 5 } }), { code: 'RATE_MISSING' });
  assert.throws(reserve({ ceiling: { input_tokens: 32_769 } }), { code: 'RATE_OUT_OF_RANGE' });
  assert.throws(reserve({ ceiling: {} }), { code: 'QUANTITY_INVALID' });
  assert.throws(reserve({ ceiling: { input_tokens: null as never } }), { code: 'QUANTITY_INVALID' });
  assert.throws(reserve({ ceiling: { input_tokens: 1.5 } }), { code: 'QUANTITY_INVALID' });
  assert.throws(reserve({ payer: 'customer' as never }), { code: 'QUANTITY_INVALID' });
  ledger.addRateCard({ ...CARD, version: 2, currency: 'EUR' });
  assert.throws(reserve({ rateCard: { id: CARD.id, version: 2 } }), { code: 'CURRENCY_MISMATCH' });
  ledger.addRateCard({ ...CARD, version: 3, validUntil: '2026-12-24T14:00:00.000Z' });
  clock.advance(3_600_000);
  assert.throws(reserve({ rateCard: { id: CARD.id, version: 3 } }), { code: 'RATE_EXPIRED' });
  assert.throws(() => ledger.addRateCard({ ...CARD, source: 'edited' }), { code: 'RATE_CARD_CONFLICT' });
  assert.throws(() => ledger.addRateCard({ ...CARD, version: 4, rates: { input_tokens: { micros: 0.5, per: 1 } } }), { code: 'RATE_CARD_INVALID' });
});

test('unknown usage keeps the full amount held, blocks a retry and is never zero', () => {
  for (const usage of [{ input_tokens: 900, output_tokens: null, hardware_ms: 5 }, { input_tokens: 900, hardware_ms: 5 }, { ...settlement().usage, energy_mwh: 4 }]) {
    const { ledger } = newLedger();
    const t = opened(ledger);
    const { id } = running(ledger, requestOf(t));
    const r = ledger.settle(id, settlement({ usage })).reservation;
    assert.deepEqual([r.state, r.billedMicros, ledger.account(t.id).unresolvedMicros], ['unresolved', null, HELD]);
    assert.deepEqual([ledger.account(t.id).available.costMicros, ledger.account(t.id).available.calls], [10_000 - HELD, 19]);
    assert.equal(ledger.costOf(id).billedMicros, null);
    assert.throws(() => ledger.reserve(requestOf(t, { attempt: 2 })), { code: 'ATTEMPT_BLOCKED' });
    assert.throws(() => ledger.release(id), { code: 'RESERVATION_STATE' });
    assert.throws(() => ledger.close(t.id), { code: 'ACCOUNT_BUSY' });
  }
});

test('reconciliation needs evidence and somebody other than an agent', () => {
  const { ledger } = newLedger();
  const t = opened(ledger);
  const { id } = running(ledger, requestOf(t));
  assert.throws(() => ledger.reconcile(id, actor('human', 'operator-1'), { result: 'not_charged' }, EVIDENCE), { code: 'RESERVATION_STATE' });
  ledger.markUnknown(id, 'PROVIDER_TIMEOUT', EVIDENCE);
  assert.throws(() => ledger.reconcile(id, actor('agent', 'worker-1'), { result: 'not_charged' }, EVIDENCE), { code: 'AUTHORIZATION_REFUSED' });
  assert.throws(() => ledger.reconcile(id, actor('human', 'operator-1'), { result: 'not_charged' }, 'none' as never), { code: 'QUANTITY_INVALID' });
  ledger.reconcile(id, actor('human', 'operator-1'), { result: 'not_charged' }, EVIDENCE);
  assert.equal(ledger.account(t.id).available.costMicros, 10_000);
  const second = running(ledger, requestOf(t, { attempt: 2 }));
  ledger.markUnknown(second.id, 'PROVIDER_TIMEOUT', EVIDENCE);
  ledger.reconcile(second.id, actor('human', 'operator-1'), { result: 'charged', micros: 700 }, EVIDENCE);
  const { used } = ledger.account(t.id);
  // Only the amount is known, so the token ceilings stay consumed.
  assert.deepEqual([used.costMicros, used.outputTokens], [700, 1000]);
  assert.throws(() => ledger.settle(second.id, settlement()), { code: 'SETTLEMENT_CONFLICT' });
});

test('a charge that arrives after "not charged" is recorded, not dropped', () => {
  const { ledger } = newLedger();
  const t = opened(ledger);
  const { id } = running(ledger, requestOf(t));
  ledger.markUnknown(id, 'PROVIDER_TIMEOUT', EVIDENCE);
  ledger.reconcile(id, actor('human', 'operator-1'), { result: 'not_charged' }, EVIDENCE);
  assert.equal(ledger.settle(id, settlement()).reservation.billedMicros, 595);
  assert.equal(ledger.account(t.id).used.costMicros, 595);
});

test('a charge above its reservation is recorded in full and stops the task', () => {
  const { ledger } = newLedger();
  const t = opened(ledger, 'root', { maxCostMicros: HELD });
  const { id } = running(ledger, requestOf(t));
  ledger.settle(id, settlement({ usage: { input_tokens: 900, output_tokens: 5000, hardware_ms: 5000 } }));
  const a = ledger.account(t.id);
  assert.deepEqual([a.used.costMicros, a.overrun], [5095, true]);
  assert.throws(() => ledger.reserve(requestOf(t, { idempotencyKey: 'op:next:0001', ceiling: { input_tokens: 0 } })), { code: 'BUDGET_EXCEEDED' });
});

test('retries are consecutive, limited and stop after success', () => {
  const { ledger } = newLedger();
  const t = opened(ledger, 'root', { maxAttempts: 2 });
  assert.throws(() => ledger.reserve(requestOf(t, { attempt: 2 })), { code: 'ATTEMPT_BLOCKED' });
  ledger.settle(running(ledger, requestOf(t)).id, settlement({ outcome: 'failed' }));
  const second = running(ledger, requestOf(t, { attempt: 2 }));
  assert.throws(() => ledger.reserve(requestOf(t, { attempt: 3 })), { code: 'ATTEMPTS_EXHAUSTED' });
  ledger.settle(second.id, settlement());
  const other = requestOf(t, { idempotencyKey: 'op:other:0001' });
  ledger.settle(running(ledger, other).id, settlement());
  assert.throws(() => ledger.reserve({ ...other, attempt: 2 }), /already succeeded/);
});

test('child budgets are carved out of the parent and return only what they did not use', () => {
  const { ledger } = newLedger();
  const parent = opened(ledger, 'parent', { maxOutputTokens: 60_000 });
  const child = (name: string, maxCostMicros: number, calls = 5) => { const t = taskOf(name, { parent: parent.id, maxCostMicros }); return { t, open: () => ledger.open({ task: t, decision: approve(t), maxCalls: calls }) }; };
  const a = child('child-a', 6000);
  a.open();
  assert.equal(ledger.account(parent.id).available.costMicros, 4000);
  assert.throws(child('child-b', 4001).open, /costMicros: needs 4001, 4000 available/);
  assert.throws(() => ledger.close(parent.id), { code: 'ACCOUNT_BUSY' });
  ledger.settle(running(ledger, requestOf(a.t)).id, settlement());
  ledger.close(a.t.id);
  assert.deepEqual([ledger.account(parent.id).used.costMicros, ledger.account(parent.id).allocatedToChildren.costMicros], [595, 0]);
  assert.throws(() => ledger.reserve(requestOf(a.t, { idempotencyKey: 'op:late:0001' })), { code: 'ACCOUNT_CLOSED' });
  assert.throws(() => ledger.open({ task: taskOf('orphan', { parent: 'task_missing00' }), decision: approve(taskOf('orphan', { parent: 'task_missing00' })), maxCalls: 1 }), { code: 'ACCOUNT_MISSING' });
});

test('authority is checked at opening, reservation and start, for the task and its ancestors', () => {
  const revoked = new Set<string>();
  const { ledger, clock } = newLedger({ isAuthentic: (d) => !revoked.has(d.taskId) });
  const t = taskOf('auth');
  const open = (d: ReturnType<typeof approve>) => () => ledger.open({ task: t, decision: d, maxCalls: 5 });
  assert.throws(open(approve(t, { decisionType: 'task_authorization' })), { code: 'AUTHORIZATION_REFUSED' });
  assert.throws(open(approve(t, { actions: ['task.run'] })), /ACTION_NOT_GRANTED/);
  assert.throws(open(approve(taskOf('other'))), /SCOPE_MISMATCH/);
  assert.throws(open(approve(t, { expiresAt: T1 })), /EXPIRED/);
  open(approve(t, { expiresAt: '2026-12-24T14:00:00.000Z' }))();
  const held = ledger.reserve(requestOf(t)).reservation;
  clock.advance(3_600_000);
  assert.throws(() => ledger.start(held.id), /EXPIRED/);
  ledger.renew(t.id, approve(t, { expiresAt: '2026-12-25T14:00:00.000Z' }));
  ledger.start(held.id);
  const parent = opened(ledger, 'auth-parent', { maxOutputTokens: 60_000 });
  const kid = taskOf('auth-kid', { parent: parent.id, maxCostMicros: 5000 });
  ledger.open({ task: kid, decision: approve(kid), maxCalls: 5 });
  const childHold = ledger.reserve(requestOf(kid)).reservation;
  revoked.add(parent.id);
  assert.throws(() => ledger.start(childHold.id), { code: 'AUTHORIZATION_REFUSED' });
  const broken = newLedger({ isAuthentic: () => { throw new Error('identity service down'); } }).ledger;
  assert.throws(() => broken.open({ task: t, decision: approve(t), maxCalls: 1 }), { code: 'AUTHORIZATION_REFUSED' });
});

test('a changed event or a removed event is detected', () => {
  const { ledger, db } = newLedger();
  const t = opened(ledger);
  ledger.settle(running(ledger, requestOf(t)).id, settlement());
  assert.throws(() => db.run('DELETE FROM ledger_events'), /append-only/);
  assert.throws(() => db.run("UPDATE ledger_events SET body = '{}'"), /append-only/);
  db.run('DROP TRIGGER ledger_events_no_update');
  db.run('DROP TRIGGER ledger_events_no_delete');
  db.run(`UPDATE ledger_events SET body = replace(body, '"micros":595', '"micros":0') WHERE type = 'settled'`);
  assert.throws(() => ledger.verify(), { code: 'LEDGER_TAMPERED' });
  assert.throws(() => ledger.account(t.id), { code: 'LEDGER_TAMPERED' });
});

test('a row that was read before is found again when any column of it changes', () => {
  const { ledger, db } = newLedger(), t = opened(ledger); ledger.settle(running(ledger, requestOf(t)).id, settlement()); const right = ledger.account(t.id);
  db.run('DROP TRIGGER ledger_events_no_update');
  const row = db.get("SELECT * FROM ledger_events WHERE type = 'started'")!, seq = Number(row['seq']);
  const others = { seq: 99, reservation_id: 'rsv_other', type: 'released', at: '2026-12-01T00:00:00.000Z', body: '{"x":1}', previous: digestOf('x'), digest: digestOf('y') };
  for (const [column, value] of Object.entries(others)) {
    db.run(`UPDATE ledger_events SET ${column} = ? WHERE seq = ?`, [value, seq]); assert.throws(() => ledger.account(t.id), { code: 'LEDGER_TAMPERED' }, column);
    assert.throws(() => ledger.reserve(requestOf(t, { idempotencyKey: 'op:later:0001' })), { code: 'LEDGER_TAMPERED' }, column);
    db.run(`UPDATE ledger_events SET ${column} = ? WHERE seq = ?`, [row[column]!, column === 'seq' ? 99 : seq]); assert.deepEqual(ledger.account(t.id), right, column);
  }
});

test('what a transaction took back is not remembered', () => {
  const { ledger, db } = newLedger(), t = opened(ledger); const before = ledger.account(t.id);
  assert.throws(() => db.transaction(() => { running(ledger, requestOf(t)); throw new Error('taken back'); }), /taken back/); assert.deepEqual(ledger.account(t.id), before);
  // The next events get the same numbers as the ones that are gone.
  const r = running(ledger, requestOf(t, { idempotencyKey: 'op:other:0001' })); ledger.settle(r.id, settlement());
  assert.deepEqual([ledger.attempts([t.id]).map((x) => x.idempotencyKey), ledger.account(t.id).used.costMicros, ledger.verify().events], [['op:other:0001'], 595, 4]);
});

test('recovery releases what never started and never repeats what did', () => {
  const { ledger, clock } = newLedger();
  const t = opened(ledger);
  const idle = ledger.reserve(requestOf(t, { idempotencyKey: 'op:idle:0001' })).reservation.id;
  const lost = running(ledger, requestOf(t)).id;
  assert.deepEqual(ledger.recover(), { released: [], unresolved: [] });
  clock.advance(600_000);
  assert.deepEqual(ledger.recover(), { released: [idle], unresolved: [lost] });
  assert.deepEqual(ledger.recover(), { released: [], unresolved: [] });
  assert.throws(() => ledger.start(idle), { code: 'RESERVATION_STATE' });
  // The lost receipt turns up.
  assert.equal(ledger.settle(lost, settlement()).status, 'settled');
});

test('one ledger does not see the tasks of another project', () => {
  const { ledger, db, clock } = newLedger();
  const t = opened(ledger);
  const { id } = running(ledger, requestOf(t));
  const other = new BudgetLedger(db, { project: 'other-project', policyVersion: POLICY, clock, isAuthentic: () => true });
  assert.throws(() => other.account(t.id), { code: 'ACCOUNT_MISSING' });
  assert.throws(() => other.settle(id, settlement()), { code: 'RESERVATION_MISSING' });
  assert.equal(PROJECT, t.project);
});

test('a random mix of operations never overspends and always replays to the same balance', () => {
  let step = 0;
  const random = (n: number): number => Number.parseInt(digestOf(['random mix', step += 1]).slice(7, 19), 16) % n;
  const { ledger, clock } = newLedger();
  const t = opened(ledger, 'random', { maxCostMicros: 12_000, maxAttempts: 10 }, 60);
  const ids: string[] = [];
  let refusals = 0;
  const seen = new Set<string>();
  for (let i = 0; i < 400; i += 1) {
    clock.advance(1);
    const key = `op:random:${String(random(40)).padStart(4, '0')}`;
    const id = ids.length ? ids[Math.max(0, ids.length - 1 - random(6))]! : '';
    try {
      switch (random(6)) {
        case 0: case 1: ids.push(ledger.reserve(requestOf(t, { idempotencyKey: key, attempt: 1 + random(3), ceiling: { output_tokens: 1 + (key.length + Number(key.slice(-4))) * 20 }, wallMs: 100 })).reservation.id); break;
        case 2: ledger.start(id); break;
        case 3: ledger.settle(id, settlement({ usage: { output_tokens: random(4) ? random(20) : null }, wallMs: 1, outcome: random(2) ? 'failed' : 'succeeded' })); break;
        case 4: ledger.release(id); break;
        case 5: ledger.reconcile(id, actor('human', 'operator-1'), random(2) ? { result: 'charged', micros: random(20) } : { result: 'not_charged' }, EVIDENCE); break;
      }
    } catch (e) { if (typeof (e as { code?: unknown }).code !== 'string') throw e; refusals += 1; }
    const a = ledger.account(t.id);
    assert.ok(a.available.costMicros >= 0 && a.available.calls >= 0);
    for (const r of ledger.attempts([t.id])) seen.add(r.state);
    const billed = ledger.attempts([t.id]).reduce((n, r) => n + (r.billedMicros ?? (r.state === 'released' ? 0 : r.reservedMicros)), 0);
    assert.equal(a.limits.costMicros - a.available.costMicros, billed);
  }
  assert.ok(refusals > 0);
  assert.deepEqual([...seen].sort(), ['released', 'reserved', 'settled', 'unresolved']);
  assert.ok(ledger.verify().events > 40);
});

test('a parent counts what an overdrawn child really used, at every level and before it closes', () => {
  const { ledger } = newLedger();
  const root = opened(ledger, 'root', { maxCostMicros: 10_000 });
  const middle = opened(ledger, 'middle', { parent: root.id, maxCostMicros: 6_000, maxOutputTokens: 9_000 }, 10);
  const leaf = opened(ledger, 'leaf', { parent: middle.id, maxCostMicros: 5_000, maxOutputTokens: 9_000 }, 5);
  assert.equal(ledger.account(root.id).available.costMicros, 4_000);
  ledger.hold({ key: 'late', taskId: leaf.id, currency: 'USD', micros: 5_000 });
  ledger.settleHold('late', 9_000);
  assert.deepEqual([middle, root].map((t) => ledger.account(t.id).available.costMicros), [-3_000, 1_000]);
  assert.throws(() => ledger.hold({ key: 'more', taskId: root.id, currency: 'USD', micros: 1_001 }), { code: 'BUDGET_EXCEEDED' });
  ledger.close(leaf.id); ledger.close(middle.id);
  assert.equal(ledger.account(root.id).used.costMicros, 9_000);
});
