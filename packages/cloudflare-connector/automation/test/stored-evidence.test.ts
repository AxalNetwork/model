/** Stored evidence (#218): archive, restart, rollback, and what a withheld record does to good news. All records are invented. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock, openDatabase, sha256, type Database } from '#shared';
import { detect, detectStored, EvidenceArchive, healthOf, recoveryOf, type Incident } from '../index.ts';
import { ENVIRONMENT_OBSERVATION_SCHEMA, environmentObservationId, reconcile, seal, type Observation } from '../../observations/index.ts';
import { look, NOW, point } from '../../testing/scenarios.ts';
import { KEYS, legacyOf, receipt, textOf } from '../../testing/stored-records.ts';

const HOUR = 3_600_000; const clock = new ManualClock(NOW + 2 * HOUR);
const pair = (hoursAgo: number, errors: number, environment: Observation['resource']['environment'] = 'development'): Observation[] => [['requests', 5_000] as const, ['errors', errors] as const].map(([metric, value]) => point({ signal: 'worker.invocations', metric, resource: 'site-dev', value, hoursAgo, environment }, NOW + 2 * HOUR));
const withDatabase = (work: (open: () => Database) => void): void => { const dir = mkdtempSync(join(tmpdir(), 'evidence-')); try { work(() => openDatabase(join(dir, 'evidence.db'), { clock })); } finally { rmSync(dir, { recursive: true, force: true }); } };
const errorsOf = (list: ReturnType<typeof detect>) => list.filter((v) => v.metric === 'errors').map((v) => [v.state, v.reason]);

test('a restart, a repeat and an import that stopped halfway end in the same answer', () => withDatabase((open) => {
  const list = [...pair(1, 5), ...pair(2, 5, 'staging')]; const old = list.map((o) => textOf(legacyOf(o))); const receipts = list.map((o, i) => receipt([o.resource], [old[i]!]));
  const expected = reconcile(old, receipts, KEYS); assert.equal(expected.observations.length, 4);
  let db = open(); let archive = new EvidenceArchive({ db }); assert.deepEqual(archive.import({ records: old.slice(0, 2), receipts: receipts.slice(3) }), { added: 3, known: 0 });
  assert.throws(() => new EvidenceArchive({ db, limits: { maxRecords: 3 } }).import({ records: old }), { code: 'ARCHIVE_FULL' }); assert.deepEqual(archive.size(), { records: 2, receipts: 1 }, 'all or nothing'); db.close();
  db = open(); assert.throws(() => new EvidenceArchive({ db, limits: { maxReceipts: 2 } }).import({ records: [], receipts: receipts.slice(0, 2) }), { code: 'ARCHIVE_FULL' });
  archive = new EvidenceArchive({ db }); assert.deepEqual(archive.import({ records: [...old].reverse(), receipts }), { added: 5, known: 3 }); assert.deepEqual(archive.read(KEYS), expected); db.close();
  db = open(); archive = new EvidenceArchive({ db }); assert.deepEqual(archive.import({ records: old, receipts }), { added: 0, known: 8 }); assert.equal(archive.read(KEYS).digest, expected.digest); db.close();
}));
test('after a rollback the earlier version finds every original, byte for byte', () => withDatabase((open) => {
  const list = pair(1, 5); const old = list.map((o) => textOf(legacyOf(o))); const previous = list.map((o) => JSON.stringify({ ...o, schemaVersion: ENVIRONMENT_OBSERVATION_SCHEMA, id: environmentObservationId(o) })); const signed = receipt([list[0]!.resource], [...old, ...previous]); const db = open(); const archive = new EvidenceArchive({ db });
  archive.import({ records: [...old, ...previous], receipts: [signed] }); archive.read(KEYS); archive.import({ records: list.map(textOf) });
  const { records, receipts } = archive.originals(); for (const text of [...old, ...previous]) assert.equal(records.get(sha256(text)), text); assert.deepEqual(receipts, [signed]);
  const mine = [...records.values()].map((t) => JSON.parse(t) as { schemaVersion: string; id: string }).filter((o) => o.schemaVersion.endsWith('/1')); assert.deepEqual(new Set(mine.map((o) => o.id)), new Set(list.map((o) => legacyOf(o).id)));
  assert.deepEqual(archive.read(KEYS).observations.length, 2, 'going forward again gives one measurement for each pair'); db.close();
}));
test('an original can be neither changed nor removed, and damage is noticed', () => withDatabase((open) => {
  const db = open(); const archive = new EvidenceArchive({ db }); const [text] = pair(1, 5).map(textOf) as [string]; archive.import({ records: [text], receipts: [receipt([pair(1, 5)[0]!.resource], [text])] });
  for (const table of ['cf_evidence_records', 'cf_evidence_receipts']) { assert.throws(() => db.run(`UPDATE ${table} SET body = 'x'`), /append-only/); assert.throws(() => db.run(`DELETE FROM ${table}`), /append-only/); }
  db.run("INSERT INTO cf_evidence_records VALUES (?, 'x')", [sha256('y')]); assert.throws(() => archive.read(KEYS), { code: 'ARCHIVE_DAMAGED' }); db.close();
}));
test('damage in a receipt is noticed as well', () => withDatabase((open) => {
  const db = open(); const archive = new EvidenceArchive({ db }); db.run("INSERT INTO cf_evidence_receipts VALUES (?, 'x', 'k', 's')", [sha256('y')]); assert.throws(() => archive.originals(), { code: 'ARCHIVE_DAMAGED' }); db.close();
}));
test('the archive refuses a record that is too long or holds a secret', () => withDatabase((open) => {
  const db = open(); const archive = new EvidenceArchive({ db, limits: { maxLength: 5_000 } }); assert.throws(() => archive.import({ records: ['x'.repeat(5_001)] }), { code: 'RECORD_TOO_LARGE' });
  assert.throws(() => archive.import({ records: [`{"note":"ghp_${'a'.repeat(36)}"}`] }), { code: 'PRIVATE_DATA' }); assert.deepEqual(archive.size(), { records: 0, receipts: 0 }); db.close();
}));
test('a withheld record turns good news about its resource into unknown, and leaves bad news alone', () => {
  const good = pair(2, 5).map(textOf); const newer = pair(1, 4_000); const contested = [...newer.map(textOf), ...newer.map((o) => textOf({ ...o, value: { state: 'observed', value: 6 } }))];
  const stored = reconcile([...good, ...contested]); assert.deepEqual(errorsOf(detect(stored.observations, clock)), [['normal', 'WITHIN_LIMIT']], 'without the withheld records, the older hour would look fine');
  assert.deepEqual(errorsOf(detectStored(stored, clock)), [['unknown', 'EVIDENCE_WITHHELD']]);
  assert.deepEqual(errorsOf(detectStored(reconcile([...good, '{}']), clock)), [['unknown', 'EVIDENCE_WITHHELD']], 'nobody knows what it was about');
  const older = pair(5, 4_000).map((o) => textOf(legacyOf(o))); assert.deepEqual(errorsOf(detectStored(reconcile([...good, ...older]), clock)), [['normal', 'WITHIN_LIMIT']], 'an older hour hides nothing');
  const elsewhere = textOf(legacyOf(point({ signal: 'worker.invocations', metric: 'errors', resource: 'other', value: 1, hoursAgo: 1 }, NOW + 2 * HOUR))); assert.deepEqual(errorsOf(detectStored(reconcile([...good, elsewhere]), clock)), [['normal', 'WITHIN_LIMIT']]);
  const same = textOf(legacyOf(pair(2, 4_000)[1]!)); assert.deepEqual(errorsOf(detectStored(reconcile([...good, same]), clock)), [['unknown', 'EVIDENCE_WITHHELD']], 'the same hour');
  const stranger = textOf(legacyOf(point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', account: 'other', value: 1, hoursAgo: 1 }, NOW + 2 * HOUR))); assert.deepEqual(errorsOf(detectStored(reconcile([...good, stranger]), clock)), [['normal', 'WITHIN_LIMIT']], 'the same alias of another account');
  const bad = pair(2, 4_000).map(textOf); assert.deepEqual(errorsOf(detectStored(reconcile([...bad, '{}']), clock))[0]?.[0], 'anomaly');
});
test('withheld and old records are no proof of recovery or health', () => {
  const [incident] = look({ observations: [point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: 5_000 }), point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: 2_000 })] }).incidents as [Incident];
  const good = pair(1, 5); const at = { clock, history: undefined, change: null }; const old = good.map((o) => textOf(legacyOf(o))); const required = [{ rule: 'worker.error_share', account: 'dev-account', resource: 'site-dev', environment: 'development' as const, resourceKind: 'worker' as const }];
  const answer = (stored: ReturnType<typeof reconcile>) => { const v = detectStored(stored, clock); return [recoveryOf(incident, v, at).state, healthOf(required, v).state]; };
  assert.deepEqual(answer(reconcile(good.map(textOf))), ['recovered', 'healthy']); assert.deepEqual(answer(reconcile(old, [receipt([good[0]!.resource], old)], KEYS)), ['recovered', 'healthy'], 'signed old records count');
  assert.deepEqual(answer(reconcile(old)), ['unproven', 'unknown'], 'unsigned ones do not'); assert.deepEqual(answer(reconcile([...good.map(textOf), '{}'])), ['unproven', 'unknown']);
  const raw = good.map((o) => legacyOf(o) as unknown as Observation); assert.throws(() => detect(raw, clock), { code: 'IDENTITY_OUTDATED' });
  const verdicts = detect(good, clock).map((v) => ({ ...v, evidence: raw })); assert.throws(() => recoveryOf(incident, verdicts, at), { code: 'IDENTITY_OUTDATED' });
});

test('withheld current evidence in another environment or resource kind cannot mask this service', () => {
  const good = pair(1, 5);
  for (const resource of [{ ...good[0]!.resource, environment: 'staging' as const }, { ...good[0]!.resource, kind: 'hostname' as const }]) {
    const other = seal({ ...good[0]!, resource });
    const stored = reconcile([...good.map(textOf), textOf(other), textOf({ ...other, value: { state: 'observed', value: 10 } })]);
    assert.deepEqual(errorsOf(detectStored(stored, clock)), [['normal', 'WITHIN_LIMIT']]);
    assert.equal(stored.withheld.length, 2);
  }
});
