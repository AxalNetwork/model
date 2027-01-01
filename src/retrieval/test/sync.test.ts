import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendRevocation, digestOf, DriveAccessError, GoogleReader, openExport, runExport, type Authority, type ContentReader, type ExportIndex, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { allowRag, AS_OF, config, keyOf, PURPOSE, ROOT, tabsOf, url, type Row } from '../../intake/test/synthetic.ts';
import { writeXlsx } from '../../intake/test/zip-writer.ts';
import { ask, EvidenceStore, syncResearch } from '../index.ts';

const NOW = '2026-01-20T00:00:00Z';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const samples = JSON.parse(readFileSync(new URL('../../../fixtures/intake/documents.json', import.meta.url), 'utf8')).files as Record<string, string>;
type Doc = { n: number; name: string; type: string; body: Buffer; revision?: string; trashed?: boolean; parents?: string[] };
const md = (n: number, text: string, over: Partial<Doc> = {}): Doc => ({ n, name: `${n}.md`, type: 'text/markdown', body: Buffer.from(text), ...over });
const START: Doc[] = [
  md(1, `# Relay\n\nThe relay queue retries a failed delivery at most 5 times. See ${url(2)} and ${url(9)}.\n`),
  md(2, '# Sessions\n\nA member session ends after 45 minutes without a request.\n'),
  { n: 3, name: 'three.pdf', type: 'application/pdf', body: Buffer.from(samples['chromium.pdf']!, 'base64') },
  { n: 4, name: 'four.docx', type: DOCX, body: Buffer.from(samples['libreoffice.docx']!, 'base64') },
  { n: 5, name: 'five.xlsx', type: XLSX, body: writeXlsx([{ name: 'Limits', rows: [['Plan', 'Seats'], ['Harbour', '14']] }]) },
];
const allowed = (n: number, revision = 'r1') => allowRag(n).map((d) => ({ ...d, id: `${d.id}-${revision}`, revision }));

function folder(docs: Doc[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'export-')); mkdirSync(join(dir, 'files'));
  for (const d of docs) writeFileSync(join(dir, 'files', d.name), d.body);
  const index: ExportIndex = { schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: docs.map((d) => ({ file: `files/${d.name}`, locator: url(d.n), revision: d.revision ?? 'r1', mimeType: d.type, parents: d.parents ?? [ROOT], isShortcut: false, trashed: d.trashed ?? false })) };
  writeFileSync(join(dir, 'export.json'), JSON.stringify(index));
  return dir;
}
const authority = (decisions: RightsDecision[], revocations: () => LedgerEntry[] = () => []): Authority => ({ decisions: () => decisions, revocations, now: () => NOW });
function world() {
  const store = new EvidenceStore(':memory:'), state = { ledger: [] as LedgerEntry[] }, reads: string[] = [];
  const run = (docs: Doc[], x: { asOf?: string; decisions?: RightsDecision[]; rows?: Row[]; before?: (key: string) => void; share?: number } = {}) => {
    const rows = x.rows ?? docs.map((d): Row => [`A-${d.n}`, d.n, d.revision ?? 'r1']), decisions = x.decisions ?? docs.flatMap((d) => allowed(d.n, d.revision ?? 'r1')), e = openExport(folder(docs));
    const { manifest } = runExport(tabsOf(rows, rows), config({ asOf: x.asOf ?? AS_OF, decisions, revocations: state.ledger }), e, authority(decisions, () => state.ledger));
    const reader: ContentReader = { read: async (entry, still) => { reads.push(entry.sourceKey); x.before?.(entry.sourceKey); return e.reader.read(entry, still); } };
    return syncResearch({ store, manifest, decisions, revocations: () => state.ledger, reader, now: () => NOW, scope: 'engineering', ...(x.share === undefined ? {} : { maxRemovedShare: x.share }) });
  };
  const o = { store, reader: { principal: 'p', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research' as const] }, now: () => NOW, ledger: () => state.ledger };
  const held = () => store.holding('research').map((h) => h.sourceId).sort(), revoke = (n: number) => { state.ledger = appendRevocation(state.ledger, { sourceKey: keyOf(n), uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW }); };
  return { store, state, reads, run, o, held, revoke };
}
const keys = (...n: number[]) => n.map((x) => keyOf(x)).sort();

test('an export of Markdown, PDF, DOCX and a spreadsheet becomes answers with a place in each', async () => {
  const w = world(), r = await w.run(START);
  assert.deepEqual([r.status, r.added, r.failed], ['complete', 5, {}]);
  for (const [q, n, text] of [['How many times does the relay queue retry a failed delivery?', [1], /5 times/], ['After how many minutes do snapshots expire?', [3, 4], /20 minutes/], ['How many seats does the Harbour plan have?', [5], /14/]] as const) {
    const a = await ask(q, w.o); assert.equal(a.status, 'answered', q); assert.ok(keys(...n).includes(a.claims[0]!.citations[0]!.sourceId)); assert.match(a.claims[0]!.text, text);
  }
  assert.equal(r.links.approved, 1); assert.equal(r.links.unknown, 1);
  assert.ok(!/SYNTHETIC|google/.test(JSON.stringify(r)), 'the receipt names no source');
});

test('a second run reads only what changed', async () => {
  const w = world(); await w.run(START); w.reads.length = 0;
  const same = await w.run(START);
  assert.deepEqual([same.unchanged, same.added, w.reads.length], [5, 0, 0]);
  const edited = START.map((d) => (d.n === 2 ? md(2, '# Sessions\n\nA member session ends after 30 minutes without a request.\n', { revision: 'r2' }) : d));
  const r = await w.run(edited, { asOf: '2026-01-16T00:00:00Z' });
  assert.deepEqual([r.replaced, r.unchanged, w.reads], [1, 4, [keyOf(2)]]);
  const a = await ask('After how many minutes does a member session end?', w.o);
  assert.match(a.claims[0]!.text, /30 minutes/); assert.ok(!JSON.stringify(a).includes('45 minutes'));
});

test('a new revision that nobody reviewed removes the old text and brings nothing', async () => {
  const w = world(); await w.run(START);
  const r = await w.run(START.map((d) => (d.n === 2 ? md(2, 'x y z', { revision: 'r2' }) : d)), { asOf: '2026-01-16T00:00:00Z', decisions: START.flatMap((d) => allowed(d.n)) });
  assert.equal(r.removed, 1); assert.deepEqual(w.held(), keys(1, 3, 4, 5));
});

test('a run that breaks off keeps whole sources, and the next run reads the rest', async () => {
  const w = world(); let n = 0;
  const r = await w.run(START, { before: () => { if (++n === 3) throw new DriveAccessError(503); } });
  assert.deepEqual([r.status, r.stoppedBy, r.added, r.notReached], ['interrupted', 'access_503', 2, 2]);
  assert.equal(w.held().length, 2);
  w.reads.length = 0;
  const again = await w.run(START);
  assert.deepEqual([again.status, again.unchanged, again.added, w.reads.length], ['complete', 2, 3, 3]);
  const crash = world(); let k = 0;
  const dying: LedgerEntry[] = [];
  await assert.rejects(crash.run(START, { before: () => { if (++k === 2) Object.defineProperty(crash.state, 'ledger', { get: () => { throw new Error('process dies'); }, configurable: true }); } }));
  Object.defineProperty(crash.state, 'ledger', { value: dying, writable: true });
  assert.equal(crash.held().length, 1); assert.equal((await crash.run(START)).added, 4);
});

test('one bad file does not stop the others', async () => {
  const w = world(), r = await w.run(START, { before: (k) => { if (k === keyOf(3)) throw new DriveAccessError(403); } });
  assert.deepEqual([r.status, r.added, r.failed], ['complete', 4, { access_403: 1 }]);
});

test('a withdrawal before, during and after a run leaves no text behind', async () => {
  const w = world(); await w.run(START);
  w.revoke(1);
  const r = await w.run(START, { asOf: '2026-01-16T00:00:00Z' });
  assert.equal(r.withdrawn.sources, 1); assert.equal(r.withdrawn.remaining, 0); assert.deepEqual(w.held(), keys(2, 3, 4, 5));
  const v = world(), mid = await v.run(START, { before: (k) => { if (k === keyOf(START.length)) v.revoke(5); } });
  assert.deepEqual([v.held(), mid.failed], [keys(1, 2, 3, 4), { rights_revoked: 1 }]);
  const late = world(); let last = 0;
  const x = await late.run(START, { before: () => { if (++last === 5) for (const n of [1, 2, 3, 4]) if (keyOf(n) !== late.reads.at(-1)) { late.revoke(n); break; } } });
  assert.equal(x.withdrawn.sources, 1); assert.equal(late.held().length, 4);
});

test('a source that left the register, the folder or the bin goes, and an empty register does not empty the index', async () => {
  const w = world(); await w.run(START);
  const moved = START.map((d) => (d.n === 4 ? { ...d, parents: ['SYNTHETIC-elsewhere'] } : d));
  assert.equal((await w.run(moved, { asOf: '2026-01-16T00:00:00Z' })).removed, 1);
  assert.equal((await w.run(moved.map((d) => (d.n === 5 ? { ...d, trashed: true } : d)), { asOf: '2026-01-17T00:00:00Z' })).removed, 1);
  // The approvals are still there, only the register is empty.
  const decisions = START.flatMap((d) => allowed(d.n));
  await assert.rejects(w.run([], { asOf: '2026-01-18T00:00:00Z', decisions }), /would remove 3 of 3/);
  assert.equal(w.held().length, 3);
  const seats = 'How many seats does the Harbour plan have?', session = 'After how many minutes does a member session end without a request?';
  assert.equal((await ask(session, w.o)).status, 'abstained', 'kept, but served to nobody');
  assert.deepEqual([w.store.suspended.length, w.store.halted, w.store.applied!.asOf], [3, '2026-01-18T00:00:00Z', '2026-01-17T00:00:00Z']);
  // Neither the manifest from before nor an old approval ends the halt, but a complete register does.
  await assert.rejects(w.run(moved.slice(0, 3), { asOf: '2026-01-17T12:00:00Z' }), /older than the one that was refused/);
  assert.equal((await ask(session, w.o)).status, 'abstained');
  await w.run(moved.slice(0, 3), { asOf: '2026-01-18T06:00:00Z' });
  assert.deepEqual([(await ask(session, w.o)).status, w.store.suspended.length, w.store.halted, (await ask(seats, w.o)).status], ['answered', 0, null, 'abstained']);
  await assert.rejects(w.run([], { asOf: '2026-01-18T07:00:00Z', decisions }), /would remove 3 of 3/);
  assert.equal((await w.run([], { asOf: '2026-01-18T07:00:00Z', decisions, share: 1 })).removed, 3);
});

test('a halt covers cached answers, single passages and only the sources in doubt, and a withdrawal still removes them', async () => {
  const w = world(); await w.run(START); const q = 'How many times does the relay queue retry a failed delivery?', a = await ask(q, w.o), id = a.claims[0]!.citations[0]!.chunkId, f = { reader: w.o.reader, now: NOW, ledger: w.state.ledger };
  assert.ok(w.store.recheck(id, f));
  await assert.rejects(w.run(START.slice(2), { asOf: '2026-01-16T00:00:00Z', decisions: START.flatMap((d) => allowed(d.n)) }), /not served/);
  assert.deepEqual([w.store.suspended.length, w.store.cachedAnswers, w.store.recheck(id, f), w.store.usableRevision(keyOf(1), f)], [2, 0, null, null]);
  assert.equal((await ask(q, w.o)).status, 'abstained'); assert.equal((await ask('How many seats does the Harbour plan have?', w.o)).status, 'answered');
  w.revoke(1); await assert.rejects(w.run(START.slice(2), { asOf: '2026-01-16T00:00:00Z' }), /would remove 1 of 4/, 'what was shut away is not dropped one by one');
  assert.deepEqual(w.held(), keys(2, 3, 4, 5));
});

test('an older manifest cannot bring back what a newer one removed', async () => {
  const w = world(); await w.run(START.slice(0, 3), { asOf: '2026-01-16T00:00:00Z' });
  await assert.rejects(w.run(START), /newer manifest/);
  await assert.rejects(w.run(START, { asOf: '2026-02-16T00:00:00Z' }), /future/);
});

test('files are only read from inside the export folder, and a swapped file is caught', async () => {
  const outside = join(mkdtempSync(join(tmpdir(), 'other-')), 'secret.md'); writeFileSync(outside, 'secret');
  const dir = folder([START[0]!]), set = (file: string) => { const i = JSON.parse(readFileSync(join(dir, 'export.json'), 'utf8')); i.files[0].file = file; writeFileSync(join(dir, 'export.json'), JSON.stringify(i)); };
  symlinkSync(outside, join(dir, 'files', 'link.md'));
  for (const f of ['../secret.md', outside, 'files/link.md', 'files', 'files/none.md']) {
    set(f); const e = openExport(dir), x = runExport(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ decisions: allowed(1) }), e, authority(allowed(1)));
    assert.match(Object.keys(x.notOpened).join(), /^export:/, f);
    const s = await syncResearch({ store: new EvidenceStore(':memory:'), manifest: x.manifest, decisions: allowed(1), revocations: () => [], reader: e.reader, now: () => NOW, scope: 's' });
    assert.deepEqual([s.added, x.manifest.entries.length], [0, 0], f);
  }
  set('files/1.md');
  const e = openExport(dir), decisions = allowed(1), { manifest } = runExport(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ decisions }), e, authority(decisions));
  writeFileSync(join(dir, 'files', '1.md'), 'Another text entirely.');
  const r = await syncResearch({ store: new EvidenceStore(':memory:'), manifest, decisions, revocations: () => [], reader: e.reader, now: () => NOW, scope: 's' });
  assert.deepEqual(r.failed, { digest_mismatch: 1 });
});

test('the command imports a folder, prints counts only and refuses an index inside Git', () => {
  const home = mkdtempSync(join(tmpdir(), 'sync-')), rows = START.map((d): Row => [`A-${d.n}`, d.n]);
  writeFileSync(join(home, 'register.xlsx'), writeXlsx(tabsOf(rows, rows)));
  writeFileSync(join(home, 'config.json'), JSON.stringify(config({ decisions: START.flatMap((d) => allowed(d.n)) })));
  const cli = fileURLToPath(new URL('../sync-cli.ts', import.meta.url)), run = (db: string, ...more: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, '--db', db, '--register', join(home, 'register.xlsx'), '--config', join(home, 'config.json'), '--scope', 'engineering', '--now', NOW, ...more], { encoding: 'utf8', env: { ...process.env, AXAL_DRIVE_TOKEN: '' } });
  const ok = run(join(home, 'private', 'research.db'), '--export', folder(START));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).sync.added, 5); assert.equal(JSON.parse(ok.stdout).changes, null);
  writeFileSync(join(home, 'config.json'), JSON.stringify(config({ asOf: '2026-01-16T00:00:00Z', decisions: START.flatMap((d) => allowed(d.n)) })));
  const again = START.map((d) => (d.n === 4 ? { ...d, parents: ['SYNTHETIC-elsewhere'] } : d)), next = run(join(home, 'private', 'research.db'), '--export', folder(again));
  const { changes } = JSON.parse(next.stdout); assert.deepEqual([changes.changes, changes.heldBecause, changes.unchanged], [{ held: 1 }, { content_digest_missing: 1, outside_scope: 1 }, 4]); assert.ok(!/SYNTHETIC|google|src_/.test(next.stdout));
  assert.ok(!/SYNTHETIC|google/.test(ok.stdout + ok.stderr));
  assert.match(run(fileURLToPath(new URL('./research.db', import.meta.url)), '--export', folder(START)).stderr, /outside every Git/);
  assert.match(run(join(home, 'private', 'research.db'), '--drive').stderr, /AXAL_DRIVE_TOKEN/);
  assert.equal(run(join(home, 'private', 'research.db')).status, 2);
});

test('new bytes under an old label, and an old text under a new label, are both read again', async () => {
  const w = world(); await w.run(START.slice(0, 2)); w.reads.length = 0;
  const swapped = await w.run([START[0]!, md(2, '# Sessions\n\nA member session ends after 31 minutes without a request.\n')], { asOf: '2026-01-16T00:00:00Z' });
  assert.deepEqual([swapped.replaced, w.reads], [1, [keyOf(2)]]); w.reads.length = 0;
  const renamed = await w.run([{ ...START[0]!, revision: 'r2' }, md(2, '# Sessions\n\nA member session ends after 31 minutes without a request.\n')], { asOf: '2026-01-17T00:00:00Z' });
  assert.deepEqual([renamed.replaced, w.reads, w.store.holding('research').find((h) => h.sourceId === keyOf(1))!.revision], [1, [keyOf(1)], 'r2']);
});

test('if the new revision cannot be read, the old one is not served in its place', async () => {
  const w = world(); await w.run(START);
  const r = await w.run(START.map((d) => (d.n === 2 ? { ...d, revision: 'r2' } : d)), { asOf: '2026-01-16T00:00:00Z', before: () => { throw new DriveAccessError(403); } });
  assert.deepEqual([r.failed, w.held()], [{ access_403: 1 }, keys(1, 3, 4, 5)]);
});

test('a refused manifest changes nothing, and a changed one is not accepted', async () => {
  const w = world(); await w.run(START, { asOf: '2026-01-16T00:00:00Z' });
  await assert.rejects(w.run(START.slice(0, 4)), /newer manifest/); assert.equal(w.held().length, 5);
  const e = openExport(folder(START)), decisions = START.flatMap((d) => allowed(d.n)), rows = START.map((d): Row => [`A-${d.n}`, d.n]), { manifest } = runExport(tabsOf(rows, rows), config({ asOf: '2026-01-17T00:00:00Z', decisions }), e, authority(decisions));
  await assert.rejects(syncResearch({ store: w.store, manifest: { ...manifest, entries: manifest.entries.slice(0, 4) }, decisions, revocations: () => [], reader: e.reader, now: () => NOW, scope: 'engineering' }), /digest/);
  assert.equal(w.held().length, 5);
});

test('rights that end between the last check and the write stop that source only', async () => {
  const e = openExport(folder(START.slice(0, 1))), decisions = allowed(1), { manifest } = runExport(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ decisions }), e, authority(decisions)), store = new EvidenceStore(':memory:');
  const gone = appendRevocation([], { sourceKey: keyOf(1), uses: 'all', reason: 'x', actor: 'owner', at: NOW });
  const put = store.putSource.bind(store);
  let ledger: typeof gone = [], writes = 0;
  store.putSource = (source, options) => { writes++; ledger = gone; return put(source, { ...options, ledger }); };
  const r = await syncResearch({ store, manifest, decisions, now: () => NOW, scope: 's', reader: e.reader, revocations: () => ledger });
  assert.equal(writes, 1, 'the store itself must recheck the withdrawal at publication');
  assert.deepEqual([r.failed, store.holding('research')], [{ rights_ended_during_the_run: 1 }, []]);
});

test('many denials at once are obeyed, and so is an approval that is no longer there', async () => {
  const w = world(); await w.run(START);
  const no = START.flatMap((d) => [...allowed(d.n), ...(d.n < 4 ? [{ ...allowed(d.n)[2]!, id: `no-${d.n}`, verdict: 'deny' as const }] : [])]);
  const r = await w.run(START, { asOf: '2026-01-16T00:00:00Z', decisions: no });
  assert.deepEqual([r.status, r.removed, w.held()], ['complete', 3, keys(4, 5)]);
  const lost = await w.run(START, { asOf: '2026-01-17T00:00:00Z', decisions: no.filter((d) => d.sourceKey !== keyOf(4) || d.use === 'storage'), share: 0.5 });
  assert.deepEqual([lost.unchanged, w.held()], [1, keys(5)]);
  // A denial that was recorded once is not undone by leaving it out.
  await w.run(START, { asOf: '2026-01-18T00:00:00Z' }); assert.deepEqual(w.held(), keys(4, 5));
});

test('a withdrawal is carried out before anything that can fail, also within the same check', async () => {
  const w = world(); await w.run(START, { asOf: '2026-01-15T00:00:00Z' }); w.revoke(2);
  const r = await w.run(START, { asOf: '2026-01-15T00:00:00Z' });
  assert.deepEqual([r.withdrawn.sources, r.withdrawn.remaining, w.held()], [1, 0, keys(1, 3, 4, 5)]);
  w.revoke(3); await assert.rejects(w.run(START, { asOf: '2026-01-14T00:00:00Z' }), /newer manifest/);
  assert.deepEqual(w.held(), keys(1, 4, 5));
});

test('an older run that is still reading cannot write over a newer one', async () => {
  const w = world(); let done = false;
  await assert.rejects(w.run(START.slice(0, 3), { before: () => { if (done) return; done = true; w.store.setApplied({ asOf: '2026-01-16T00:00:00Z', digest: 'sha256:newer', seq: 0 }); } }), /newer manifest was applied/);
  assert.deepEqual([w.held(), w.store.applied!.asOf], [[], '2026-01-16T00:00:00Z']);
});

test('a new scope moves every source, and the old readers lose it', async () => {
  const e = openExport(folder(START.slice(0, 1))), decisions = allowed(1), { manifest } = runExport(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ decisions }), e, authority(decisions)), store = new EvidenceStore(':memory:');
  for (const scope of ['engineering', 'founders']) await syncResearch({ store, manifest, decisions, revocations: () => [], reader: e.reader, now: () => NOW, scope });
  const count = (scope: string) => store.search('relay queue', { reader: { principal: 'p', purpose: PURPOSE, scopes: [scope], lanes: ['research'] }, now: NOW, ledger: [] }).hits.length;
  assert.deepEqual([count('engineering'), count('founders') > 0], [0, true]);
});

test('a line that is down stops the run, so nobody takes it for a finished one', async () => {
  const w = world(), g = new GoogleReader(() => 't', async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(g.listFolder('SYNTHETIC-folder'), /could not be reached/);
  const r = await w.run(START, { before: () => { throw new DriveAccessError(0); } });
  assert.deepEqual([r.status, r.stoppedBy, r.notReached], ['interrupted', 'access_0', 0]);
});

test('the command removes a withdrawn text even if the register is missing', () => {
  const home = mkdtempSync(join(tmpdir(), 'sync-')), rows: Row[] = [['A-1', 1]], dir = folder(START.slice(0, 1)), base = { decisions: allowed(1) };
  writeFileSync(join(home, 'register.xlsx'), writeXlsx(tabsOf(rows, rows)));
  const put = (more: object) => writeFileSync(join(home, 'config.json'), JSON.stringify(config({ ...base, ...more }))), db = join(home, 'research.db');
  const run = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../sync-cli.ts', import.meta.url)), '--db', db, '--register', join(home, 'register.xlsx'), '--config', join(home, 'config.json'), '--scope', 'engineering', '--now', NOW, '--export', dir], { encoding: 'utf8' });
  put({}); assert.equal(run().status, 0);
  rmSync(join(home, 'register.xlsx')); put({ revocations: appendRevocation([], { sourceKey: keyOf(1), uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW }) });
  assert.match(run().stderr, /missing/);
  const s = new EvidenceStore(db, { readOnly: true }); assert.deepEqual(s.holding('research'), []); s.close();
});

test('approvals that vanish in bulk stop the run, delete nothing and shut what is in doubt', async () => {
  const w = world(); await w.run(START);
  for (const decisions of [[], allowed(1)]) await assert.rejects(w.run(START, { asOf: '2026-01-16T00:00:00Z', decisions }), /would remove [45] of 5/);
  assert.equal(w.held().length, 5);
  assert.equal((await w.run(START, { asOf: '2026-01-16T00:00:00Z' })).unchanged, 5);
  // One approval that says something new under an old id is refused, and the others are not lost over it.
  const renewed = START.flatMap((d) => allowed(d.n).map((x) => (d.n === 5 ? { ...x, expiresAt: '2026-08-01T00:00:00Z' } : { ...x, id: `${x.id}-new` })));
  for (let i = 0; i < 2; i++) await assert.rejects(w.run(START, { asOf: '2026-01-17T00:00:00Z', decisions: renewed }), /already says something else/);
  assert.equal(w.held().length, 5); assert.equal((await ask('How many times does the relay queue retry a failed delivery?', w.o)).status, 'answered');
});

test('one file that never answers does not hold up the others, and several in a row do', async () => {
  const w = world(), r = await w.run(START, { before: (k) => { if (k === keyOf(1)) throw new DriveAccessError(0); } });
  assert.deepEqual([r.status, r.stoppedBy, r.added, w.held()], ['interrupted', 'access_0', 4, keys(2, 3, 4, 5)]);
  const many = Array.from({ length: 8 }, (_, i) => md(i + 1, `# T${i}\n\nText ${i}.\n`)), v = await world().run(many, { before: () => { throw new DriveAccessError(0); } });
  assert.deepEqual([v.status, v.failed, v.notReached], ['interrupted', { access_0: 5 }, 3]);
});

const deny = (n: number, over: object = {}): RightsDecision[] => allowed(n).map((d) => ({ ...d, id: `${d.id}-no`, verdict: 'deny', ...over }) as RightsDecision);

test('a denial under an id that was used before still removes the text', async () => {
  const w = world(); await w.run(START);
  const decisions = [...START.slice(1).flatMap((d) => allowed(d.n)), ...allowed(1).map((d) => ({ ...d, verdict: 'deny' }) as RightsDecision)];
  await w.run(START, { asOf: '2026-01-16T00:00:00Z', decisions }).catch(() => {});
  assert.ok(!w.held().includes(keyOf(1)));
});

test('a denial that is written during the run counts for files not yet read and for those already stored', async () => {
  for (const n of [1, 2]) {
    const store = new EvidenceStore(':memory:'), docs = START.slice(0, 2), e = openExport(folder(docs)), rows = docs.map((d): Row => [`A-${d.n}`, d.n]);
    let decisions = docs.flatMap((d) => allowed(d.n)), reads = 0; const { manifest } = runExport(tabsOf(rows, rows), config({ decisions }), e, authority(decisions));
    await syncResearch({ store, manifest, decisions: () => decisions, revocations: () => [], now: () => NOW, scope: 's', reader: { read: async (x, still) => { const c = await e.reader.read(x, still); if (++reads === 2) decisions = [...decisions, ...deny(n)]; return c; } } });
    assert.deepEqual(store.holding('research').map((h) => h.sourceId), [keyOf(n === 1 ? 2 : 1)]);
  }
});

test('an older manifest is refused and shuts nothing away', async () => {
  const w = world(); await w.run(START, { asOf: '2026-01-16T00:00:00Z' });
  await assert.rejects(w.run(START.slice(0, 1), { asOf: '2026-01-14T00:00:00Z' }), /newer manifest/);
  assert.deepEqual([w.held().length, w.store.suspended, w.store.halted], [5, [], null]);
});

test('an empty register does not empty an index of one source', async () => {
  const w = world(); await w.run(START.slice(0, 1));
  await assert.rejects(w.run([], { asOf: '2026-01-16T00:00:00Z', rows: [], decisions: allowed(1) }), /would remove 1 of 1/);
  assert.deepEqual([w.held(), w.store.suspended], [keys(1), keys(1)]);
});

test('the command removes a denied text even if the register is missing', () => {
  const home = mkdtempSync(join(tmpdir(), 'sync-')), rows: Row[] = [['A-1', 1]], dir = folder(START.slice(0, 1)), db = join(home, 'research.db');
  writeFileSync(join(home, 'register.xlsx'), writeXlsx(tabsOf(rows, rows)));
  const put = (decisions: RightsDecision[]) => writeFileSync(join(home, 'config.json'), JSON.stringify(config({ decisions })));
  const run = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../sync-cli.ts', import.meta.url)), '--db', db, '--register', join(home, 'register.xlsx'), '--config', join(home, 'config.json'), '--scope', 'engineering', '--now', NOW, '--export', dir], { encoding: 'utf8' });
  put(allowed(1)); assert.equal(run().status, 0);
  put([...allowed(1), ...deny(1)]); rmSync(join(home, 'register.xlsx')); assert.match(run().stderr, /missing/);
  const s = new EvidenceStore(db, { readOnly: true }); assert.deepEqual(s.holding('research'), []); s.close();
});

test('a manifest from before a pair review was taken back removes the source and does not read it again', async () => {
  const w = world(), docs = START.slice(0, 2), decisions = docs.flatMap((d) => allowed(d.n)), rows = docs.map((d): Row => [`A-${d.n}`, d.n]), e = openExport(folder(docs));
  const { digest: _d, ...plain } = runExport(tabsOf(rows, rows), config({ decisions }), e, authority(decisions)).manifest, review = digestOf('an invented review');
  const body = { ...plain, entries: plain.entries.map((x) => (x.sourceKey === keyOf(2) ? { ...x, linkedBy: [review], linkedUntil: '2026-02-01T00:00:00Z' } : x)) }, manifest = { ...body, digest: digestOf(body) }, gone = new Set<string>(), reads: string[] = [];
  const sync = () => syncResearch({ store: w.store, manifest, decisions, revocations: () => [], now: () => NOW, scope: 'engineering', maxRemovedShare: 1, withdrawnReviews: () => gone, reader: { read: async (x, still) => { reads.push(x.sourceKey); return e.reader.read(x, still); } } });
  await sync();
  assert.deepEqual(w.held(), keys(1, 2));
  gone.add(review); reads.length = 0;
  const r = await sync();
  assert.deepEqual([w.held(), r.removed, r.failed, reads], [keys(1), 1, {}, []]);
});
