import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asShown } from '../cell-format.ts';
import { parseContent } from '../content.ts';
import { readBook, readXlsx } from '../xlsx.ts';
import { writeZip } from './zip-writer.ts';

const GAP = '\uFFFD', as = (code: string, v: number | string, from1904 = false) => asShown(String(v), { code, struck: false, unknown: false }, from1904);
const text = (code: string, ...v: (number | string)[]) => v.map((x) => as(code, x).text);

type Cell = { v?: string; s?: number; t?: string; is?: string };
const STYLES = '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="&quot;€&quot;#,##0"/><numFmt numFmtId="165" formatCode=";;;"/></numFmts><fonts><font/><font><strike/></font><font><strike val="0"/></font></fonts><cellStyleXfs><xf numFmtId="9"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="10"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="0" fontId="1"/><xf numFmtId="0" fontId="2"/><xf numFmtId="27"/><xf numFmtId="44"/></cellXfs></styleSheet>';
const cell = (c: Cell, at: string) => `<c r="${at}"${c.s === undefined ? '' : ` s="${c.s}"`}${c.t ? ` t="${c.t}"` : ''}>${c.is ? `<is>${c.is}</is>` : ''}${c.v === undefined ? '' : `<v>${c.v}</v>`}</c>`;
/** One sheet with a header over the given row. */
const book = (cells: Cell[], o: { props?: string; styles?: string | null; strings?: string } = {}) => writeZip({
  'xl/workbook.xml': `<workbook xmlns:r="r">${o.props ?? ''}<sheets><sheet name="Fund" r:id="r0"/></sheets></workbook>`, 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r0" Target="worksheets/s0.xml"/></Relationships>',
  ...(o.styles === null ? {} : { 'xl/styles.xml': o.styles ?? STYLES }), 'xl/sharedStrings.xml': `<sst>${o.strings ?? ''}</sst>`,
  'xl/worksheets/s0.xml': `<worksheet><sheetData><row r="1">${cells.map((_, i) => cell({ t: 'inlineStr', is: `<t>c${i}</t>` }, `${String.fromCharCode(65 + i)}1`)).join('')}</row><row r="2">${cells.map((c, i) => cell(c, `${String.fromCharCode(65 + i)}2`)).join('')}</row></sheetData></worksheet>`,
});
const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const read = (b: Buffer) => { const p = parseContent({ mimeType: TYPE, revision: 'r1', trashed: false, body: new Uint8Array(b) } as Parameters<typeof parseContent>[0]); return [p.blocks.map((x) => x.text), p.warnings]; };

test('a sheet is read as it is shown: dates, shares, amounts and yes or no', () => {
  assert.deepEqual(read(book([{ v: '45812', s: 1 }, { v: '7.0000000000000007E-2', s: 2 }, { v: '1250000', s: 3 }, { v: '1', t: 'b' }, { v: '0', t: 'b' }, { v: '12.5' }, { v: 'n/a', t: 'str' }])), [['c0: 2025-06-04 | c1: 7% | c2: €1250000 | c3: TRUE | c4: FALSE | c5: 12.5 | c6: n/a'], []]);
  assert.deepEqual(read(book([{ v: '45812', s: 1 }], { styles: null })), [['c0: 45812'], []], 'without styles there is only the number');
  assert.deepEqual(read(book([{ v: '44350', s: 1 }], { props: '<workbookPr date1904="1"/>' })), [['c0: 2025-06-04'], []]);
});

test('a register keeps the stored numbers, because reviews are signed over its rows', () => {
  const b = book([{ v: '45812', s: 1 }, { v: '1', t: 'b' }, { v: '5', s: 5 }]);
  assert.deepEqual([readXlsx(b)[0]!.rows[1], readBook(b, 'keep').notes], [['45812', '1', '5'], []]);
});

test('what a sheet hides or strikes out is dropped and named', () => {
  assert.deepEqual(read(book([{ v: '777', s: 4 }, { v: '8' }])), [['c1: 8'], ['hidden_cells_dropped']]);
  assert.deepEqual(read(book([{ v: '5', s: 5 }, { v: '8', s: 6 }])), [['c1: 8'], ['struck_out_text_dropped']]);
  const part = (t: string, strike = '') => `<r><rPr>${strike}</rPr><t>${t}</t></r>`;
  assert.deepEqual(read(book([{ t: 'inlineStr', is: part('5 ', '<strike/>') + part('8 retries') }])), [['c0: 8 retries'], ['struck_out_text_dropped']]);
  const strings = `<si>${part('5 ', '<strike/>')}${part('8 retries')}</si><si>${part('fine', '<strike val="0"/>')}</si>`;
  assert.deepEqual([read(book([{ v: '0', t: 's' }], { strings })), read(book([{ v: '1', t: 's' }], { strings }))], [[['c0: 8 retries'], ['struck_out_text_dropped']], [['c0: fine'], []]]);
});

test('a format whose meaning is not in the file is named', () => {
  assert.deepEqual(read(book([{ v: '45812', s: 7 }, { v: '9', s: 8 }])), [['c0: 45812 | c1: 9'], ['number_format_unclear']]);
  assert.deepEqual(read(book([{ v: '-3', s: 1 }])), [[`c0: ${GAP}`], ['number_format_unclear']]);
});

test('a date is given no finer than the sheet shows it, and never for a day that was not', () => {
  assert.deepEqual([text('d mmm yyyy', 45812), text('mmm yyyy', 45812), text('yyyy', 45812), text('dd/mm/yyyy hh:mm', 45812.604166667), text('h:mm AM/PM', 0.604166667), text('[$-409]d\\-mmm\\-yyyy;@', 45812), text('h "h" m "min"', 0.0725, -0.5)], [['2025-06-04'], ['2025-06'], ['2025'], ['2025-06-04 14:30'], ['14:30'], ['2025-06-04'], ['01:44:24', GAP]]);
  assert.deepEqual([text('[h]:mm:ss', 1.5), text('yyyy-mm-dd', 59, 60, 61, 0, -1, 2958465, 2958466)], [['36:00:00'], ['1900-02-28', GAP, '1900-03-01', GAP, GAP, '9999-12-31', GAP]]);
  assert.deepEqual([text('yyyy-mm-dd hh:mm:ss', 45812.999999), as('yyyy-mm-dd', 0, true).text], [['2025-06-05 00:00'], '1904-01-01']);
});

test('a number keeps its digits, and gets the currency or unit that stands beside it', () => {
  assert.deepEqual([text('0%', 0.0725, 0.07), text('#,##0.00', 1234.5678), text('General', '0.070000000000000007')], [['7.25%', '7%'], ['1234.5678'], ['0.07']]);
  assert.deepEqual([text('[$CHF] 0.00', 18), text('#,##0" months"', 18), text('0.0"x"', 2.5), text('_-* #,##0.00\\ "€"_-', 18), text('$#,##0_);[Red]($#,##0)', -1250), text('[Red]0', 5), text('0_%', 5), text('0;"(loss "0")"', -4)], [['CHF 18'], ['18 months'], ['2.5x'], ['18 €'], ['$-1250'], ['5'], ['5'], ['loss -4']]);
  // The sheet shows 1.5M. Beside the full number the letter would make it a million times too large.
  assert.deepEqual([text('0.0,,"M"', 1500000), text('€#,##0,"k"', 1500000)], [['1500000'], ['1500000 €']]);
  assert.deepEqual([text('"Yes";;"No"', 1, 0), text('0;-0;"n/a"', 0, -3), text('0.0%;"none"', -1), text('"Q3"', 7)], [['Yes', 'No'], ['n/a', '-3'], ['none'], ['Q3']]);
  for (const code of ['[<1]0%;0', '0%;[>=5]0', '0" of "0']) assert.deepEqual(as(code, 5), { text: '5', unclear: true }, code);
  assert.deepEqual(as('00\\-00', 1234), { text: '1234' });
  assert.deepEqual([text('0;-0;"-"', 0), text('0;(0" loss")', -4), as('0;;', -4), as('0;0;;', 0), as('0;;', 4).text, as('@', 4).text, as('0', 'x').text], [['0'], ['-4 loss'], { text: '', hidden: true }, { text: '', hidden: true }, '4', '4', 'x']);
});
