import { AxalError } from '#shared';
import type { BudgetLedger } from './ledger.ts';

/** The budget interface that the planner (#14) and the policy engine (#4) declare for themselves. */
export interface BudgetPort {
  reserve(request: { key: string; taskId: string; currency: string; micros: number }): { ok: true } | { ok: false; code: string };
  settle(key: string, billedMicros: number | null): void;
}

/**
 * Money holds for callers that know an amount but no meters. One piece of work must have one hold:
 * pass its key as `holdKey` when metered work takes over, and attach this port to one layer only.
 */
export const budgetPort = (ledger: BudgetLedger): BudgetPort => ({
  reserve(request) {
    try { ledger.hold(request); return { ok: true }; } catch (error) {
      if (error instanceof AxalError) return { ok: false, code: error.code };
      throw error;
    }
  },
  settle(key, billedMicros) { ledger.settleHold(key, billedMicros); },
});
