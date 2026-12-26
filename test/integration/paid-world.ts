/** Tools that cost 5 micros, the real broker, policy engine and ledger, over one database. */
import { linkTo, nowUtc, type Database, type ManualClock } from '#shared';
import { decision, POLICY, PROJECT, task } from '#test-support/records';
import { TASK_ID } from '../../security/testing.ts';
import { BudgetLedger, budgetPort } from '../../src/ledger/index.ts';
import { ToolWorld } from '../../src/tools/testing.ts';

export type CrashPoint = 'authorized' | 'listing' | 'sent' | 'settling' | 'answered';
export function paidWorld(open: (clock: ManualClock) => Database, clock: ManualClock) {
  const t = new ToolWorld((x) => ({ ...x, cost: { currency: 'USD', micros: 5 } }), open(clock));
  const { db } = t.world;
  const ledger = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock: t.world.clock, isAuthentic: () => true });
  const paidBy = task({ id: TASK_ID, taskId: TASK_ID, createdAt: nowUtc(clock), budget: { ...task().budget, maxCostMicros: 1000 } });
  ledger.open({ task: paidBy, maxCalls: 10, decision: decision({ taskId: TASK_ID, decisionType: 'budget', subject: linkTo('subject', paidBy), actions: ['budget.reserve'] }) });
  const budget = Object.assign(t.world.budget, budgetPort(ledger));
  return { t, ledger, budget };
}
