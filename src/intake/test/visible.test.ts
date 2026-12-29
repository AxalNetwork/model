import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IntakeError } from '../canonical.ts';
import { parseDocx } from '../parsers/docx.ts';
import { parseGoogleDoc } from '../parsers/google.ts';
import { writeZip } from './zip-writer.ts';

const GAP = '\uFFFD';
const docx = (body: string, more: Record<string, string> = {}) => parseDocx(writeZip({ 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`, ...more }));
const wp = (t: string) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`, tc = (t: string) => `<w:tc>${wp(t)}</w:tc>`, box = (x: string) => `<w:sdt><w:sdtPr/><w:sdtContent>${x}</w:sdtContent></w:sdt>`;
const run = (content: string) => ({ textRun: { content } }), gp = (...elements: object[]) => ({ paragraph: { elements } }), gdoc = (...content: object[]) => parseGoogleDoc({ body: { content } });
const seen = (r: { blocks: { text: string }[]; warnings: string[] }) => [r.blocks.map((b) => b.text), r.warnings];

test('DOCX: a sign that cannot be read leaves a gap, so that a limit does not turn into a value', () => {
  assert.deepEqual(seen(docx('<w:p><w:r><w:t xml:space="preserve">Retries </w:t></w:r><w:r><w:sym w:font="Symbol" w:char="F0A3"/></w:r><w:r><w:t xml:space="preserve"> 5</w:t></w:r></w:p>')), [[`Retries ${GAP} 5`], ['symbol_not_indexed']]);
  assert.deepEqual(seen(docx('<w:p><w:r><w:t xml:space="preserve">Loss = </w:t></w:r><m:oMath><m:r><m:t>1-x</m:t></m:r></m:oMath></w:p>')), [[`Loss = ${GAP}`], ['equation_not_indexed']]);
});

test('DOCX: text inside content controls and custom tags belongs to the document', () => {
  const row = `<w:tr>${tc('Elm')}${box(tc('2%'))}</w:tr>`, custom = (x: string) => `<w:customXml w:element="a">${x}</w:customXml>`;
  assert.deepEqual(seen(docx(box(wp('one')) + custom(wp('two') + box(wp('three'))) + `<w:tbl><w:tr>${tc('Fund')}${tc('Fee')}</w:tr>${box(row)}${custom(`<w:tr>${tc('Oak')}${custom(tc('3%'))}</w:tr>`)}</w:tbl>`)), [['one', 'two', 'three', 'Fund | Fee', 'Elm | 2%', 'Oak | 3%'], []]);
  assert.throws(() => docx(box('<w:p><w:ins w:id="1"><w:r><w:t>new</w:t></w:r></w:ins></w:p>')), /tracked changes/);
});

test('DOCX: half of a character pair is refused, because it would be stored as another character', () => {
  for (const n of ['#xD800', '#57343']) assert.throws(() => docx(wp(`a&${n};`)), /bad character reference/);
  assert.deepEqual(seen(docx(wp('a&#x1F600;&#xE000;'))), [['a\u{1F600}\uE000'], []]);
});

test('struck out text is not passed on as if it still held', () => {
  const styles = { 'word/styles.xml': '<w:styles><w:style w:type="character" w:styleId="Old"><w:rPr><w:strike/></w:rPr></w:style></w:styles>' };
  const part = (pr: string, t: string) => `<w:r><w:rPr>${pr}</w:rPr><w:t xml:space="preserve">${t}</w:t></w:r>`;
  for (const pr of ['<w:strike/>', '<w:dstrike w:val="1"/>', '<w:rStyle w:val="Old"/>']) assert.deepEqual(seen(docx(`<w:p>${part(pr, '5 ')}${part('', '8 retries')}</w:p>`, styles)), [['8 retries'], ['struck_out_text_dropped']], pr);
  for (const pr of ['<w:strike w:val="0"/>', '<w:rStyle w:val="Old"/><w:strike w:val="false"/>']) assert.deepEqual(seen(docx(`<w:p>${part(pr, '8 ')}${part('', 'retries')}</w:p>`, styles)), [['8 retries'], []], pr);
  const struck = { textStyle: { strikethrough: true } };
  assert.deepEqual(seen(gdoc(gp({ textRun: { content: '5 ', ...struck } }, { dateElement: { ...struck, dateElementProperties: { displayText: '1 May ' } } }, { textRun: { content: '8 retries', textStyle: { strikethrough: false } } }))), [['8 retries'], ['struck_out_text_dropped']]);
});

test('DOCX: what is left out is named', () => {
  assert.deepEqual(docx(`${wp('a')}<w:p><w:r><w:drawing><a:blip r:embed="r1"/></w:drawing></w:r></w:p><w:altChunk r:id="r2"/>`).warnings, ['embedded_document_not_indexed', 'image_not_indexed']);
  assert.deepEqual(docx(wp('a'), { 'word/header1.xml': `<w:hdr>${wp('Draft, do not use')}</w:hdr>` }).warnings, ['header_or_footer_not_indexed']);
  assert.deepEqual(docx(wp('a'), { 'word/footer2.xml': '<w:ftr><w:p/></w:ftr>' }).warnings, []);
});

test('Google Docs: a chip counts as the text it shows', () => {
  const r = gdoc(gp(run('Decided by '), { person: { personProperties: { name: 'Ada Example', email: 'ada@example.invalid' } } }, run(' on '), { dateElement: { dateElementProperties: { displayText: '4 June 2025', timestamp: '2025-06-04T00:00:00Z' } } }, run(', see '), { richLink: { richLinkProperties: { title: 'Relay study', uri: 'https://example.invalid/x' } } }, run(': '), { dropdown: { dropdownProperties: { displayValue: 'Approved' } } }, { pageBreak: {} }));
  assert.deepEqual(seen(r), [['Decided by Ada Example on 4 June 2025, see Relay study: Approved'], []]);
});

test('Google Docs: what has no text leaves a gap and a warning, and no address', () => {
  const r = gdoc(gp(run('a '), { person: { personProperties: { email: 'ada@example.invalid' } } }), gp({ dateElement: {} }, { richLink: {} }, { dropdown: {} }, { equation: {} }, { laterKind: {} }), gp(run('Loss \uE907 5'), { inlineObjectElement: {} }));
  assert.deepEqual(seen(r), [[`a ${GAP}`, GAP.repeat(5), `Loss ${GAP} 5`], ['date_not_indexed', 'dropdown_not_indexed', 'equation_not_indexed', 'image_not_indexed', 'link_not_indexed', 'person_not_indexed', 'unknown_element_not_indexed']]);
});

test('Google Docs: a table inside a cell is read, and a header is named', () => {
  const table = (...rows: object[][]) => ({ table: { tableRows: rows.map((r) => ({ tableCells: r.map((content) => ({ content: [content] })) })) } });
  assert.deepEqual(seen(gdoc(table([gp(run('Elm')), table([gp(run('fee')), gp(run('2%'))])]))), [['Elm | fee 2%'], []]);
  const tab = (text: string) => parseGoogleDoc({ tabs: [{ documentTab: { body: { content: [gp(run('a'))] }, headers: { h: { content: [gp(run(text))] } } } }] }).warnings;
  assert.deepEqual([tab('Draft, do not use'), tab(' \n')], [['header_or_footer_not_indexed'], []]);
});

test('Google Docs: an open suggestion on any part refuses the document', () => {
  const open = { suggestedInsertionIds: ['s'] }, cut = { suggestedDeletionIds: ['s'] };
  const docs = [gp({ person: { personProperties: { name: 'A' }, ...open } }), gp({ textRun: { content: 'a', ...cut } }), { table: { tableRows: [{ ...open, tableCells: [] }] } }, { table: { tableRows: [{ tableCells: [{ ...cut, content: [] }] }] } }];
  for (const d of docs) assert.throws(() => gdoc(d), /unresolved suggestions/);
});

test('Google Docs: an answer of another shape is refused, not read in part', () => {
  const bad = [{ tabs: 'x' }, { tabs: [null] }, { tabs: [{ childTabs: {} }] }, { tabs: [{ documentTab: { body: { content: { a: 1 } } } }] }, { body: { content: [{ laterKind: {} }] } }, { body: { content: [gp({ textRun: { content: 5 } })] } }, { body: { content: [{ table: { tableRows: [{ tableCells: 'x' }] } }] } }, null, 7];
  for (const d of bad) assert.throws(() => parseGoogleDoc(d), (e) => e instanceof IntakeError && /unknown shape/.test(e.message), JSON.stringify(d));
});

test('property: a damaged document is read or refused with a fixed reason, and never fails in another way', () => {
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const good = { tabs: [{ tabProperties: { title: 'A' }, documentTab: { headers: { h: { content: [gp(run('x'))] } }, body: { content: [gp(run('Relay'), { person: { personProperties: { name: 'Ada' } } }), { table: { tableRows: [{ tableRowStyle: { tableHeader: true }, tableCells: [{ content: [gp(run('Fund'))] }] }] } }] } }, childTabs: [] }] };
  const odd: unknown[] = [null, 0, 'x', [], {}, true, [null], { content: null }], parts = ['<', '>', '</w:p>', '<w:tbl>', '</w:tr>', '<w:sdt>', '&#xD800;', '&#0;', '&none;', ']]>', '<!--', '\u0000'];
  const word = `<w:document><w:body>${wp('Relay')}<w:tbl><w:tr>${tc('Fund')}${box(tc('Fee'))}</w:tr></w:tbl></w:body></w:document>`;
  const either = (f: () => unknown) => { try { f(); return 1; } catch (e) { assert.ok(e instanceof IntakeError, String((e as Error).stack)); return 0; } };
  let read = 0, all = 0;
  for (let i = 0; i < 1500; i++) {
    const doc = structuredClone(good) as unknown;
    for (let at = doc as Record<string, unknown>; ;) { const keys = Object.keys(at), k = keys[rnd(keys.length)]!, v = at[k]; if (!keys.length) break; if (!v || typeof v !== 'object' || !rnd(6)) { at[k] = odd[rnd(odd.length)]; break; } at = v as Record<string, unknown>; }
    read += either(() => parseGoogleDoc(doc));
    const from = rnd(word.length), broken = word.slice(0, from) + parts[rnd(parts.length)] + word.slice(from + rnd(3) * rnd(9));
    read += either(() => parseDocx(writeZip({ 'word/document.xml': broken })));
    all += 2;
  }
  assert.ok(read > all / 20 && read < all * 0.9, `${read} of ${all} read`);
});
