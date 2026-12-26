/** Fits the planner to the policy engine (#4) and the budget ledger (#12). Only shapes, so neither is imported. */
import type { BudgetGate, PlannerEngine } from './engine.ts';

/** For the policy engine: whether this principal holds the current lease of the task and may write there. */
export const fencePort = (planner: Pick<PlannerEngine, 'writeRefusal' | 'leaseRefusal'>) => ({
  refusal: ({ resource, ...use }: { taskId: string; actorId: string; fence: number; resource: { type: string; id: string } }): string | null =>
    resource.type === 'path' ? planner.writeRefusal({ ...use, path: resource.id }) : planner.leaseRefusal(use),
});

type Account = { currency: string; closed: boolean; overrun: boolean; available: { costMicros: number } };
/** Reads the account of the step. Someone must open it first, with a budget decision for that task. */
export const accountGate = (accountOf: (taskId: string) => Account | null | undefined): BudgetGate => ({
  refusal({ taskId, currency, micros }) {
    const a = accountOf(taskId);
    if (!a) return 'ACCOUNT_MISSING';
    if (a.closed) return 'ACCOUNT_CLOSED';
    if (a.currency !== currency) return 'CURRENCY_MISMATCH';
    return a.overrun || a.available.costMicros < micros ? 'BUDGET_EXCEEDED' : null;
  },
});
