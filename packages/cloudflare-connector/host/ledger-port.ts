import { AxalError, digestOf, type Clock } from '../contracts.ts';
import type { BudgetLedger } from '../../../src/ledger/index.ts';
import type { Admission, Admitted, BudgetPort, RequestOutcome } from '../architecture/types.ts';
import type { RequestQuota } from '../security/quota.ts';

export type LedgerBudgetOptions = {
  ledger: BudgetLedger; quota: RequestQuota;
  /** The task whose money pays. Take it from the grant, never from a caller. */
  taskId: string;
  /** A price list of the owner with a rate for `cloud_units`: one unit is one request. */
  rateCard: { id: string; version: number };
  /** `cash` when Cloudflare bills the requests, `imputed` for an internal price. */
  payer: 'cash' | 'imputed';
  clock: Clock;
  /** Longest time of one request, above the timeout of the connector. The ledger holds it until the result is known. */
  wallMs?: number;
};
export type LedgerBudget = BudgetPort & {
  /** After a crash. Marks what has no result as unknown in both books, and frees money only for a reservation that never started. */
  recover(graceMs?: number): { requestsUnknown: number; moneyReleased: number; moneyUnresolved: number };
};

/**
 * Two separate limits for each request that is about to be sent: a place in the request quota, and
 * money in the engineering ledger of #12. Both must agree first.
 *
 * It refuses a request without a known price: a missing, old or incomplete price list is an answer of
 * the ledger (`RATE_MISSING`, `RATE_EXPIRED`), and never a price of zero. A host that has no price uses
 * the quota alone, whose `money` says `unknown`.
 */
export function ledgerBudget(o: LedgerBudgetOptions): LedgerBudget {
  const { ledger, quota, taskId, rateCard, payer, clock, wallMs = 20_000 } = o;
  const started = new Map<string, { reservation: string; at: number }>();
  const evidence = (id: string, outcome: string) => digestOf(['cloudflare request', id, outcome]);

  /** Every request has a key of its own, so an unknown one before it does not block it and is not paid for by it. */
  function reserve(id: string, a: Admission): string {
    const { status, reservation } = ledger.reserve({
      taskId, operation: `cloudflare.${a.operationId}`, idempotencyKey: `cloudflare:${digestOf(id).slice(7)}`, attempt: 1,
      inputDigest: digestOf([a.project, a.accountId, a.environment, a.binding, a.operationDigest, a.inputDigest, a.page, a.attempt]), model: null, payer, rateCard, ceiling: { cloud_units: 1 }, wallMs,
    });
    // The same id twice means that somebody replaced the quota file. Its limits no longer hold.
    if (status !== 'created') throw new AxalError('ADMISSION_REUSED', 'the ledger already knows this request');
    try { ledger.start(reservation.id); } catch (error) { ledger.release(reservation.id); throw error; }
    return reservation.id;
  }

  return Object.freeze({
    money: 'reserved' as const,
    admit(a: Admission): Admitted {
      const place = quota.admit(a);
      if (!place.ok) return place;
      try {
        const at = clock.nowMs();
        started.set(place.id, { reservation: reserve(place.id, a), at });
        return place;
      } catch (error) {
        quota.settle(place.id, 'not_sent');
        if (error instanceof AxalError) return { ok: false, code: error.code };
        throw error;
      }
    },
    settle(id: string, outcome: RequestOutcome): void {
      const mine = started.get(id);
      if (!mine) throw new AxalError('RESERVATION_MISSING', 'this process did not admit the request');
      const { reservation, at } = mine;
      // The two books are separate, so a fault in one does not keep the other from its entry.
      let fault: unknown = null;
      try { quota.settle(id, outcome); } catch (error) { fault = error; }
      if (outcome === 'unknown') ledger.markUnknown(reservation, 'ANSWER_LOST', evidence(id, outcome));
      else ledger.settle(reservation, { usage: { cloud_units: outcome === 'answered' ? 1 : 0 }, wallMs: Math.max(0, clock.nowMs() - at), outcome: outcome === 'answered' ? 'succeeded' : 'cancelled', evidenceDigest: evidence(id, outcome) });
      started.delete(id);
      if (fault) throw fault;
    },
    recover(graceMs = 60_000) {
      const { released, unresolved } = ledger.recover(graceMs);
      return { requestsUnknown: quota.reconcile(wallMs + graceMs), moneyReleased: released.length, moneyUnresolved: unresolved.length };
    },
  });
}
