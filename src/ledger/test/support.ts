import { deriveId, digestOf, linkTo, ManualClock, openDatabase, type Clock, type Database, type Decision, type Task } from '#shared';
import { decision, POLICY, PROJECT, T1, task } from '#test-support/records';
import { BudgetLedger, type LedgerOptions, type RateCard, type ReserveRequest } from '../index.ts';

/** Synthetic prices, chosen to make rounding visible. They describe no real provider or machine. */
export const CARD: RateCard = {
  id: 'synthetic-local', version: 1, currency: 'USD', validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-01-31T00:00:00.000Z', maxInputTokens: 32_768,
  source: 'synthetic fixture', evidenceDigest: digestOf('synthetic fixture'),
  rates: { input_tokens: { micros: 100_000, per: 1_000_000 }, cached_input_tokens: { micros: 10_000, per: 1_000_000 }, output_tokens: { micros: 1_000_000, per: 1_000_000 }, hardware_ms: { micros: 1, per: 1000 }, review_ms: { micros: 60_000_000, per: 3_600_000 } },
};
export const taskOf = (name: string, over: { maxCostMicros?: number; parent?: string; maxAttempts?: number; maxOutputTokens?: number; maxInputTokens?: number; maxWallMs?: number } = {}): Task =>
  task({ taskId: deriveId('task', name), idempotencyKey: `ledger:${name}:0001`, parentTaskId: over.parent ?? null, budget: { currency: 'USD', maxCostMicros: over.maxCostMicros ?? 10_000, maxInputTokens: over.maxInputTokens ?? 100_000, maxOutputTokens: over.maxOutputTokens ?? 20_000, maxWallMs: over.maxWallMs ?? 600_000, maxAttempts: over.maxAttempts ?? 3 } });
export const approve = (t: Task, over: Parameters<typeof decision>[0] = {}): Decision =>
  decision({ taskId: t.id, id: deriveId('dec', t.id, over), decisionType: 'budget', subject: linkTo('subject', t), actions: ['budget.reserve'], ...over });
export const requestOf = (t: Task, over: Partial<ReserveRequest> = {}): ReserveRequest => ({
  taskId: t.id, operation: 'model.generate', idempotencyKey: 'op:generate:0001', attempt: 1, inputDigest: digestOf('prompt'), model: 'synthetic', payer: 'imputed',
  rateCard: { id: CARD.id, version: 1 }, ceiling: { input_tokens: 1000, output_tokens: 1000, hardware_ms: 10_000 }, wallMs: 10_000, ...over,
});
export const settlement = (over = {}) => ({ usage: { input_tokens: 900, output_tokens: 500, hardware_ms: 5000 }, wallMs: 5000, outcome: 'succeeded' as const, evidenceDigest: digestOf('receipt'), ...over });

export function newLedger(over: Partial<LedgerOptions> & { path?: string; clock?: Clock } = {}): { ledger: BudgetLedger; db: Database; clock: ManualClock } {
  const clock = (over.clock ?? new ManualClock(T1)) as ManualClock;
  const db = openDatabase(over.path ?? ':memory:', { clock });
  const ledger = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true, ...over });
  ledger.addRateCard(CARD);
  return { ledger, db, clock };
}
export function opened(ledger: BudgetLedger, name = 'root', over: Parameters<typeof taskOf>[1] = {}, maxCalls = 20): Task {
  const t = taskOf(name, over);
  ledger.open({ task: t, decision: approve(t), maxCalls });
  return t;
}
