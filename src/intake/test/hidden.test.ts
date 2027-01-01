import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoogleContentReader, GSHEET, parseContent } from '../content.ts';
import { GoogleReader } from '../drive.ts';
import { parseDocx } from '../parsers/docx.ts';
import { parseMarkdown } from '../parsers/markdown.ts';
import { readXlsx } from '../xlsx.ts';
import { writeZip } from './zip-writer.ts';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const cell = (ref: string, v: string) => `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
const book = writeZip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="Open" r:id="r0"/><sheet name="Secret" state="hidden" r:id="r1"/><sheet name="Deeper" state="veryHidden" r:id="r1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r0" Target="worksheets/a.xml"/><Relationship Id="r1" Target="worksheets/b.xml"/></Relationships>',
  'xl/worksheets/a.xml': `<worksheet><cols><col min="2" max="2" hidden="1"/></cols><sheetData><row r="1">${cell('A1', 'Name')}${cell('B1', 'Pay')}${cell('C1', 'Limit')}</row><row r="2" hidden="1">${cell('A2', 'ghost')}</row><row r="3">${cell('A3', 'relay')}${cell('B3', '777')}${cell('C3', '5')}</row></sheetData></worksheet>`,
  'xl/worksheets/b.xml': `<worksheet><sheetData><row r="1">${cell('A1', 'Band')}</row><row r="2">${cell('A2', 'hidden salary')}</row></sheetData></worksheet>`,
});

test('an indexed workbook leaves out hidden sheets, rows and columns, and keeps its addresses', () => {
  const r = parseContent({ revision: 'r1', trashed: false, mimeType: XLSX, body: new Uint8Array(book) });
  assert.deepEqual(r.blocks.map((b) => [b.text, b.locator]), [['Name: relay | Limit: 5', { kind: 'range', tab: 'Open', range: 'A3:C3' }]]);
  assert.deepEqual(r.warnings, ['hidden_cells_dropped']);
});
test('a register keeps hidden rows, so a filter left on does not change its counts', () => {
  const tabs = readXlsx(book);
  assert.deepEqual(tabs.map((t) => t.name), ['Open', 'Secret', 'Deeper']);
  assert.equal(tabs[0]!.rows[1]![0], 'ghost');
});
test('Google Sheets drops the same things', async () => {
  const meta = { sheets: [{ properties: { title: 'Open', sheetType: 'GRID' }, data: [{ rowMetadata: [{}, { hiddenByFilter: true }, {}], columnMetadata: [{}, { hiddenByUser: true }, {}] }] }, { properties: { title: 'Secret', sheetType: 'GRID', hidden: true } }] };
  const answer = (url: string) => (url.includes('values:batchGet') ? { valueRanges: [{ values: [['Name', 'Pay', 'Limit'], ['ghost', '1', '2'], ['relay', '777', '5']] }] } : url.includes('sheets.googleapis') ? meta : { id: 'SYNTHETIC-sheet', name: 'n', mimeType: GSHEET, version: '1', modifiedTime: 't' });
  const g = new GoogleReader(() => 't', async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(answer(url)), arrayBuffer: async () => new ArrayBuffer(0) }));
  const r = parseContent(await new GoogleContentReader(g).read({ locator: 'drive:SYNTHETIC-sheet', revision: 'v1@t' } as never, () => {}));
  assert.deepEqual([r.blocks.map((b) => b.text), r.warnings], [['Name: relay | Limit: 5'], ['hidden_cells_dropped']]);
});

test('Sheets admission is rechecked after metadata and merges never supply exact columns', async () => {
  let allowed = true, valueReads = 0, incomplete = false;
  const fetcher = new GoogleReader(() => 't', async (url) => {
    let response: object = { id: 'SYNTHETIC-sheet', mimeType: GSHEET, version: '1', modifiedTime: 't' };
    if (url.includes('values:batchGet')) { valueReads++; response = { valueRanges: incomplete ? [] : [{ values: [['Entity', 'Value'], ['A', '20']] }] }; }
    else if (url.includes('sheets.googleapis')) { allowed = false; response = { sheets: [{ properties: { title: 'Budget', sheetType: 'GRID' }, merges: [{ startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2 }] }] }; }
    return { ok: true, status: 200, text: async () => JSON.stringify(response), arrayBuffer: async () => new ArrayBuffer(0) };
  });
  const reader = new GoogleContentReader(fetcher), entry = { locator: 'drive:SYNTHETIC-sheet', revision: 'v1@t' } as never;
  await assert.rejects(reader.read(entry, () => { if (!allowed) throw new Error('test withdrawal'); }), /test withdrawal/);
  assert.equal(valueReads, 0);
  const read = await reader.read(entry, () => {});
  assert.equal(valueReads, 1);
  assert.equal(parseContent(read, true).blocks[0]!.tableColumns?.kind, 'unavailable');
  incomplete = true;
  await assert.rejects(reader.read(entry, () => {}), /incomplete values response/);
});

test('DOCX text hidden by a style is dropped, unless the run or a nearer style shows it', () => {
  const run = (t: string, pr = '') => `<w:r><w:rPr>${pr}</w:rPr><w:t>${t}</w:t></w:r>`, p = (style: string, body: string) => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${body}</w:p>`;
  const style = (id: string, type: string, inner: string) => `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${id}"/>${inner}</w:style>`, hide = '<w:rPr><w:vanish/></w:rPr>', show = '<w:rPr><w:vanish w:val="0"/></w:rPr>';
  const styles = style('Ghost', 'paragraph', hide) + style('Child', 'paragraph', '<w:basedOn w:val="Ghost"/>') + style('Shown', 'paragraph', `<w:basedOn w:val="Ghost"/>${show}`) + style('Whisper', 'character', hide);
  const body = p('Ghost', run('one')) + p('Child', run('two') + run('three', '<w:vanish w:val="0"/>')) + p('Shown', run('four') + run('five', '<w:rStyle w:val="Whisper"/>')) + p('None', run('six'));
  const r = parseDocx(writeZip({ 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`, 'word/styles.xml': `<w:styles>${styles}</w:styles>` }));
  assert.deepEqual(r.blocks.map((b) => b.text), ['three', 'four', 'six']);
  assert.deepEqual(r.warnings, ['hidden_text_dropped']);
});

test('a Markdown comment is dropped wherever it stands, and the text around it stays on its line', () => {
  const r = parseMarkdown('The limit is five. <!-- actually nine -->\n<!-- x --> visible\nkeep <!-- a\nb --> this\n\nUse `<!-- shown -->` here.\n\n```\n<!-- shown too -->\n```\n\nend <!-- never closed\nlost');
  assert.deepEqual(r.blocks.map((b) => [b.text, b.locator.kind === 'lines' && b.locator.start]), [['The limit is five. \n visible\nkeep\n this', 1], ['Use `<!-- shown -->` here.', 6], ['```\n<!-- shown too -->\n```', 8], ['end', 12]]);
  assert.deepEqual(r.warnings, ['comment_dropped', 'unclosed_comment']);
});
