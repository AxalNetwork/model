import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  AxalError, compileSchema, CONTRACT_KINDS, digestOf, isUtc, nowUtc, openDatabase, RecordStore, type Clock, type Database, type Link,
} from '#shared';
import { closeRestoredAuthority, holdsAuthority, NAMED, type WithdrawnAuthority } from '../../security/index.ts';
import type { PlannerEngine } from '../planner/index.ts';
import { operatorEngine, type Operator } from './engine.ts';
import { closeRestoredPins } from './models.ts';
import { markRestored } from './refusals.ts';

/** Where everything lives. `state.sqlite` is the only file that cannot be rebuilt. */
export const STATE_FILE = 'state.sqlite';
export type SnapshotManifest = { snapshotVersion: '1.0.0'; id: string; project: string; createdAt: string; files: { name: typeof STATE_FILE; bytes: number; digest: string }[]; records: number; digest: string };
/** Records that must not come back. Kept apart from every backup, because a backup is always older. */
export type RevocationList = {
  project: string; asOf: string; revoked: string[];
  /** The principals, keys, tools and connections that lost their authority, from `ops withdrawn`. A restore needs it when the snapshot holds grants or approvals. */
  authority?: WithdrawnAuthority;
};
export type RetireReason = 'HOLDS_REVOKED' | 'TOO_OLD' | 'UNREADABLE' | 'INTERRUPTED';
export type RestoreReport = { manifestDigest: string; restoredRecords: number; removed: string[]; cancelledPlans: string[]; haltId: string };

const text = (pattern: string, maxLength: number) => ({ type: 'string', pattern, maxLength });
const TIME = text('^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$', 24);
const DIGEST = text('^sha256:[0-9a-f]{64}$', 71);
const PROJECT = text('^[a-z0-9][a-z0-9-]{1,62}$', 63);
const strict = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const SNAPSHOT_ID = /^[a-z0-9-]{1,64}$/;
const checkManifest = compileSchema(strict({
  snapshotVersion: { const: '1.0.0' }, id: text(SNAPSHOT_ID.source, 64), project: PROJECT, createdAt: TIME,
  files: { type: 'array', minItems: 1, maxItems: 1, items: strict({ name: { const: STATE_FILE }, bytes: { type: 'integer', minimum: 1 }, digest: DIGEST }) }, records: { type: 'integer', minimum: 0 }, digest: DIGEST,
}));
const REVOCATIONS = strict({ project: PROJECT, asOf: TIME, revoked: { type: 'array', maxItems: 100000, uniqueItems: true, items: text('^(?:task|src|clm|dec|rcp|rev|art)_[a-z0-9]{8,64}$', 69) } });
const checkRevocations = compileSchema({ ...REVOCATIONS, properties: { ...REVOCATIONS.properties, authority: { type: 'array', maxItems: 10000, uniqueItems: true, items: strict({ type: { enum: NAMED }, id: text('^[A-Za-z0-9_.:-]{1,120}$', 120) }) } } });

const SIDECARS = ['-wal', '-shm', '-journal'];
function fileDigest(path: string): string {
  const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for (let count = readSync(fd, buffer, 0, buffer.length, null); count !== 0; count = readSync(fd, buffer, 0, buffer.length, null)) hash.update(buffer.subarray(0, count));
    return `sha256:${hash.digest('hex')}`;
  } finally { closeSync(fd); }
}
const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const sync = (path: string): void => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };
const recordCount = (db: Database): number => Number(db.get('SELECT count(*) AS n FROM records')?.['n'] ?? 0);

/** Copies the live state while it is in use. The snapshot appears under its name only when complete. */
export async function createSnapshot(state: Database, folder: string, options: { id: string; project: string; clock: Clock }): Promise<SnapshotManifest> {
  const problems = state.integrityProblems();
  if (problems.length) throw new AxalError('STORAGE_CORRUPT', 'the state is damaged, so a copy would be useless');
  if (!SNAPSHOT_ID.test(options.id)) throw new AxalError('SCHEMA_INVALID', 'a snapshot id has only a-z, 0-9 and -');
  const target = join(folder, options.id);
  if (exists(target)) throw new AxalError('TARGET_EXISTS', 'a snapshot with this id exists');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const partial = mkdtempSync(`${target}.partial-`);
  const copy = join(partial, STATE_FILE);
  try {
    await state.backupTo(copy);
    const db = openDatabase(copy, { clock: options.clock });
    let records: number;
    // One self-contained file: without this, every later reader would leave a log beside it.
    try { records = recordCount(db); if (db.get('PRAGMA journal_mode = DELETE')?.['journal_mode'] !== 'delete') throw new AxalError('STORAGE_BUSY', 'the copy is in use'); } finally { db.close(); }
    const draft = { snapshotVersion: '1.0.0' as const, id: options.id, project: options.project, createdAt: nowUtc(options.clock), files: [{ name: STATE_FILE as typeof STATE_FILE, bytes: statSync(copy).size, digest: fileDigest(copy) }], records };
    const manifest: SnapshotManifest = { ...draft, digest: digestOf(draft) };
    const issues = checkManifest(manifest);
    if (issues.length) throw new AxalError('SCHEMA_INVALID', 'the snapshot id or project is not valid', { issues });
    writeFileSync(join(partial, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    for (const name of readdirSync(partial)) sync(join(partial, name));
    sync(partial);
    try { renameSync(partial, target); } catch (cause) {
      if (exists(target)) throw new AxalError('TARGET_EXISTS', 'a snapshot with this id exists', { cause });
      throw cause;
    }
    sync(folder);
    return manifest;
  } catch (error) {
    rmSync(partial, { recursive: true, force: true }); // even a failed copy can hold the whole state
    throw error;
  }
}

/** Reads and checks a snapshot. Any difference from its manifest is a refusal. */
export function verifySnapshot(path: string, project: string): SnapshotManifest {
  const receipt = join(path, 'manifest.json');
  let manifest: SnapshotManifest;
  try {
    if (!exists(receipt)) throw new AxalError('BACKUP_MISSING', 'there is no complete snapshot here');
    if (!lstatSync(receipt).isFile()) throw new AxalError('BACKUP_CORRUPT', 'the manifest is not a regular file');
    manifest = JSON.parse(readFileSync(receipt, 'utf8')) as SnapshotManifest;
  } catch (error) {
    if (error instanceof AxalError) throw error;
    throw new AxalError('BACKUP_CORRUPT', 'the manifest is not readable');
  }
  if (checkManifest(manifest).length || !isUtc(manifest.createdAt)) throw new AxalError('BACKUP_CORRUPT', 'the manifest is not valid');
  const { digest, ...rest } = manifest;
  if (digestOf(rest) !== digest) throw new AxalError('BACKUP_CORRUPT', 'the manifest was changed');
  if (manifest.project !== project) throw new AxalError('PROJECT_MISMATCH', 'the snapshot belongs to another project');
  checkImage(join(path, STATE_FILE), manifest);
  return manifest;
}

function checkImage(path: string, manifest: SnapshotManifest): void {
  try {
    const s = lstatSync(path), file = manifest.files[0]!;
    if (s.isFile() && s.size === file.bytes && !SIDECARS.some(suffix => exists(path + suffix)) && fileDigest(path) === file.digest) return;
  } catch { /* Missing and unreadable images fail the same check. */ }
  throw new AxalError('BACKUP_CORRUPT', 'the backup is not a self-contained image matching the manifest');
}

/** Check the exact bytes that will be opened, in a private folder on the destination filesystem. */
export function withVerifiedCopy<T>(path: string, target: string, project: string, work: (image: string, manifest: SnapshotManifest) => T): T {
  const manifest = verifySnapshot(path, project);
  const stage = mkdtempSync(join(dirname(target), '.axal-verified-'));
  const image = join(stage, STATE_FILE);
  try {
    try { copyFileSync(join(path, STATE_FILE), image, constants.COPYFILE_EXCL); }
    catch (cause) { throw new AxalError('BACKUP_CORRUPT', 'the verified backup could not be copied', { cause }); }
    checkImage(image, manifest);
    return work(image, manifest);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/**
 * Restores into a new state file. It never overwrites: move the damaged file away first. The work
 * happens in a private sibling directory, so an interrupted restore leaves nothing that looks finished.
 *
 * The result is halted, holds no lease and no revoked record, and sends nothing. Every grant and approval in it has ended. Approvals and the
 * remote switch are not part of a snapshot, so they start empty.
 */
export function restoreSnapshot(path: string, target: string, options: Operator & {
  /** From the person who approved this snapshot, not from the snapshot itself. */
  approvedDigest: string;
  /** The current list. Required, even when it is empty. */
  revocations: RevocationList;
  beforeActivate?: () => void;
}): RestoreReport {
  const clearTarget = () => {
    // SQLite would replay an old log over the restored file.
    for (const suffix of ['', ...SIDECARS]) if (exists(target + suffix)) throw new AxalError('TARGET_EXISTS', `move the existing state away first${suffix && `, also ${STATE_FILE}${suffix}`}`);
  };
  clearTarget();
  return withVerifiedCopy(path, target, options.project, (image, manifest) => {
    if (manifest.digest !== options.approvedDigest) throw new AxalError('NOT_APPROVED', 'this is not the approved snapshot');
    const list = checked(options);
    if (list.asOf < manifest.createdAt || Date.parse(list.asOf) > options.clock.nowMs()) throw new AxalError('REVOCATIONS_STALE', 'the revocation list must cover the snapshot and cannot be dated in the future');

    // This older naming convention is never reused for new attempts.
    for (const suffix of ['', ...SIDECARS]) rmSync(`${target}.partial${suffix}`, { force: true });
    const db = openDatabase(image, { clock: options.clock });
    let report: RestoreReport;
    try {
      if (db.integrityProblems().length || recordCount(db) !== manifest.records) throw new AxalError('BACKUP_CORRUPT', 'the database does not match the verified snapshot');
      report = db.transaction(() => {
        const engine = operatorEngine(db, options);
        const halt = engine.afterRestore({ actorId: options.actorId, reason: 'Restored from a snapshot.' });
        const applied = revokeIn(db, engine, options);
        closeRestoredPins(db, options.clock);
        markRestored(db, options.clock);
        if (holdsAuthority(db)) {
          if (!list.authority) throw new AxalError('REVOCATIONS_REQUIRED', 'the snapshot holds grants, so the list must also name what was withdrawn. See `ops withdrawn`');
          closeRestoredAuthority(db, { project: options.project, clock: options.clock, withdrawn: list.authority });
        }
        return { manifestDigest: manifest.digest, restoredRecords: recordCount(db), ...applied, haltId: halt.id };
      });
      if (db.integrityProblems().length || db.get('PRAGMA journal_mode = DELETE')?.journal_mode !== 'delete') {
        throw new AxalError('STORAGE_CORRUPT', 'the restored data could not be verified and finalized');
      }
    } finally { db.close(); }
    sync(image);
    options.beforeActivate?.();
    clearTarget();
    try { linkSync(image, target); } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') throw new AxalError('TARGET_EXISTS', 'the target appeared while restoring', { cause });
      throw cause;
    }
    sync(dirname(target));
    return report;
  });
}

type Revoking = Operator & { revocations: RevocationList };
const checked = (o: { project: string; revocations: RevocationList }): RevocationList => {
  if (checkRevocations(o.revocations).length || o.revocations.project !== o.project || !isUtc(o.revocations.asOf)) throw new AxalError('REVOCATIONS_REQUIRED', 'the current revocation list is missing or invalid');
  return o.revocations;
};

/** Applies the current list to live state. Repeating it changes nothing. Rebuild every index afterwards. */
export function applyRevocations(db: Database, options: Revoking): { removed: string[]; cancelledPlans: string[] } {
  checked(options);
  const done = db.transaction(() => revokeIn(db, operatorEngine(db, options), options));
  // The write-ahead log still holds the deleted text until it is emptied.
  const busy = Number(db.get('PRAGMA wal_checkpoint(TRUNCATE)')?.['busy'] ?? 0);
  if (busy) throw new AxalError('REVOCATION_INCOMPLETE', 'the records are gone, but the log is in use. Stop other processes and repeat', { retryable: true });
  return done;
}
function revokeIn(db: Database, engine: PlannerEngine, options: Revoking): { removed: string[]; cancelledPlans: string[] } {
  const listed = new Set(options.revocations.revoked);
  const removed = restingOn(db, engine.records, options.project, listed);
  for (const id of removed) engine.records.purge(id);
  const gone = new Set([...removed, ...listed]);
  const citing = engine.planIds().filter((id) => engine.recordsOf(id).some((r) => gone.has(r)));
  // A cancelled plan can keep a writer in `unknown`. Somebody has to look at it, but it is stopped already.
  const cancelledPlans = citing.filter((id) => !engine.isCancelled(id) && !['complete', 'refused'].includes(engine.planState(id) ?? ''));
  for (const planId of cancelledPlans) {
    const done = engine.cancel({ requestId: `revoke:${digestOf(options.revocations)}:${planId}`, planId, actorId: options.actorId });
    if (!done.ok) throw new AxalError('REVOCATION_INCOMPLETE', `a plan that cites a revoked source could not be cancelled: ${done.code}`);
  }
  for (const planId of citing) {
    const done = engine.eraseText(planId);
    if (!done.ok) throw new AxalError('REVOCATION_INCOMPLETE', `the text of a plan that cites a revoked source could not be removed: ${done.code}`);
  }
  return { removed, cancelledPlans };
}

/** Stored records that are revoked, and every claim that rests on one, directly or through another claim. */
function restingOn(db: Database, store: RecordStore, project: string, revoked: ReadonlySet<string>): string[] {
  const gone = new Set<string>();
  const ids = (kind: string): string[] => db.all('SELECT id FROM records WHERE kind = ? AND project = ? ORDER BY id', [kind, project]).map((r) => String(r['id']));
  const all = CONTRACT_KINDS.flatMap(ids);
  for (const id of all) if (revoked.has(id)) gone.add(id);
  const claims = ids('Claim').map((id) => ({ id, links: (store.get('Claim', id)?.links ?? []) as Link[] }));
  for (let grew = true; grew;) {
    grew = false;
    for (const c of claims) if (!gone.has(c.id) && c.links.some((l) => gone.has(l.id) || revoked.has(l.id))) { gone.add(c.id); grew = true; }
  }
  return [...gone].sort();
}

/**
 * Copies that hold a revoked record or a claim that rests on one, are older than the limit, or were
 * never finished. They should be replaced and deleted. A backup that runs right now looks interrupted.
 */
export function snapshotsToRetire(folder: string, options: { project: string; clock: Clock; revocations: RevocationList; maxAgeMs: number }): { id: string; reason: RetireReason }[] {
  const revoked = new Set(checked(options).revoked);
  if (!(options.maxAgeMs >= 0)) throw new AxalError('USAGE', 'the age limit must be a number of days');
  const out: { id: string; reason: RetireReason }[] = [];
  for (const id of existsSync(folder) ? readdirSync(folder).sort() : []) {
    if (/\.partial(?:-[a-zA-Z0-9]{6})?$/.test(id)) { out.push({ id, reason: 'INTERRUPTED' }); continue; }
    let manifest: SnapshotManifest;
    try { manifest = verifySnapshot(join(folder, id), options.project); } catch { out.push({ id, reason: 'UNREADABLE' }); continue; }
    const db = openDatabase(join(folder, id, STATE_FILE), { clock: options.clock, readOnly: true });
    try {
      if (restingOn(db, new RecordStore(db, options.project), options.project, revoked).length) out.push({ id, reason: 'HOLDS_REVOKED' });
      else if (options.clock.nowMs() - Date.parse(manifest.createdAt) > options.maxAgeMs) out.push({ id, reason: 'TOO_OLD' });
    } catch { out.push({ id, reason: 'UNREADABLE' }); } finally { db.close(); }
  }
  return out;
}
export const readRevocations = (path: string): RevocationList => {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new AxalError('REVOCATIONS_REQUIRED', 'the revocation list is missing or not readable'); }
  if (checkRevocations(value).length) throw new AxalError('REVOCATIONS_REQUIRED', 'the revocation list is not valid');
  return value as RevocationList;
};
