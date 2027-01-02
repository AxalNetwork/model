import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, ManualClock, nowUtc } from '#shared';
import { actor, POLICY, PROJECT } from '#test-support/records';
import { BudgetLedger, type ProgrammeTerms } from '../index.ts';
import { newLedger, opened, requestOf, settlement } from './support.ts';

const operator = actor('human', 'operator-1');
const ceiling = { input_tokens: 600, output_tokens: 0 };
const terms = (startsAt: string, endsAt: string, over: Partial<ProgrammeTerms> = {}): ProgrammeTerms => ({
  revision: 1, currency: 'USD', startsAt, endsAt, maxMicros: 100, policyVersion: POLICY, ...over,
});

test('one cap counts holds, descendants and retries across roots', () => {
  const { ledger, clock } = newLedger({ programmeRequired: true });
  const first = opened(ledger, 'first');
  const child = opened(ledger, 'child', { parent: first.id, maxCostMicros: 100, maxInputTokens: 1000, maxOutputTokens: 10, maxWallMs: 2000 }, 3);
  const second = opened(ledger, 'second');
  assert.throws(() => ledger.hold({ taskId: second.id, key: 'before', micros: 1, currency: 'USD' }), { code: 'PROGRAMME_UNAVAILABLE' });
  const policy = terms(nowUtc(clock), '2027-01-01T00:00:00.000Z');
  ledger.configureProgramme(policy);
  ledger.configureProgramme(policy);
  const hold = ledger.hold({ taskId: child.id, key: 'bounded', micros: 70, currency: 'USD' });
  const r = ledger.reserve(requestOf(child, { holdKey: 'bounded', ceiling, wallMs: 100 }));
  assert.equal(ledger.reservation(hold.id).replacedBy, r.reservation.id);
  assert.deepEqual([ledger.programme()?.pendingMicros, ledger.programme()?.unusedMicros], [60, 40]);
  assert.throws(() => ledger.reserve(requestOf(second, { ceiling })), { code: 'PROGRAMME_EXCEEDED' });
  ledger.start(r.reservation.id);
  const failed = settlement({ usage: { input_tokens: 400, output_tokens: 0 }, wallMs: 100, outcome: 'failed' });
  ledger.settle(r.reservation.id, failed);
  assert.equal(ledger.settle(r.reservation.id, failed).status, 'duplicate');
  ledger.reserve(requestOf(child, { attempt: 2, ceiling, wallMs: 100 }));
  const report = ledger.programme()!;
  assert.deepEqual([report.billedMicros, report.pendingMicros, report.unusedMicros, report.attempts, report.retries], [40, 60, 0, 2, 1]);
  ledger.verify();
});

test('a restart and period rollover preserve unknown charges; a late receipt records the overage', () => {
  const { ledger, clock, db } = newLedger();
  const t = opened(ledger);
  const ends = new Date(clock.nowMs() + 10_000).toISOString();
  ledger.configureProgramme(terms(nowUtc(clock), ends));
  const r = ledger.start(ledger.reserve(requestOf(t, { ceiling })).reservation.id);
  ledger.markUnknown(r.id, 'lost', digestOf('lost'));
  clock.advance(10_000);
  const reopened = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true });
  assert.throws(() => reopened.reserve(requestOf(t, { idempotencyKey: 'op:after:0001', ceiling })), { code: 'PROGRAMME_UNAVAILABLE' });
  reopened.configureProgramme(terms(ends, '2027-01-01T00:00:00.000Z', { revision: 2 }));
  assert.deepEqual([reopened.programme()?.unresolvedMicros, reopened.programme()?.unusedMicros], [60, 40]);
  assert.throws(() => reopened.reserve(requestOf(t, { idempotencyKey: 'op:after:0001', ceiling })), { code: 'PROGRAMME_EXCEEDED' });
  reopened.reconcile(r.id, operator, { result: 'charged', micros: 120 }, digestOf('late receipt'));
  assert.deepEqual([reopened.programme()?.billedMicros, reopened.programme()?.providerOverageMicros, reopened.programme()?.unusedMicros], [120, 60, 0]);
  assert.throws(() => reopened.hold({ taskId: t.id, key: 'free', currency: 'USD', micros: 0 }), { code: 'PROGRAMME_EXCEEDED' });
});

test('stale policy, revision replay, rollback, and currency mismatch fail closed at admission', () => {
  const { ledger, clock, db } = newLedger();
  const t = opened(ledger);
  const terms_ = terms(nowUtc(clock), '2027-01-01T00:00:00.000Z');
  ledger.configureProgramme(terms_);
  const r = ledger.reserve(requestOf(t, { ceiling })).reservation;
  clock.advance(100);
  ledger.configureProgramme({ ...terms_, revision: 2 });
  assert.throws(() => ledger.configureProgramme(terms_), { code: 'PROGRAMME_UNAVAILABLE' });
  const stale = new BudgetLedger(db, { project: PROJECT, policyVersion: 'policy-other', clock, isAuthentic: () => true });
  assert.equal(stale.programme()?.active, false);
  assert.throws(() => ledger.hold({ taskId: t.id, key: 'wrong', currency: 'EUR', micros: 0 }), { code: 'CURRENCY_MISMATCH' });
  const rolledBack = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock: new ManualClock(new Date(clock.nowMs() - 50).toISOString()), isAuthentic: () => true });
  assert.throws(() => rolledBack.start(r.id), { code: 'PROGRAMME_UNAVAILABLE' });
  assert.equal(ledger.reservation(r.id).startedAt, null);
  // Settlement and recovery remain usable even when new effects are stopped.
  rolledBack.release(r.id);
});
