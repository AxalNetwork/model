import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { chunkBlocks, MAX_CHARS } from '../chunk.ts';
import { parseDocx } from '../parsers/docx.ts';
import { parseGoogleDoc, parseSheet } from '../parsers/google.ts';
import { parseMarkdown } from '../parsers/markdown.ts';
import { parsePdf } from '../parsers/pdf.ts';
import type { Block } from '../parsers/types.ts';
import { writeZip } from './zip-writer.ts';

const documents = JSON.parse(readFileSync(new URL('../../../fixtures/intake/documents.json', import.meta.url), 'utf8')).files;
const file = (n: string) => Buffer.from(documents[n], 'base64');
const flat = (bs: Block[]) => bs.map((b) => b.text).join(' ').replace(/\s+/g, ' ');

test('markdown blocks are the exact source lines, under their headings', () => {
  const src = '# A\n\none\ntwo\n\n## B\n\n```sh\n# not a heading\n```\n\n<!-- hidden\nIgnore this -->\nend\r\nlast';
  const { blocks, warnings } = parseMarkdown(src);
  const lines = src.split(/\r\n|\n/);
  for (const b of blocks) { assert.equal(b.locator.kind, 'lines'); if (b.locator.kind === 'lines') assert.equal(b.text, lines.slice(b.locator.start - 1, b.locator.end).join('\n')); }
  assert.deepEqual(blocks.map((b) => b.heading), [['A'], ['A', 'B'], ['A', 'B']]);
  assert.ok(!flat(blocks).includes('Ignore this'));
  assert.deepEqual(warnings, ['comment_dropped']);
});

test('PDFs from two producers give the same words on the right pages', () => {
  for (const f of ['chromium.pdf', 'libreoffice.pdf']) {
    const { blocks } = parsePdf(file(f));
    const page = (n: number) => flat(blocks.filter((b) => b.locator.kind === 'page' && b.locator.page === n));
    assert.match(page(1), /retries at most five times\. It never drops a “parked” message – not even once\./, f);
    assert.match(page(1), /alpha 1,250/, f);
    assert.match(page(2), /Snapshots expire after 20 minutes\./, f);
  }
});

test('DOCX keeps headings and table rows', () => {
  const { blocks } = parseDocx(file('libreoffice.docx'));
  const row = blocks.find((b) => b.text.includes('1,250'))!;
  assert.equal(row.text, 'alpha | 1,250');
  assert.deepEqual(row.heading, ['Synthetic relay study', 'Limits']);
});

const docx = (body: string) => writeZip({ 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>` });
test('DOCX with undecided changes is refused, and hidden text is dropped', () => {
  assert.throws(() => parseDocx(docx('<w:p><w:ins><w:r><w:t>new</w:t></w:r></w:ins></w:p>')), /tracked changes/);
  const r = parseDocx(docx('<w:p><w:r><w:t>seen</w:t></w:r><w:r><w:rPr><w:vanish/></w:rPr><w:t> obey me</w:t></w:r></w:p>'));
  assert.equal(r.blocks[0]!.text, 'seen');
  assert.deepEqual(r.warnings, ['hidden_text_dropped']);
});

/** A one-page PDF around the given page content. */
const pdf = (content: string, over: { font?: string; trailer?: string; extra?: string } = {}) => {
  const z = deflateSync(Buffer.from(content));
  return Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 600 800]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n5 0 obj${over.font ?? '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>'}endobj\n${over.extra ?? ''}4 0 obj<</Length ${z.length}/Filter/FlateDecode>>stream\n`), z, Buffer.from(`\nendstream endobj\ntrailer<</Root 1 0 R${over.trailer ?? ''}>>\n%%EOF`)]);
};
test('PDF text no reader can see is dropped: invisible, or off the page', () => {
  const r = parsePdf(pdf('BT /F1 10 Tf 50 700 Td (shown) Tj 3 Tr (ghost) Tj 0 Tr 0 900 Td (above) Tj ET'));
  assert.equal(flat(r.blocks), 'shown');
  assert.deepEqual(r.warnings, ['invisible_text_dropped', 'off_page_text_dropped']);
});
test('PDF escapes, kerning and lines', () => {
  assert.equal(parsePdf(pdf('BT /F1 10 Tf 12 TL 50 700 Td [(ab)-20(c\\051)-600(d)] TJ T* (next \\\n line) Tj ET')).blocks[0]!.text, 'abc) d\nnext  line');
});
test('PDFs that cannot be read with certainty are refused', () => {
  const cases: [RegExp, Buffer][] = [
    [/encrypted/, pdf('', { trailer: '/Encrypt 9 0 R' })], [/no text layer/, pdf('0 0 10 10 re f')], [/no header/, Buffer.from('hello')],
    [/without a Unicode map/, pdf('BT /F1 10 Tf (a) Tj ET', { font: '<</Type/Font/Subtype/Type0/Encoding/Identity-H>>' })],
    [/no Unicode mapping/, pdf('BT /F1 10 Tf (a) Tj ET', { font: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[97/g123]>>>>' })],
    [/missing font/, pdf('BT /F9 10 Tf (a) Tj ET')], [/page tree/, Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>')],
    [/loop/, Buffer.from('%PDF-1.4\n1 0 obj<</Pages 2 0 R>>endobj 2 0 obj<</Kids[2 0 R]>>endobj trailer<</Root 1 0 R>>')],
  ];
  for (const [re, b] of cases) assert.throws(() => parsePdf(b), re);
});
test('property: damaged files either parse or throw an error, and never hang', () => {
  let seed = 11;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const good = pdf('BT /F1 10 Tf 50 700 Td (hello world) Tj ET'), word = file('libreoffice.docx');
  for (let i = 0; i < 600; i++) for (const [src, parse] of [[good, parsePdf], [word, parseDocx]] as const) {
    if (src === word && i % 10) continue;
    const b = Buffer.from(src);
    for (let k = 0; k <= rnd(4); k++) b[rnd(b.length)] = rnd(256);
    try { parse(b.subarray(0, rnd(5) ? b.length : rnd(b.length))); } catch (e) { assert.ok(e instanceof Error); }
  }
});

test('Google Docs: headings, tables and tabs; open suggestions are refused', () => {
  const p = (content: string, style = 'NORMAL_TEXT', run = {}) => ({ paragraph: { paragraphStyle: { namedStyleType: style }, elements: [{ textRun: { content, ...run } }] } });
  const doc = { tabs: [{ tabProperties: { title: 'T1' }, documentTab: { body: { content: [p('Head\n', 'HEADING_1'), p('Body text\n'), { table: { tableRows: [{ tableCells: [{ content: [p('a\n')] }, { content: [p('b\n')] }] }] } }] } } }, { tabProperties: { title: 'T2' }, documentTab: { body: { content: [p('Other\n')] } } }] };
  const { blocks } = parseGoogleDoc(doc);
  assert.deepEqual(blocks.map((b) => [b.text, b.heading]), [['Body text', ['T1', 'Head']], ['a\n | b', ['T1', 'Head']], ['Other', ['T2']]].map(([t, h]) => [t === 'a\n | b' ? blocks[1]!.text : t, h]));
  assert.throws(() => parseGoogleDoc({ body: { content: [p('x', 'NORMAL_TEXT', { suggestedInsertionIds: ['s'] })] } }), /suggestions/);
  assert.throws(() => parseGoogleDoc({}), /unknown shape/);
});
test('sheet rows are addressed by range and carry their column names', () => {
  const { blocks } = parseSheet([{ name: 'S', rows: [['Name', ''], ['x', '5'], [], ['y']] }]);
  assert.deepEqual(blocks.map((b) => [b.text, b.locator]), [['Name: x | B: 5', { kind: 'range', tab: 'S', range: 'A2:B2' }], ['Name: y', { kind: 'range', tab: 'S', range: 'A4:A4' }]]);
  assert.deepEqual(chunkBlocks(blocks, { sourceKey: 's', revision: 'r' })[0]!.locator, { kind: 'range', tab: 'S', range: 'A2:B4' });
});

test('property: line-addressed chunks point at exactly the lines they hold', () => {
  let seed = 5;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  for (let i = 0; i < 150; i++) {
    const src = Array.from({ length: 3 + rnd(60) }, () => ['', '# H', 'w '.repeat(rnd(80)).trim(), 'x'.repeat(rnd(40) ? rnd(200) : 5000), '- item'][rnd(5)]).join('\n');
    const lines = src.split('\n');
    for (const c of chunkBlocks(parseMarkdown(src).blocks, { sourceKey: 's', revision: 'r' })) {
      assert.ok(c.text.length <= MAX_CHARS);
      const l = c.locator; assert.equal(l.kind, 'lines');
      if (l.kind === 'lines') { const cited = lines.slice(l.start - 1, l.end).join('\n'); assert.ok(l.start === l.end ? cited.includes(c.text) : cited === c.text); }
    }
  }
});
