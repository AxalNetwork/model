/** Text that an older PDF reader let through must not come back from the index, a cached answer or memory. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveId, digestOf, linkTo, ManualClock, openDatabase } from '#shared';
import { actor, POLICY, PROJECT, SOURCE_SHA, sourceRef } from '#test-support/records';
import { chunkBlocks, openExport, PDF_PARSER, runExport, sha256, type Authority, type ExportIndex, type RightsDecision } from '../../intake/index.ts';
import { parsePdf } from '../../intake/parsers/pdf.ts';
import { bytes, pdf, say } from '../../intake/test/pdf-maker.ts';
import { allowRag, config, keyOf, PURPOSE, ROOT, tabsOf, url, type Row } from '../../intake/test/synthetic.ts';
import { writeXlsx } from '../../intake/test/zip-writer.ts';
import { sealLesson, type LessonDraft } from '../../memory/index.ts';
import { TaskCache } from '../../memory/stores.ts';
import { admit, code, FILE, lesson, store as lessons } from '../../memory/test/support.ts';
import { ask, EvidenceStore, syncResearch, toRecords } from '../index.ts';

const NOW = '2026-01-20T00:00:00.000Z', KEY = keyOf(1), SEATS = 'How many seats does the Harbour plan have?', DAYS = 'After how many days does a member invitation expire?';
const SEEN = 'A member invitation expires after 14 days.', COVERED = 'The Harbour plan has 40 seats.', CLEAN = 'The Harbour plan has 25 seats.';
// The second page says 40, and a white box covers it.
const OLD = bytes(pdf([say(SEEN), `${say(COVERED)}1 g 40 690 300 30 re f`])), NEXT = bytes(pdf([say(SEEN), say(CLEAN)]));

const rights = (revision: string) => allowRag(1).map((d) => ({ ...d, id: `${d.id}-${revision}`, revision }));
function folder(body: Buffer, revision: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'export-')); mkdirSync(join(dir, 'files')); writeFileSync(join(dir, 'files', 'one.pdf'), body);
  const index: ExportIndex = { schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: [{ file: 'files/one.pdf', locator: url(1), revision, mimeType: 'application/pdf', parents: [ROOT], isShortcut: false, trashed: false }] };
  writeFileSync(join(dir, 'export.json'), JSON.stringify(index));
  return dir;
}
const LIVE = [...rights('r1'), ...rights('r2')];
function sync(store: EvidenceStore, body = OLD, revision = 'r1', asOf = '2026-01-15T00:00:00Z') {
  const e = openExport(folder(body, revision)), rows: Row[] = [['A-1', 1, revision]], who: Authority = { decisions: () => LIVE as RightsDecision[], revocations: () => [], now: () => NOW };
  const { manifest } = runExport(tabsOf(rows, rows), config({ asOf, decisions: LIVE }), e, who), held: unknown[] = [];
  return syncResearch({ store, manifest, decisions: LIVE, revocations: () => [], reader: e.reader, now: () => NOW, scope: 'engineering', maxRemovedShare: 1, onHeld: (x) => held.push(x) }).then((r) => ({ ...r, held }));
}
const reader = { principal: 'p', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research' as const] }, filter = () => ({ reader, now: NOW, ledger: [] });
const put = async (q: string, store: EvidenceStore) => { const a = await ask(q, { store, reader, now: () => NOW, ledger: () => [] }); return a.status === 'answered' ? a.claims[0]!.text : null; };

/** An index as an older reader left it: with the covered text. Until its label is changed, it looks as if today's reader had made it. */
async function before() {
  const path = join(mkdtempSync(join(tmpdir(), 'older-')), 'e.db'), store = new EvidenceStore(path);
  await sync(store);
  const all = parsePdf(OLD, { review: true }), blocks = [...all.blocks, { heading: [], text: all.held![0]!.text!, locator: { kind: 'page' as const, page: 2 } }];
  const db = new DatabaseSync(path), row = db.prepare("SELECT title, reliability FROM source").get() as { title: string; reliability: number }; db.close();
  store.putSource({ rightsKey: KEY, sourceId: KEY, lane: 'research', scope: 'engineering', revision: 'r1', contentDigest: sha256(OLD), title: row.title, reliability: row.reliability, observedAt: NOW, chunks: chunkBlocks(blocks, { sourceKey: KEY, revision: 'r1' }), parser: PDF_PARSER, held: [] }, { purpose: PURPOSE, now: NOW, ledger: [] });
  assert.equal(await put(SEATS, store), COVERED, 'the danger is real: this text was served');
  assert.ok(store.cachedAnswers > 0);
  const answer = await ask(SEATS, { store, reader, now: () => NOW, ledger: () => [] });
  /** The next start of a program with a newer reader. */
  const upgrade = (sql: string) => { store.close(); const d = new DatabaseSync(path); d.exec(sql); d.close(); return new EvidenceStore(path); };
  return { store, answer, upgrade };
}
const MARKS: [string, string][] = [['another version', "UPDATE parsed SET parser='pdf/1'"], ['no version', 'DELETE FROM parsed'], ['an index from before versions', 'DROP TABLE parsed']];

test('text from an older reader is gone from search and from cached answers at once, before anything is read again', async () => {
  for (const [what, sql] of MARKS) {
    const w = await before(), chunk = w.store.search('Harbour seats', filter()).hits[0]!.chunkId, next = w.upgrade(sql);
    assert.ok(next.cachedAnswers > 0, 'the cached copy is still in the file');
    assert.deepEqual([await put(SEATS, next), await put(DAYS, next)], [null, null], what);
    assert.deepEqual([next.search('Harbour seats', filter()).hits, next.recheck(chunk, filter())], [[], null], what);
    assert.deepEqual(next.holding('research').map((h) => h.outdated), [true]);
    // The same file and revision, and still it is read again. Then the clean page is back and the covered one is not.
    const r = await sync(next, OLD, 'r1', '2026-01-16T00:00:00Z');
    assert.deepEqual([r.replaced, r.unchanged, r.heldPages], [1, 0, { text_painted_over: 1 }], what);
    assert.deepEqual([await put(SEATS, next), await put(DAYS, next)], [null, SEEN], what);
    const file = JSON.stringify(next.search('Harbour member invitation plan seats', filter(), 50).hits);
    assert.ok(!file.includes('40 seats'));
    assert.deepEqual(next.heldPages(), [{ sourceId: KEY, revision: 'r1', contentDigest: sha256(OLD), parser: PDF_PARSER, pages: [{ page: 2, disposition: 'uncertain_visibility', reasons: ['text_painted_over'] }] }]);
    // A clean revision ends the hold, and nothing of the old one stays.
    const clean = await sync(next, NEXT, 'r2', '2026-01-17T00:00:00Z');
    assert.deepEqual([clean.replaced, clean.heldPages, next.heldPages(), await put(SEATS, next)], [1, {}, [], CLEAN]);
    const again = await sync(next, NEXT, 'r2', '2026-01-18T00:00:00Z');
    assert.deepEqual([again.unchanged, again.replaced], [1, 0], 'what today\'s reader made is not read twice');
    next.close();
  }
});

test('no byte of the covered text stays in the file of the index', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'bytes-')), 'e.db'), store = new EvidenceStore(path), r = await sync(store);
  store.close();
  assert.deepEqual([r.added, r.heldPages], [1, { text_painted_over: 1 }]);
  assert.ok(readFileSync(path).includes('invitation expires')); assert.ok(!readFileSync(path).includes('40 seats'));
  assert.ok(!JSON.stringify(r).includes('seats'));
});

test('a file without one usable page leaves the index, and the reviewer hears of it', async () => {
  const w = await before(), next = w.upgrade('DELETE FROM parsed'), scan = bytes(pdf(`1 g ${say(COVERED)}`));
  const r = await sync(next, scan, 'r2', '2026-01-16T00:00:00Z');
  assert.deepEqual([r.failed, r.heldPages, next.holding('research')], [{ no_verified_page: 1 }, { text_matches_background: 1 }, []]);
  assert.deepEqual(r.held, [{ sourceId: KEY, revision: 'r2', contentDigest: sha256(scan), parser: PDF_PARSER, pages: [{ page: 1, disposition: 'uncertain_visibility', reasons: ['text_matches_background'] }] }]);
  assert.equal(await put(SEATS, next), null);
});

test('memory lets go of a page that is held now, and keeps what rests on the clean one', async () => {
  const w = await before(), next = w.upgrade('DELETE FROM parsed');
  const plain = lesson(), { id: _i, digest: _d, format: _f, ...draft } = plain.lesson, file = sha256(OLD);
  const from = (page: number) => {
    const source = sourceRef({ id: deriveId('src', 'pdf', page), sourceType: 'drive_revision', locator: `${KEY} page ${page}`, path: null, startLine: null, endLine: null, sensitivity: 'internal', contentDigest: digestOf('text') });
    return { records: [source, ...plain.records.slice(1)], lesson: sealLesson({ ...(draft as LessonDraft), evidence: [linkTo('supports', source), ...plain.lesson.evidence.slice(1)], sourceKeys: [{ source: source.id, key: KEY, file }] }) };
  };
  const found = (x: ReturnType<typeof from>) => { const { s } = lessons(); admit(s, x); return s.lookup({ paths: [FILE], code: code({ change: () => 'merged', document: next.documentState(filter) }), ledger: () => [] }).length; };
  // Between the upgrade and the next import nothing of the document counts. After it, page 1 does.
  assert.deepEqual([found(from(1)), found(from(2))], [0, 0]);
  await sync(next, OLD, 'r1', '2026-01-16T00:00:00Z');
  assert.deepEqual([found(from(1)), found(from(2))], [1, 0]);
  const { s } = lessons(); admit(s, from(2));
  assert.deepEqual(s.refresh(code({ document: next.documentState(filter) })).map((r) => r.code), ['DOCUMENT_REPLACED']);

  const clock = new ManualClock('2026-01-20T00:00:00.000Z'), cache = new TaskCache(openDatabase(':memory:', { clock }), clock, 'task_aaaaaaaa'), serves = (x: { key: string; file: string | null; at?: string }) => next.serves(x, filter());
  const get = (k: string) => cache.get(k, () => [], () => true, serves)?.value ?? null;
  // As a caller stores it, from the records of the answer that quoted the covered page.
  const { origins } = toRecords(w.answer, { project: PROJECT, taskId: 'task_aaaaaaaa', sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: NOW, actor: actor('agent', 'reader-1'), repository: 'AxalNetwork/StudioOS' });
  assert.deepEqual(origins, [{ key: KEY, file, at: 'page 2' }]);
  cache.put('answer', COVERED, { sources: origins, lessons: [] }, 1000);
  cache.put('clean', SEEN, { sources: [{ key: KEY, file, at: 'page 1' }], lessons: [] }, 1000);
  cache.put('vague', 'x', { sources: [{ key: KEY, file }], lessons: [] }, 1000);
  cache.put('bare', 'x', { sources: [KEY], lessons: [] }, 1000);
  assert.deepEqual(['answer', 'clean', 'vague', 'bare'].map(get), [null, SEEN, null, null]);
});

test('a reader without the right scope learns nothing from the state of a document', async () => {
  const store = new EvidenceStore(':memory:'); await sync(store, NEXT, 'r2');
  const x = { key: KEY, file: sha256(NEXT), at: 'page 1' };
  assert.ok(store.serves(x, filter()));
  for (const over of [{ scopes: ['finance'] }, { purpose: 'other' }]) assert.ok(!store.serves(x, { ...filter(), reader: { ...reader, ...over } }));
  assert.ok(!store.serves({ ...x, at: 'page 3' }, filter())); assert.ok(!store.serves({ ...x, file: null }, filter()));
});

test('the import command counts held pages and writes their reasons for the reviewer only', () => {
  const home = mkdtempSync(join(tmpdir(), 'held-')), rows: Row[] = [['A-1', 1, 'r1']];
  writeFileSync(join(home, 'register.xlsx'), writeXlsx(tabsOf(rows, rows))); writeFileSync(join(home, 'config.json'), JSON.stringify(config({ decisions: rights('r1') })));
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../sync-cli.ts', import.meta.url)), '--db', join(home, 'private', 'e.db'), '--register', join(home, 'register.xlsx'), '--config', join(home, 'config.json'), '--scope', 'engineering', '--now', '2026-01-20T00:00:00Z', '--export', folder(OLD, 'r1')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).sync.heldPages, { text_painted_over: 1 });
  const held = readFileSync(join(home, 'private', 'held.json'), 'utf8');
  assert.deepEqual(JSON.parse(held).map((h: { revision: string; pages: unknown }) => [h.revision, h.pages]), [['r1', [{ page: 2, disposition: 'uncertain_visibility', reasons: ['text_painted_over'] }]]]);
  assert.ok(!(held + r.stdout + r.stderr).includes('seats'));
});
