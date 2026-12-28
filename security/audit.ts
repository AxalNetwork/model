import { AxalError, canonicalize, digestOf, nowUtc, scanValue, type Clock, type Database, type Migration } from '#shared';
import { attest, attestationRefusal, type Directory, type Signer } from './principals.ts';
import type { Attestation } from './types.ts';

export type AuditType = 'authorization' | 'grant' | 'decision' | 'revocation' | 'tool' | 'sandbox' | 'handoff';
export type AuditEntry = {
  schemaVersion: '1.0.0'; kind: 'AuditEntry'; project: string; sequence: number; at: string; type: AuditType; body: Record<string, unknown>; previous: string | null; digest: string;
};
export type SignedEntry = { entry: AuditEntry; attestation: Attestation };

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'audit', sql: `
  CREATE TABLE security_audit (sequence INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, body TEXT NOT NULL, attestation TEXT NOT NULL) STRICT;
  CREATE TRIGGER security_audit_no_update BEFORE UPDATE ON security_audit BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
  CREATE TRIGGER security_audit_no_delete BEFORE DELETE ON security_audit BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
` }];

/**
 * Append-only log of verdicts. Each entry names the digest of the one before it and is signed by the
 * kernel key, so an edit, a gap or an inserted entry is visible. A cut tail is visible only to somebody
 * who kept an earlier `head()`. Bodies hold codes and digests, never arguments, content or credentials.
 */
export class AuditLog {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #signer: Signer;
  readonly project: string;
  constructor(options: { db: Database; clock: Clock; signer: Signer; project: string }) {
    this.#db = options.db; this.#clock = options.clock; this.#signer = options.signer; this.project = options.project;
    this.#db.migrate('security_audit', MIGRATIONS);
  }

  append(type: AuditType, body: Record<string, unknown>): SignedEntry {
    if (scanValue(body).length) throw new AxalError('AUDIT_UNSAFE', 'the entry contains data that must not be logged');
    return this.#db.transaction(() => {
      const last = this.head();
      const draft: Omit<AuditEntry, 'digest'> = { schemaVersion: '1.0.0', kind: 'AuditEntry', project: this.project, sequence: (last?.sequence ?? 0) + 1, at: nowUtc(this.#clock), type, body, previous: last?.digest ?? null };
      const entry: AuditEntry = { ...draft, digest: digestOf(draft) };
      const attestation = attest(this.#signer, { purpose: 'audit', project: this.project, digest: entry.digest }, this.#clock);
      this.#db.run('INSERT INTO security_audit VALUES (?, ?, ?, ?)', [entry.sequence, entry.digest, canonicalize(entry), canonicalize(attestation)]);
      return { entry, attestation };
    });
  }

  /** Keep this outside the database to detect a truncated log later. */
  head(): { sequence: number; digest: string } | null {
    const row = this.#db.get('SELECT sequence, digest FROM security_audit ORDER BY sequence DESC LIMIT 1');
    return row ? { sequence: Number(row['sequence']), digest: String(row['digest']) } : null;
  }

  entries(type?: AuditType): AuditEntry[] {
    return this.#db.all('SELECT body FROM security_audit ORDER BY sequence').map((r) => JSON.parse(String(r['body'])) as AuditEntry).filter((e) => !type || e.type === type);
  }

  /** Every problem found, empty when the chain is whole. */
  problems(directory: Directory, anchor?: { sequence: number; digest: string }): string[] {
    const found: string[] = [];
    let previous: string | null = null;
    let sequence = 0;
    let anchored = !anchor;
    for (const row of this.#db.all('SELECT * FROM security_audit ORDER BY sequence')) {
      sequence += 1;
      let signed: SignedEntry;
      try { signed = { entry: JSON.parse(String(row['body'])) as AuditEntry, attestation: JSON.parse(String(row['attestation'])) as Attestation }; if (signed.entry === null || typeof signed.entry !== 'object') throw new TypeError('no entry'); } catch { found.push(`${sequence}: unreadable`); previous = null; continue; }
      if (Number(row['sequence']) !== sequence || signed.entry.sequence !== sequence) found.push(`${sequence}: out of sequence`);
      if (signed.entry.previous !== previous) found.push(`${sequence}: does not follow the entry before it`);
      if (!isGenuineEntry(signed, directory, this.#signer.principalId)) found.push(`${sequence}: forged or changed`);
      if (anchor && anchor.sequence === sequence && anchor.digest === signed.entry.digest) anchored = true;
      previous = signed.entry.digest;
    }
    if (!anchored) found.push('the anchored entry is missing or changed');
    return found;
  }
}

/** Whether the kernel really wrote this entry. Use it before relying on a verdict somebody hands you. */
export function isGenuineEntry(signed: SignedEntry, directory: Directory, kernelId: string): boolean {
  const { digest, ...body } = signed.entry;
  try { if (digestOf(body) !== digest || signed.entry.project !== directory.project) return false; } catch { return false; }
  return attestationRefusal(signed.attestation, { directory, purpose: 'audit', digest, principalId: kernelId, nowMs: Number.MAX_SAFE_INTEGER, skewMs: 0, isRevoked: () => false }) === null;
}
