import { AxalError, digestOf, scanText, sha256, type Database, type Migration, type Sha256Digest } from '#shared';
import type { KeyObject } from 'node:crypto';
import { reconcile, type Reconciled, type SignedReceipt } from '../observations/index.ts';

const noChange = (table: string): string => ['UPDATE', 'DELETE'].map((verb) => `CREATE TRIGGER ${table}_no_${verb.toLowerCase()} BEFORE ${verb} ON ${table} BEGIN SELECT RAISE(ABORT, 'the evidence archive is append-only'); END;`).join('\n');
const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'evidence archive', sql: `
  CREATE TABLE cf_evidence_records (digest TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
  CREATE TABLE cf_evidence_receipts (digest TEXT PRIMARY KEY, body TEXT NOT NULL, key_id TEXT NOT NULL, signature TEXT NOT NULL) STRICT;
  ${noChange('cf_evidence_records')}
  ${noChange('cf_evidence_receipts')}
` }];

export type ArchiveLimits = { maxRecords: number; maxReceipts: number; /** Characters of one record or receipt. */ maxLength: number };
export const ARCHIVE_LIMITS: ArchiveLimits = { maxRecords: 50_000, maxReceipts: 5_000, maxLength: 1_000_000 };
export type Import = { records: readonly string[]; receipts?: readonly SignedReceipt[] };

/**
 * Keeps stored observations and their receipts exactly as they came (#218). Nothing that is worked out from them is
 * stored, so a later version, or an earlier one after a rollback, reads the same originals.
 */
export class EvidenceArchive {
  readonly #db: Database; readonly #limits: ArchiveLimits;
  constructor(at: { db: Database; limits?: Partial<ArchiveLimits> }) { this.#db = at.db; this.#limits = { ...ARCHIVE_LIMITS, ...at.limits }; this.#db.migrate('cloudflare_evidence', MIGRATIONS); }

  /** Everything or nothing. After a crash, the same import can simply run again. */
  import({ records, receipts = [] }: Import): { added: number; known: number } {
    for (const body of [...records, ...receipts.flatMap((r) => [r.text, r.keyId, r.signature])]) {
      if (body.length > this.#limits.maxLength) throw new AxalError('RECORD_TOO_LARGE', 'a stored record is longer than the limit');
      if (scanText(body).length > 0) throw new AxalError('PRIVATE_DATA', 'a stored record contains what looks like a secret or private data');
    }
    return this.#db.transaction(() => {
      let added = 0;
      for (const body of records) added += this.#db.run('INSERT INTO cf_evidence_records VALUES (?, ?) ON CONFLICT DO NOTHING', [sha256(body), body]).changes;
      for (const r of receipts) added += this.#db.run('INSERT INTO cf_evidence_receipts VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [digestOf({ text: r.text, keyId: r.keyId, signature: r.signature }), r.text, r.keyId, r.signature]).changes;
      const { records: n, receipts: m } = this.size();
      if (n > this.#limits.maxRecords || m > this.#limits.maxReceipts) throw new AxalError('ARCHIVE_FULL', 'the archive would grow above its limit, so nothing was added');
      return { added, known: records.length + receipts.length - added };
    });
  }
  size(): { records: number; receipts: number } { return { records: Number(this.#db.get('SELECT count(*) AS n FROM cf_evidence_records')?.['n']), receipts: Number(this.#db.get('SELECT count(*) AS n FROM cf_evidence_receipts')?.['n']) }; }
  /** The originals, checked against their digests. */
  originals(): { records: Map<Sha256Digest, string>; receipts: SignedReceipt[] } {
    const damaged = (): never => { throw new AxalError('ARCHIVE_DAMAGED', 'a stored record no longer has its digest'); }; const records = new Map<Sha256Digest, string>();
    for (const row of this.#db.all('SELECT digest, body FROM cf_evidence_records ORDER BY digest')) { const body = String(row['body']); const digest = sha256(body); if (digest !== row['digest']) damaged(); records.set(digest, body); }
    const receipts = this.#db.all('SELECT * FROM cf_evidence_receipts ORDER BY digest').map((row): SignedReceipt => { const r = { text: String(row['body']), keyId: String(row['key_id']), signature: String(row['signature']) }; return digestOf(r) === row['digest'] ? r : damaged(); });
    return { records, receipts };
  }
  /** What the originals mean today, worked out anew. */
  read(keys: ReadonlyMap<string, KeyObject>): Reconciled { const { records, receipts } = this.originals(); return reconcile([...records.values()], receipts, keys); }
}
