import { nowUtc, parseUtc, type Clock, type Database } from '#shared';

/** Only what this needs of the ledger (#12), the policy engine (#4) and the tool broker (#13). */
export type HoldSources = {
  /** The database that all three share. */
  db: Database; clock: Clock;
  ledger: { attempts(): readonly { idempotencyKey: string; rateCard: unknown; state: string; reservedAt: string }[]; settleHold(key: string, billedMicros: number | null): unknown };
  engine: { allowedRequest(requestId: string): { resource: { type: string } } | null };
  broker: { holdState(key: string): 'none' | 'open' | 'ended' };
};
export type HoldReport = {
  /** Nothing was sent or billed under these, so the money went back. */
  released: string[];
  /** Too recent, or an interrupted tool call: `ToolBroker.recover` decides that one. */
  waiting: string[];
  /** Nobody can say what these paid for. They stay held until a person looks. */
  unexplained: string[];
};

/**
 * Gives back money that a dead process held for work it never began. The ledger cannot do this alone,
 * because it does not know what a hold was for. A sandbox run is never billed. A model call replaces its
 * hold with a metered reservation before the model runs, so an open hold means that no model ran.
 *
 * Run it after `ToolBroker.recover`. It is safe while other processes work: a caller whose hold is
 * gone is refused before its effect. The grace period only spares slow callers that refusal.
 */
export function reconcileHolds(o: HoldSources, graceMs = 600_000): HoldReport {
  return o.db.transaction(() => {
    const report: HoldReport = { released: [], waiting: [], unexplained: [] };
    const now = parseUtc(nowUtc(o.clock));
    for (const { idempotencyKey: key, rateCard, state, reservedAt } of o.ledger.attempts()) {
      if (rateCard !== null || state !== 'reserved') continue;
      const type = o.engine.allowedRequest(key)?.resource.type;
      const tool = type === 'tool' ? o.broker.holdState(key) : null;
      const unused = tool === 'none' || type === 'model' || type === 'command' || type === 'snapshot' || type === 'path';
      if (tool === 'open' || (unused && now < parseUtc(reservedAt) + graceMs)) report.waiting.push(key);
      else if (unused) { o.ledger.settleHold(key, 0); report.released.push(key); } else report.unexplained.push(key);
    }
    return report;
  });
}
