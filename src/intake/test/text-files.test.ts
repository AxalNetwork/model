import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { IntakeError, sha256 } from '../canonical.ts';
import { chunkBlocks } from '../chunk.ts';
import { runIntake } from '../cli.ts';
import { GDOC, GSHEET, parseContent } from '../content.ts';
import { ingest } from '../ingest.ts';
import { readRows } from '../parsers/csv.ts';
import { describeLocator } from '../parsers/types.ts';
import { allowRag, AS_OF, config, keyOf, observe, tabsOf } from './synthetic.ts';
import { writeXlsx, writeZip } from './zip-writer.ts';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', PDF = 'application/pdf', CSV = 'text/csv', TSV = 'text/tab-separated-values';
const documents = JSON.parse(readFileSync(new URL('../../../fixtures/intake/documents.json', import.meta.url), 'utf8')).files as Record<string, string>;
const read = (mimeType: string, body: string | Uint8Array | object) => parseContent({ revision: 'r1', trashed: false, mimeType, body: typeof body === 'string' ? new Uint8Array(Buffer.from(body)) : body });
const refused = (mimeType: string, body: string | Uint8Array | object, why: RegExp) => assert.throws(() => read(mimeType, body), (e) => e instanceof IntakeError && why.test(e.message), String(why));

test('a CSV or TSV file becomes rows beside their column names, each with its place', () => {
  const want = [['Company: Northwind | Stage: seed | Note: two "leads", one offer', 'table!A2:C2'], ['Company: Lumen | Note: first line\nsecond line', 'table!A4:C4']];
  const csv = 'Company,Stage,Note\r\nNorthwind,seed,"two ""leads"", one offer"\r\n\r\nLumen,,"first line\nsecond line"\r\n';
  const tsv = '\uFEFFCompany\tStage\tNote\nNorthwind\tseed\t"two ""leads"", one offer"\n\nLumen\t\t"first line\nsecond line"\n\n\n';
  for (const r of [read(CSV, csv), read(TSV, tsv)]) assert.deepEqual(r.blocks.map((b) => [b.text, describeLocator(b.locator)]), want);
  assert.deepEqual(readRows('a,b,\n1,2,', ','), [['a', 'b', ''], ['1', '2', '']], 'an empty last cell counts');
  assert.deepEqual(readRows('\n\n', ','), []);
  assert.equal(read(CSV, '').blocks.length, 0);
});

test('a CSV file that leaves room for a guess is refused', () => {
  refused(CSV, 'a,b\n1,2\n3', /different numbers/);
  refused(CSV, 'a,b\n1,2,3', /different numbers/);
  refused(CSV, 'a,b\n1,"2', /not closed/);
  refused(CSV, 'a,b\n1,"2"x', /after a quoted/);
  refused(CSV, 'a,b\n1,x"2"', /quote inside/);
  refused(CSV, 'a;b\n1;2', /another separator/);
  refused(CSV, 'a\tb\n1\t2', /another separator/);
  refused(TSV, 'a,b\n1,2', /another separator/);
  refused(CSV, 'Amount,amount \n1,2', /no name of its own/);
  refused(CSV, 'a,\n1,2', /no name of its own/);
  refused(CSV, '\na,b\n1,2', /first line is empty/);
});

test('text in another encoding, or no text at all, is refused with its reason', () => {
  for (const type of ['text/markdown', 'text/plain', CSV, TSV]) {
    refused(type, new Uint8Array(Buffer.from('\uFEFFplan', 'utf16le')), /UTF-16/);
    refused(type, new Uint8Array([0xfe, 0xff, 0, 65]), /UTF-16/);
    refused(type, new Uint8Array(Buffer.from('caf\xe9', 'latin1')), /not written as UTF-8/);
    refused(type, 'a\0b', /control characters/);
  }
  refused('text/plain', new Uint8Array(gzipSync('plan')), /UTF-8|control/);
  assert.equal(read('text/plain', 'caf\u00e9\tand\ftea').blocks.length, 1);
});

test('a small file that asks for a huge table or endless text is refused early', () => {
  const sheet = (rows: string) => new Uint8Array(writeZip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="s" r:id="r0"/></sheets></workbook>', 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r0" Target="worksheets/s.xml"/></Relationships>', 'xl/worksheets/s.xml': `<worksheet><sheetData>${rows}</sheetData></worksheet>` }));
  const last = (n: number) => Array.from({ length: n }, (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}"><v>1</v></c></row>`).join('');
  refused(XLSX, sheet(last(400)), /xlsx: too many cells/);
  assert.equal(read(XLSX, sheet(last(3))).blocks.length, 2, 'one wide row is no fault');
  refused(CSV, ','.repeat(5_000_001), /csv: too many cells/);
  refused('text/markdown', 'x\n\n'.repeat(250_001), /too much text/);
  refused('text/plain', 'x'.repeat(40_000_001), /too much text/);
  refused(DOCX, new Uint8Array(writeZip({ 'word/document.xml': `<w:document><w:body>${'<w:sdt><w:sdtContent>'.repeat(300)}` })), /xml: too deep/);
});

test('files damaged in 900 ways are read or refused in fixed words that never quote them', () => {
  let seed = 7; const some = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const word = 'Quillfeather', files: [string, Buffer][] = [
    [PDF, Buffer.from(documents['chromium.pdf']!, 'base64')], [PDF, Buffer.from(documents['libreoffice.pdf']!, 'base64')], [DOCX, Buffer.from(documents['libreoffice.docx']!, 'base64')],
    [DOCX, writeZip({ 'word/document.xml': `<w:document><w:body><w:p><w:r><w:t>${word}</w:t></w:r></w:p></w:body></w:document>` })], [XLSX, writeXlsx([{ name: word, rows: [['Name', 'Seats'], [word, '14']] }])], [CSV, Buffer.from(`Name,"Seats"\n${word},"14"\n`)],
  ];
  const reasons = new Set<string>();
  for (const [type, whole] of files) for (let i = 0; i < 150; i++) {
    const b = Buffer.from(i % 3 ? whole : whole.subarray(0, some(whole.length)));
    if (i % 3) for (let k = 0; k <= i % 4; k++) b[some(b.length)] = some(256);
    try { read(type, new Uint8Array(b)); } catch (e) { assert.ok(e instanceof IntakeError, `${type} ${i}: ${String(e)}`); reasons.add(e.message); }
  }
  for (const r of ['zip: compressed data is damaged or larger than it says', 'pdf: compressed data is damaged', 'csv: a quoted field is not closed']) assert.ok(reasons.has(r), r);
  for (const r of reasons) assert.match(r, /^(?:pdf|zip|xml|xlsx|docx|csv|text): [a-zA-Z0-9 ,'-]+$/);
  assert.ok(![...reasons].some((r) => r.includes(word) || /damaged, or not what/.test(r) && /^file/.test(r)));
  // Answers of the Google APIs in a form that nobody expected.
  refused(GDOC, { body: { content: [{ paragraph: { elements: word } }] } }, /^google doc: (?:damaged, or not what its type says|unknown shape)$/);
  refused(GSHEET, {}, /^google sheet: damaged/);
});

test('the same file always gives the same passages, and another revision or source gives others', () => {
  const src = '# Fund\n\nThe invented fund reserves 40% for later rounds.\n\n## Terms\n\nA right ends after 30 days.\n', csv = 'Company,Stage\nNorthwind,seed\nLumen,growth\n';
  const ids = (type: string, body: string, sourceKey = 'src_a', revision = 'r1') => chunkBlocks(read(type, body).blocks, { sourceKey, revision }).map((c) => c.id);
  for (const [type, body] of [['text/markdown', src], [CSV, csv]] as const) {
    assert.deepEqual(ids(type, body), ids(type, body));
    assert.deepEqual(ids(type, body.replace(/\n/g, '\r\n')), ids(type, body), 'line ends are no content');
    for (const other of [ids(type, body, 'src_b'), ids(type, body, 'src_a', 'r2'), ids(type, body.replace(/seed|40%/, '41%'))]) assert.notEqual(other[0], ids(type, body)[0]);
  }
  assert.deepEqual(ids(CSV, csv), ['chk_e58926ab7334deb31e94f18e6b338fa1'], 'pinned: another id would orphan every stored passage');
});

test('an unreadable file is held back with its reason and gives no passage', async () => {
  const run = async (mimeType: string, body: Uint8Array) => {
    const decisions = allowRag(1), { manifest } = runIntake(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ observations: [observe(1, { mimeType, contentDigest: sha256(body) })], decisions }));
    return ingest({ manifest, decisions, revocations: () => [], now: () => AS_OF, reader: { read: async () => ({ revision: 'r1', trashed: false, mimeType, body }) } });
  };
  const bad = await run(CSV, new Uint8Array(Buffer.from('a,b\n1,"private words')));
  assert.deepEqual([bad.sources, bad.outcomes], [[], [{ sourceKey: keyOf(1), status: 'quarantined', reason: 'csv: a quoted field is not closed' }]]);
  const good = await run(CSV, new Uint8Array(Buffer.from('Company,Stage\nNorthwind,seed\n')));
  assert.deepEqual([good.outcomes[0]!.status, good.sources[0]!.chunks[0]!.text], ['ingested', 'Company: Northwind | Stage: seed']);
});
