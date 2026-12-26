import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GDOC } from '../content.ts';
import { runExport } from '../cli.ts';
import { openExport, readInside, type FileReader } from '../export.ts';
import { ingest } from '../ingest.ts';
import { privateDir, privateFile } from '../private-output.ts';
import { appendRevocation, type LedgerEntry } from '../revocations.ts';
import { linksOf } from '../links.ts';
import { allowRag, AS_OF, config, keyOf, ROOT, tabsOf, url, type Row } from './synthetic.ts';
import { writeZip } from './zip-writer.ts';

const entry = (over: object = {}) => ({ file: 'a.md', locator: url(1), revision: 'r1', mimeType: 'text/markdown', parents: [ROOT], isShortcut: false, trashed: false, ...over });
function folder(files: object[], over: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'export-')); writeFileSync(join(dir, 'a.md'), 'text');
  writeFileSync(join(dir, 'export.json'), JSON.stringify({ schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files, ...over }));
  return dir;
}

const PRIVATE = 'secret text nobody approved';
/** Three approved files and one of every kind that must stay shut, each with a file that is really there. */
function mixed() {
  const files = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => entry({ locator: url(n), file: `${n}.md`, ...(n === 5 ? { parents: ['SYNTHETIC-elsewhere'] } : {}), ...(n === 6 ? { trashed: true } : {}) }));
  const dir = folder(files); for (const f of files) writeFileSync(join(dir, f.file), f.file === '1.md' || f.file === '8.md' ? 'fine' : PRIVATE);
  const rows: Row[] = [1, 2, 3, 4, 5, 6, 8].map((n) => [`A-${n}`, n]), evidence = rows.filter((r) => r[0] !== 'A-4');
  const decisions = [1, 2, 3, 4, 5, 6, 7, 8].flatMap((n) => allowRag(n)).filter((d) => d.sourceKey !== keyOf(2) || d.use === 'storage');
  const ledger = appendRevocation([], { sourceKey: keyOf(3), uses: 'all', reason: 'withdrawn', actor: 'owner', at: '2026-01-01T00:00:00Z' });
  return { dir, tabs: tabsOf(rows, evidence), decisions, ledger };
}
const counting = () => { const opened: string[] = []; const read: FileReader = (d, name, still) => { opened.push(name); return readInside(d, name, still); }; return { opened, read }; };

test('files that are denied, unmatched, withdrawn, outside the folders or in the bin are never opened', async () => {
  const x = mixed(), c = counting(), e = openExport(x.dir, c.read), cfg = config({ decisions: x.decisions, revocations: x.ledger });
  assert.deepEqual([c.opened, e.observations.length, e.observations.some((o) => 'contentDigest' in o)], [[], 8, false], 'the index alone opens nothing');
  const r = runExport(x.tabs, cfg, e, { decisions: () => x.decisions, revocations: () => x.ledger, now: () => AS_OF });
  // 2 may be stored but not indexed, 3 was withdrawn, 4 has no evidence row, 5 lies elsewhere, 6 is in the bin, 7 is in no register.
  assert.deepEqual([c.opened.sort(), r.notOpened], [['1.md', '8.md'], { rights_unknown: 1 }]);
  assert.deepEqual(r.manifest.entries.map((n) => [n.sourceKey, n.contentDigest !== null]).sort(), [[keyOf(1), true], [keyOf(8), true]].sort());
  assert.deepEqual(r.manifest.quarantine.find((q) => q.sourceKey === keyOf(2))!.reasons, ['content_digest_missing']);
  c.opened.length = 0;
  const got = await ingest({ manifest: r.manifest, decisions: x.decisions, revocations: () => x.ledger, reader: e.reader, now: () => AS_OF });
  assert.deepEqual([got.sources.length, c.opened], [2, r.manifest.entries.map((n) => (n.sourceKey === keyOf(1) ? '1.md' : '8.md'))]);
  // Asked for directly, a file without a digest from the second step stays shut.
  await assert.rejects(e.reader.read({ ...r.manifest.entries[0]!, locator: 'drive:SYNTHETIC-file-2' }, () => {}), /not approved/);
  await assert.rejects(e.reader.read({ locator: 'drive:SYNTHETIC-file-9' } as never, () => {}), /no reader/);
  assert.equal(c.opened.length, 2);
});

test('a withdrawal that arrives between two files, or while one is read, stops the reading there', () => {
  const x = mixed(), c = counting(), rights = x.decisions.filter((d) => [keyOf(1), keyOf(8)].includes(d.sourceKey)); let ledger: LedgerEntry[] = [];
  const e = openExport(x.dir, (d, name, still) => { const b = c.read(d, name, still); ledger = appendRevocation(ledger, { sourceKey: keyOf(name === '1.md' ? 8 : 1), uses: 'all', reason: 'x', actor: 'o', at: AS_OF }); return b; });
  const r = runExport(x.tabs, config({ decisions: rights }), e, { decisions: () => rights, revocations: () => ledger, now: () => AS_OF });
  assert.deepEqual([c.opened.length, r.notOpened], [1, { rights_revoked: 1 }]);
  const big = folder([entry({ file: 'big.md' })]); writeFileSync(join(big, 'big.md'), Buffer.alloc(3 << 20, 'a')); let asked = 0;
  assert.throws(() => readInside(big, 'big.md', () => { if (++asked === 2) throw new Error('withdrawn'); }), /withdrawn/);
  assert.equal(asked, 2, 'asked again before every megabyte');
});

test('nothing outside the folder, and nothing but plain files with one name, is opened', () => {
  const outside = join(mkdtempSync(join(tmpdir(), 'other-')), 's.md'); writeFileSync(outside, 'secret');
  const dir = folder([]), refused = (name: string, why: RegExp) => assert.throws(() => readInside(dir, name), why, name);
  symlinkSync(outside, join(dir, 'link.md')); symlinkSync(join(outside, '..'), join(dir, 'way')); linkSync(outside, join(dir, 'twin.md')); execFileSync('mkfifo', [join(dir, 'pipe')]);
  for (const f of ['link.md', 'way/s.md', `../${dir.split('/').at(-1)}/a.md`, outside, '']) refused(f, /leaves the folder/);
  for (const f of ['twin.md', 'pipe', 'way/..']) refused(f, /not a regular file|leaves the folder/);
  refused('none.md', /missing/);
  assert.equal(new TextDecoder().decode(readInside(dir, 'a.md')), 'text');
  // A refused file holds up nothing else.
  const two = folder([entry(), entry({ locator: url(8), file: '../s.md' })]), rights = [1, 8].flatMap((n) => allowRag(n)), rows: Row[] = [['A-1', 1], ['A-8', 8]];
  const r = runExport(tabsOf(rows, rows), config({ decisions: rights }), openExport(two), { decisions: () => rights, revocations: () => [], now: () => AS_OF });
  assert.deepEqual(r.notOpened, { 'export: a file name leaves the folder': 1 });
});

test('a file swapped or changed while it is read is not used', () => {
  const dir = folder([]), other = join(dir, 'b.md'); writeFileSync(other, 'text');
  assert.throws(() => readInside(dir, 'a.md', () => renameSync(other, join(dir, 'a.md'))), /replaced|changed/);
  assert.throws(() => readInside(dir, 'a.md', () => writeFileSync(join(dir, 'a.md'), 'longer text')), /changed/);
});

test('a private place is outside Git, is no link and belongs to nobody else', () => {
  const home = mkdtempSync(join(tmpdir(), 'private-')), repo = join(home, 'repo'); mkdirSync(join(repo, '.git'), { recursive: true }); mkdirSync(join(repo, 'in'));
  symlinkSync(join(repo, 'in'), join(home, 'way')); symlinkSync(join(repo, 'nowhere'), join(home, 'broken'));
  for (const p of [join(repo, 'x.db'), join(home, 'way', 'x.db'), join(home, 'way', 'new', 'x.db')]) assert.throws(() => privateFile(p, { create: true }), /outside every Git/, p);
  assert.throws(() => privateFile(join(home, 'broken', 'x.db'), { create: true }), /broken link/);
  const bare = join(home, 'bare.git'); for (const d of ['objects', 'refs']) mkdirSync(join(bare, d), { recursive: true }); writeFileSync(join(bare, 'HEAD'), 'ref');
  assert.throws(() => privateFile(join(bare, 'x.db'), { create: true }), /outside every Git/);
  const ok = join(home, 'mine'), db = privateFile(join(ok, 'x.db'), { create: true });
  assert.deepEqual([statSync(ok).mode & 0o777, statSync(db).mode & 0o777], [0o700, 0o600]);
  writeFileSync(join(repo, 'in', 'target'), ''); symlinkSync(join(repo, 'in', 'target'), join(ok, 'link.db')); linkSync(join(repo, 'in', 'target'), join(ok, 'twin.db'));
  for (const f of ['link.db', 'twin.db']) assert.throws(() => privateFile(join(ok, f), { create: true }), /is a link/, f);
  symlinkSync(join(repo, 'in', 'target'), join(ok, 'y.db-journal')); assert.throws(() => privateFile(join(ok, 'y.db'), { create: true }), /is a link/);
  assert.throws(() => privateFile(join(ok, 'none.json')), /missing/); assert.throws(() => privateDir(tmpdir()), /of your own/);
  assert.ok(!existsSync(join(repo, 'x.db')) && !existsSync(join(repo, 'in', 'new')));
});

test('an index of another version, with a repeated source or an incomplete entry is refused', () => {
  assert.throws(() => openExport(folder([entry()], { schemaVersion: 'intake-export/2' })), /unknown index version/);
  assert.throws(() => openExport(folder([entry(), entry({ locator: `${url(1)}?usp=sharing` })])), /listed twice/);
  for (const over of [{ revision: '' }, { parents: 'x' }, { trashed: undefined }, { locator: 'nowhere' }]) assert.throws(() => openExport(folder([entry(over)])), /incomplete/);
});

test('links are found in text, in a Google document and in a Word file, each in one spelling', () => {
  const c = (body: Uint8Array | object, mimeType: string) => ({ revision: 'r', trashed: false, mimeType, body }), block = (text: string) => ({ blocks: [{ text, heading: [], locator: { kind: 'lines' as const, start: 1, end: 1 } }], warnings: [] });
  assert.deepEqual(linksOf(c(new Uint8Array(), 'text/markdown'), block(`See (https://arxiv.org/abs/2401.00001v2), and ${url(3)}.`)), ['arxiv:2401.00001', 'drive:SYNTHETIC-file-3']);
  assert.deepEqual(linksOf(c({ body: [{ textRun: { textStyle: { link: { url: url(4) } } } }, { richLink: { richLinkProperties: { uri: url(4) } } }] }, GDOC), block('no link here')), ['drive:SYNTHETIC-file-4']);
  const rels = `<Relationships><Relationship Id="a" Target="${url(5)}?a=1&amp;b=2" TargetMode="External"/><Relationship Id="b" Target="https://internal.example/styles.xml"/></Relationships>`;
  assert.deepEqual(linksOf(c(new Uint8Array(writeZip({ 'word/_rels/document.xml.rels': rels })), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), block('none')), ['drive:SYNTHETIC-file-5']);
});

test('one file cannot stand for two sources, by its name, a second spelling or a link', () => {
  const two = (file: string) => folder([entry(), entry({ locator: url(2), file })]);
  for (const f of ['a.md', './a.md']) assert.throws(() => openExport(two(f)), /listed for two sources/);
  assert.throws(() => openExport(folder([entry({ file: 'gone.md' }), entry({ locator: url(2), file: './gone.md' })])), /listed for two sources/, 'also before the file is there');
  const hard = two('b.md'); linkSync(join(hard, 'a.md'), join(hard, 'b.md')); assert.throws(() => openExport(hard), /listed for two sources/);
  const dir = folder([entry({ file: 'link.md' })]); writeFileSync(join(dir, 'denied.md'), PRIVATE); symlinkSync(join(dir, 'denied.md'), join(dir, 'link.md'));
  mkdirSync(join(dir, 'real')); writeFileSync(join(dir, 'real', 'x.md'), PRIVATE); symlinkSync(join(dir, 'real'), join(dir, 'way'));
  for (const f of ['link.md', 'way/x.md']) assert.throws(() => readInside(dir, f), /through a link/);
  assert.equal(new TextDecoder().decode(readInside(dir, './real/x.md')), PRIVATE);
});

test('a folder that others can write to is refused, and one they can only read is locked', () => {
  const at = (mode: number) => { const d = mkdtempSync(join(tmpdir(), 'mode-')); chmodSync(d, mode); return d; };
  for (const m of [0o777, 0o770, 0o702]) { const d = at(m); assert.throws(() => privateDir(d), /others can write/); assert.equal(statSync(d).mode & 0o777, m); }
  const d = at(0o755); privateDir(d); assert.equal(statSync(d).mode & 0o777, 0o700);
});
