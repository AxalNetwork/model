/**
 * Evidence records and sync progress in one SQLite file. A page of records and
 * the cursor that says it was read commit together or not at all.
 */
import { AxalError, canonicalize, openDatabase, type Clock, type Database, type Migration } from '#shared';
import type { Coverage, EvidenceRecord } from './contract.ts';
import { isClean } from './redact.ts';

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'evidence', sql: `
CREATE TABLE evidence (
  repository TEXT NOT NULL, type TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
  revision TEXT NOT NULL, sha TEXT, number INTEGER, current INTEGER NOT NULL,
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (repository, type, key, digest)
) STRICT;
CREATE UNIQUE INDEX evidence_current ON evidence (repository, type, key) WHERE current = 1;
CREATE INDEX evidence_sha ON evidence (repository, type, sha) WHERE current = 1;
CREATE TABLE cursors (repository TEXT NOT NULL, stream TEXT NOT NULL, cursor TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (repository, stream)) STRICT;
CREATE TABLE reads (repository TEXT NOT NULL, resource TEXT NOT NULL, coverage TEXT NOT NULL, observed_at TEXT NOT NULL, PRIMARY KEY (repository, resource)) STRICT;
CREATE TABLE deliveries (repository TEXT NOT NULL, delivery TEXT NOT NULL, event TEXT NOT NULL, received_at TEXT NOT NULL, PRIMARY KEY (repository, delivery)) STRICT;
CREATE TABLE imports (repository TEXT NOT NULL, artifact TEXT NOT NULL, digest TEXT NOT NULL, imported_at TEXT NOT NULL, PRIMARY KEY (repository, artifact)) STRICT;
` }];

const STAGE: Record<string, number> = { requested: 0, queued: 0, waiting: 0, pending: 0, in_progress: 1, completed: 2 };

/** Identity, and a revision that sorts: an older observation arriving late never replaces a newer one. */
function identify(record: EvidenceRecord): { key: string; revision: string; sha: string | null; number: number | null } {
  const none = { sha: null, number: null };
  switch (record.type) {
    case 'issue': return { ...none, key: String(record.number), revision: record.updatedAt, number: record.number };
    case 'pull': return { key: String(record.number), revision: record.updatedAt, sha: record.headSha, number: record.number };
    case 'commit': return { ...none, key: record.sha, revision: '', sha: record.sha };
    case 'changed-files': return { key: `${record.number}@${record.headSha}`, revision: record.complete ? '1' : '0', sha: record.headSha, number: record.number };
    case 'required-rules': return { ...none, key: record.branch, revision: record.observedAt };
    case 'check': return { ...none, key: `${record.appId === null ? 'status' : 'check'}:${record.checkId}`, revision: `${STAGE[record.status]}${record.completedAt ?? ''}`, sha: record.headSha };
    case 'run': return { ...none, key: `${record.runId}/${record.attempt}`, revision: `${STAGE[record.status]}${record.updatedAt}`, sha: record.headSha };
    case 'job': return { ...none, key: `${record.runId}/${record.attempt}/${record.jobId}`, revision: `${STAGE[record.status]}${record.completedAt ?? ''}`, sha: record.headSha };
    case 'assertion': return { ...none, key: `${record.runId}/${record.attempt}/${record.jobId}/${record.assertionId}`, revision: '', sha: record.headSha };
  }
}

export type PutResult = 'new' | 'changed' | 'same' | 'older';

export class EvidenceStore {
  readonly db: Database;
  readonly repository: string;
  constructor(path: string, repository: string, clock: Clock) {
    this.repository = repository;
    this.db = openDatabase(path, { clock });
    this.db.migrate('github_read', MIGRATIONS);
  }
  close(): void { this.db.close(); }
  transaction<T>(work: () => T): T { return this.db.transaction(work); }

  /** `authoritative` marks a full read. An app can reopen a finished check, and only such a read may say so. */
  put(record: EvidenceRecord, authoritative = false): PutResult {
    if (record.repository !== this.repository) throw new AxalError('EVIDENCE_ATTRIBUTION', 'the record belongs to another repository');
    if (!isClean(record, { paths: record.type === 'changed-files' })) throw new AxalError('EVIDENCE_NOT_REDACTED', `a ${record.type} record still holds something that looks private`);
    const { key, revision, sha, number } = identify(record);
    const id = [this.repository, record.type, key];
    return this.db.transaction(() => {
      const known = this.db.get('SELECT current FROM evidence WHERE repository = ? AND type = ? AND key = ? AND digest = ?', [...id, record.evidenceDigest]);
      const current = this.db.get('SELECT revision FROM evidence WHERE repository = ? AND type = ? AND key = ? AND current = 1', id);
      const newer = !current || authoritative || revision >= (current['revision'] as string);
      if (known) {
        this.db.run('UPDATE evidence SET last_seen = max(last_seen, ?) WHERE repository = ? AND type = ? AND key = ? AND digest = ?', [record.observedAt, ...id, record.evidenceDigest]);
        // A rule can be changed and changed back; the old text is then current again.
        if (known['current'] === 1 || (record.type !== 'required-rules' && !authoritative)) return known['current'] === 1 ? 'same' : 'older';
        this.db.run('UPDATE evidence SET current = 0 WHERE repository = ? AND type = ? AND key = ?', id);
        this.db.run('UPDATE evidence SET current = 1, revision = ? WHERE repository = ? AND type = ? AND key = ? AND digest = ?', [revision, ...id, record.evidenceDigest]);
        return 'changed';
      }
      if (newer) this.db.run('UPDATE evidence SET current = 0 WHERE repository = ? AND type = ? AND key = ?', id);
      this.db.run('INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [...id, record.evidenceDigest, revision, sha, number, newer ? 1 : 0, record.observedAt, record.observedAt, canonicalize(record)]);
      return !current ? 'new' : newer ? 'changed' : 'older';
    });
  }

  private read<T extends EvidenceRecord>(where: string, params: (string | number)[]): T[] {
    return this.db.all(`SELECT record, last_seen FROM evidence WHERE repository = ? AND ${where} ORDER BY type, key, first_seen`, [this.repository, ...params])
      .map((row) => ({ ...JSON.parse(row['record'] as string) as T, observedAt: row['last_seen'] as string }));
  }
  /** Newest revision of every object of a type. `observedAt` is when it was last seen to be so. */
  current<T extends EvidenceRecord>(type: T['type']): T[] { return this.read<T>('type = ? AND current = 1', [type]); }
  onCommit<T extends EvidenceRecord>(type: T['type'], sha: string): T[] { return this.read<T>('type = ? AND sha = ? AND current = 1', [type, sha]); }
  one<T extends EvidenceRecord>(type: T['type'], key: string): T | null { return this.read<T>('type = ? AND key = ? AND current = 1', [type, key])[0] ?? null; }
  revisions<T extends EvidenceRecord>(type: T['type']): T[] { return this.read<T>('type = ?', [type]); }
  count(): number { return this.db.get('SELECT count(*) AS n FROM evidence')!['n'] as number; }

  cursor(stream: string): unknown {
    const row = this.db.get('SELECT cursor FROM cursors WHERE repository = ? AND stream = ?', [this.repository, stream]);
    try { return row ? JSON.parse(row['cursor'] as string) as unknown : null; } catch { return undefined; }
  }
  setCursor(stream: string, cursor: unknown, at: string): void {
    this.db.run('INSERT INTO cursors VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at', [this.repository, stream, canonicalize(cursor), at]);
  }

  /** What the last attempt to read a resource covered. */
  coverage(resource: string): { coverage: Coverage; observedAt: string } | null {
    const row = this.db.get('SELECT coverage, observed_at FROM reads WHERE repository = ? AND resource = ?', [this.repository, resource]);
    return row ? { coverage: JSON.parse(row['coverage'] as string) as Coverage, observedAt: row['observed_at'] as string } : null;
  }
  setCoverage(resource: string, coverage: Coverage, at: string): void {
    this.db.run('INSERT INTO reads VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET coverage = excluded.coverage, observed_at = excluded.observed_at', [this.repository, resource, canonicalize(coverage), at]);
  }

  /** False when this delivery was already taken. */
  takeDelivery(delivery: string, event: string, at: string): boolean {
    return this.db.run('INSERT INTO deliveries VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [this.repository, delivery, event, at]).changes === 1;
  }
  importedDigest(artifact: string): string | null { return (this.db.get('SELECT digest FROM imports WHERE repository = ? AND artifact = ?', [this.repository, artifact])?.['digest'] as string | undefined) ?? null; }
  setImported(artifact: string, digest: string, at: string): void { this.db.run('INSERT INTO imports VALUES (?, ?, ?, ?)', [this.repository, artifact, digest, at]); }
}
