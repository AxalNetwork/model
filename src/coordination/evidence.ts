import { AxalError, canonicalize, nowUtc, sha256, toUtc, type Clock, type Database, type Migration } from '#shared';
import { claimNamespace } from './authority.ts';
import { assertMessage, sealMessage, type ArtifactReceipt, type EvidenceMetadata, type ObjectCreate, type RemoteConfig } from './contracts.ts';

/** A private bucket. `create` must fail when the key is taken; `delete` must fail while the object is locked. */
export interface ObjectPort {
  create(request: ObjectCreate, bytes: Uint8Array): Promise<'created' | 'exists'>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<'deleted' | 'locked'>;
  list(prefix: string): Promise<string[]>;
}

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'evidence', sql: `
  CREATE TABLE coordination_evidence (
    object_key TEXT PRIMARY KEY, digest TEXT NOT NULL, bytes INTEGER NOT NULL, body TEXT, created_at TEXT NOT NULL, retain_until TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('writing', 'stored', 'delete_pending', 'deleted', 'quarantined')), revoked_at TEXT
  ) STRICT;
` }];
const DAY_MS = 86_400_000;

/**
 * Immutable receipts and their index. The row is written first, so an object without a row is an
 * orphan and a row without an object is a write to finish. Every read checks the digest again. A
 * receipt that is revoked or expired is unreadable at once, even while a lock delays its deletion.
 */
export class EvidenceStore {
  readonly #db: Database;
  readonly #objects: ObjectPort;
  readonly #o: { clock: Clock; project: string; remote: () => RemoteConfig | null };
  constructor(db: Database, objects: ObjectPort, options: { clock: Clock; project: string; remote: () => RemoteConfig | null }) {
    claimNamespace(db, options.project, 'evidence');
    db.migrate('coordination_evidence', MIGRATIONS);
    this.#db = db;
    this.#objects = objects;
    this.#o = options;
  }
  get prefix(): string { return `${this.#o.project}/evidence/`; }

  /** Accepts only an ArtifactReceipt, so there is no way to hand it a source file or a prompt. */
  async put(receipt: ArtifactReceipt): Promise<string> {
    const config = this.#config();
    const body = canonicalize(assertMessage('ArtifactReceipt', receipt, this.#o.project));
    const digest = sha256(body);
    const key = this.prefix + digest.slice('sha256:'.length);
    const row = this.#db.get('SELECT state FROM coordination_evidence WHERE object_key = ?', [key]);
    if (row?.['state'] === 'stored') return key;
    if (row && row['state'] !== 'writing') throw new AxalError('EVIDENCE_WITHDRAWN', 'this receipt was deleted, revoked or quarantined');
    if (!row) this.#db.run("INSERT INTO coordination_evidence VALUES (?, ?, ?, ?, ?, ?, 'writing', NULL)", [key, digest, Buffer.byteLength(body), body, nowUtc(this.#o.clock), toUtc(this.#o.clock.nowMs() + config.retentionDays * DAY_MS)]);
    if (!await this.#upload(key)) throw new AxalError('EVIDENCE_WITHDRAWN', 'this receipt was withdrawn while it was written');
    return key;
  }
  /** Finishes writes that a crash or an outage interrupted. */
  async finishWrites(): Promise<number> {
    this.#config();
    const keys = this.#db.all("SELECT object_key FROM coordination_evidence WHERE state = 'writing' ORDER BY created_at, object_key").map((r) => String(r['object_key']));
    let stored = 0;
    for (const key of keys) if (await this.#upload(key)) stored += 1;
    return stored;
  }

  async get(key: string): Promise<ArtifactReceipt> {
    if (!key.startsWith(this.prefix)) throw new AxalError('NAMESPACE_DENIED', 'the key is outside this namespace');
    this.#stored(key);
    this.#config();
    const bytes = await this.#objects.get(key);
    const row = this.#stored(key); // again, because it can be revoked or expire while the bytes are on their way
    if (!bytes) throw new AxalError('NOT_FOUND', 'the object is missing');
    if (sha256(bytes) !== row['digest']) {
      this.#db.run("UPDATE coordination_evidence SET state = 'quarantined' WHERE object_key = ?", [key]);
      throw new AxalError('DIGEST_MISMATCH', 'the object changed after it was stored');
    }
    return assertMessage('ArtifactReceipt', JSON.parse(Buffer.from(bytes).toString('utf8')), this.#o.project);
  }
  /** The row of a receipt that may be read now. */
  #stored(key: string): NonNullable<ReturnType<Database['get']>> {
    const row = this.#db.get('SELECT * FROM coordination_evidence WHERE object_key = ?', [key]);
    if (!row) throw new AxalError('NOT_FOUND', 'no such receipt');
    if (row['revoked_at'] !== null) throw new AxalError('REVOKED', 'the receipt was revoked');
    if (row['state'] === 'quarantined') throw new AxalError('QUARANTINED', 'the receipt failed a digest check');
    if (nowUtc(this.#o.clock) >= String(row['retain_until'])) throw new AxalError('EXPIRED', 'the retention period ended');
    if (row['state'] !== 'stored') throw new AxalError('NOT_FOUND', 'the receipt is not stored');
    return row;
  }

  /** Unreadable from now on. The object itself goes with the next `sweep`. */
  revoke(key: string): void {
    this.#db.run("UPDATE coordination_evidence SET revoked_at = coalesce(revoked_at, ?), body = NULL, state = CASE state WHEN 'deleted' THEN 'deleted' ELSE 'delete_pending' END WHERE object_key = ?", [nowUtc(this.#o.clock), key]);
  }
  /**
   * Deletes what expired or was revoked. It works with remote work switched off, because deleting is
   * how a rollback ends. A locked object stays `delete_pending`, and the row stays as the tombstone.
   */
  async sweep(): Promise<{ deleted: number; locked: number; unavailable: number }> {
    this.#db.run("UPDATE coordination_evidence SET state = 'delete_pending', body = NULL WHERE retain_until <= ? AND state <> 'deleted'", [nowUtc(this.#o.clock)]);
    const count = { deleted: 0, locked: 0, unavailable: 0 };
    for (const row of this.#db.all("SELECT object_key FROM coordination_evidence WHERE state = 'delete_pending' ORDER BY object_key")) {
      const key = String(row['object_key']);
      let result: 'deleted' | 'locked';
      try { result = await this.#objects.delete(key); } catch { count.unavailable += 1; continue; }
      count[result] += 1;
      if (result === 'deleted') this.#db.run("UPDATE coordination_evidence SET state = 'deleted' WHERE object_key = ?", [key]);
    }
    return count;
  }

  metadata(): EvidenceMetadata[] {
    return this.#db.all('SELECT * FROM coordination_evidence ORDER BY object_key').map((r) => sealMessage('EvidenceMetadata', {
      project: this.#o.project, objectKey: String(r['object_key']), contentDigest: String(r['digest']), bytes: Number(r['bytes']), mediaType: 'application/json', contentKind: 'ArtifactReceipt',
      createdAt: String(r['created_at']), retainUntil: String(r['retain_until']), state: String(r['state']) as EvidenceMetadata['state'], revokedAt: r['revoked_at'] === null ? null : String(r['revoked_at']),
    }));
  }

  /** False when the receipt was withdrawn before or while it was written. */
  async #upload(key: string): Promise<boolean> {
    const row = this.#db.get('SELECT * FROM coordination_evidence WHERE object_key = ?', [key]);
    if (row?.['state'] !== 'writing') return false;
    const body = String(row?.['body']);
    const digest = String(row?.['digest']);
    const request = sealMessage('ObjectCreate', { project: this.#o.project, objectKey: key, contentDigest: digest, bytes: Buffer.byteLength(body), ifNoneMatch: '*', retainUntil: String(row?.['retain_until']) });
    if (await this.#objects.create(request, Buffer.from(body)) === 'exists') {
      // Usually our own write, whose answer was lost. Anything else under this key is not our receipt.
      const found = await this.#objects.get(key);
      if (!found || sha256(found) !== digest) {
        this.#db.run("UPDATE coordination_evidence SET state = 'quarantined' WHERE object_key = ?", [key]);
        throw new AxalError('DIGEST_CONFLICT', 'the key holds other content');
      }
    }
    if (this.#db.run("UPDATE coordination_evidence SET state = 'stored', body = NULL WHERE object_key = ? AND state = 'writing'", [key]).changes === 1) return true;
    // A sweep may have found nothing to delete before the object arrived. The next one has to look again.
    this.#db.run("UPDATE coordination_evidence SET state = 'delete_pending' WHERE object_key = ? AND state = 'deleted'", [key]);
    return false;
  }
  #config(): RemoteConfig {
    const config = this.#o.remote();
    if (!config?.services.includes('objects')) throw new AxalError('REMOTE_DISABLED', 'remote evidence is off');
    return config;
  }
}
