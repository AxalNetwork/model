import { IntakeError, digestOf, utcMs } from './canonical.ts';
import { USES, type Revocation } from './types.ts';

export type LedgerEntry = Revocation & { prev: string; digest: string };

/** Append only. Each entry carries the digest of the one before it, so a dropped or edited entry is detected. */
export function appendRevocation(ledger: readonly LedgerEntry[], r: Omit<Revocation, 'seq'>): LedgerEntry[] {
  verifyLedger(ledger);
  utcMs(r.at);
  if (!r.sourceKey || !r.reason || !r.actor) throw new IntakeError('revocation needs a source, a reason and an actor');
  if (r.uses !== 'all' && !r.uses.length) throw new IntakeError('revocation names no use');
  if (r.uses !== 'all' && r.uses.some((u) => !USES.includes(u))) throw new IntakeError('revocation names an unknown use');
  const prev = ledger.at(-1)?.digest ?? 'genesis';
  const body = { ...r, seq: ledger.length + 1, prev };
  return [...ledger, { ...body, digest: digestOf(body) }];
}

export function verifyLedger(ledger: readonly LedgerEntry[]): void {
  let prev = 'genesis';
  ledger.forEach((e, i) => {
    const { digest, ...body } = e;
    if (e.seq !== i + 1 || e.prev !== prev || digestOf(body) !== digest) throw new IntakeError(`revocation ledger is broken at entry ${i + 1}`);
    prev = digest;
  });
}

/** The point a reader has caught up to. A reader behind the current head must not serve. */
export const ledgerHead = (ledger: readonly LedgerEntry[]) => ({ seq: ledger.length, digest: ledger.at(-1)?.digest ?? 'genesis' });
