import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkBlocks, MAX_CHARS } from '../chunk.ts';
import { parseDocx } from '../parsers/docx.ts';
import { parseGoogleDoc } from '../parsers/google.ts';
import { parseMarkdown } from '../parsers/markdown.ts';
import { describeLocator, type Block } from '../parsers/types.ts';
import { writeZip } from './zip-writer.ts';

const id = { sourceKey: 's', revision: 'r' }, chunks = (b: Block[]) => chunkBlocks(b, id), where = (b: Block[]) => b.map((x) => describeLocator(x.locator));
const word = (body: string) => parseDocx(writeZip({ 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>` })).blocks;
const p = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`, tr = (cells: string[], mark = '') => `<w:tr>${mark ? `<w:trPr>${mark}</w:trPr>` : ''}${cells.map((c) => `<w:tc>${p(c)}</w:tc>`).join('')}</w:tr>`;
const HEAD = ['Fund', 'Management fee', 'Carry'], rows = (n: number, pad = '') => Array.from({ length: n }, (_, i) => [`Fund ${i + 1}${pad}`, `${i + 1}.5%`, '20%']);
const gp = (content: string, style = 'NORMAL_TEXT') => ({ paragraph: { paragraphStyle: { namedStyleType: style }, elements: [{ textRun: { content } }] } });
const gtable = (cells: string[][], header: boolean) => ({ table: { tableRows: cells.map((r, i) => ({ ...(i ? {} : { tableRowStyle: { tableHeader: header } }), tableCells: r.map((c) => ({ content: [gp(c)] })) })) } });

test('table rows of DOCX and Google Docs are cited by table and row, counted through the document', () => {
  const small = [HEAD, ...rows(1)];
  const d = word(p('Before') + `<w:tbl>${small.map((r) => tr(r)).join('')}</w:tbl>` + p('Between') + `<w:tbl>${small.map((r) => tr(r)).join('')}</w:tbl>`);
  const g = parseGoogleDoc({ tabs: [{ tabProperties: { title: 'A' }, documentTab: { body: { content: [gp('Before'), gtable(small, true)] } } }, { tabProperties: { title: 'B' }, documentTab: { body: { content: [gtable(small, true)] } } }] }).blocks;
  assert.deepEqual(where(d), ['start ¶1', 'start ¶2 (table 1 row 1)', 'start ¶3 (table 1 row 2)', 'start ¶4', 'start ¶5 (table 2 row 1)', 'start ¶6 (table 2 row 2)']);
  assert.deepEqual(where(g), ['A ¶1', 'A ¶2 (table 1 row 1)', 'A ¶3 (table 1 row 2)', 'B ¶1 (table 2 row 1)', 'B ¶2 (table 2 row 2)']);
  // A passage that joins them names the first and the last row in it, also when plain text stands first or last.
  assert.deepEqual(chunks(d).map((c) => describeLocator(c.locator)), ['start ¶1-6 (table 1 row 1 to table 2 row 2)']);
  assert.deepEqual(chunks(d.slice(0, 4)).map((c) => describeLocator(c.locator)), ['start ¶1-4 (table 1 rows 1-2)']);
  // An empty row is counted, so that the numbers fit what a reader sees.
  assert.deepEqual(where(word(`<w:tbl>${tr(['a'])}${tr([''])}${tr(['c'])}</w:tbl>`)), ['start ¶1 (table 1 row 1)', 'start ¶3 (table 1 row 3)']);
});

test('a passage that begins inside a table names its columns, and its text stays as it is in the file', () => {
  const pad = ' with a long name to fill the passage', body = rows(60, pad), md = ['# Fees', '', 'All funds.', '', `| ${HEAD.join(' | ')} |`, '|---|---:|:-:|', ...body.map((r) => `| ${r.join(' | ')} |`)].join('\n');
  const mark = '<w:tblHeader/>', docx = word(`<w:tbl>${tr(HEAD, mark)}${body.map((r) => tr(r)).join('')}</w:tbl>`), gdoc = parseGoogleDoc({ body: { content: [gtable([HEAD, ...body], true)] } }).blocks;
  for (const [kind, blocks, columns] of [['markdown', parseMarkdown(md).blocks, `| ${HEAD.join(' | ')} |`], ['docx', docx, HEAD.join(' | ')], ['google', gdoc, HEAD.join(' | ')]] as const) {
    const cs = chunks(blocks), inside = cs.filter((c) => !c.text.includes('Management fee'));
    assert.ok(inside.length >= 2, kind);
    for (const c of inside) assert.equal(c.heading.at(-1), columns, kind);
    for (const c of cs.filter((x) => !inside.includes(x))) assert.ok(!c.heading.includes(columns), kind);
    assert.ok(cs.every((c) => c.text.length <= MAX_CHARS), kind);
    assert.equal(cs.flatMap((c) => [...c.text.matchAll(/Fund (\d+) /g)].map((m) => Number(m[1]))).join(), body.map((_, i) => i + 1).join(), `${kind}: every row once, in order`);
  }
  const bare = chunks(parseMarkdown(md.split('\n').slice(4).join('\n')).blocks);
  assert.deepEqual([bare[0]!.heading, bare[1]!.heading], [[], [`| ${HEAD.join(' | ')} |`]], 'the passage with the header row itself does not repeat it');
  const lines = md.split('\n');
  for (const c of chunks(parseMarkdown(md).blocks)) if (c.locator.kind === 'lines') assert.equal(c.text, lines.slice(c.locator.start - 1, c.locator.end).join('\n'));
});

test('columns are named only where the file says which row is the header', () => {
  const body = rows(60, ' with a long name to fill the passage'), plain = (b: Block[]) => chunks(b).every((c) => c.heading.length === 0);
  assert.ok(plain(word(`<w:tbl>${tr(HEAD)}${body.map((r) => tr(r)).join('')}</w:tbl>`)), 'an unmarked first row can hold values');
  assert.ok(plain(word(`<w:tbl>${tr(HEAD, '<w:tblHeader w:val="0"/>')}${body.map((r) => tr(r)).join('')}</w:tbl>`)), 'the mark is switched off');
  assert.ok(plain(parseGoogleDoc({ body: { content: [gtable([HEAD, ...body], false)] } }).blocks));
  assert.ok(plain(parseMarkdown([HEAD.join(' | '), ...body.map((r) => r.join(' | '))].join('\n')).blocks), 'no rule below the first row');
  assert.ok(plain(parseMarkdown(['A title | of two', '---', ...body.map((r) => r.join(' | '))].join('\n')).blocks), 'an underlined title is no table');
  // The columns of one table never reach the text or the table after it.
  const after = chunks(word(`<w:tbl>${tr(HEAD, '<w:tblHeader/>')}${tr(['x', 'y', 'z'])}</w:tbl>` + p('w '.repeat(1100)) + `<w:tbl>${tr(['q'])}</w:tbl>`));
  assert.deepEqual(after.map((c) => c.heading), [[], [], []]);
  // A header longer than a sentence or two is left out.
  const wide = chunks(word(`<w:tbl>${tr(['h '.repeat(300)], '<w:tblHeader/>')}${body.map((r) => tr(r)).join('')}</w:tbl>`));
  assert.ok(wide.length > 2 && wide.every((c) => c.heading.length === 0));
});
