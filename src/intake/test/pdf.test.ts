/** What an adversarial review got past the PDF reader, each kept here so that it cannot come back. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { parsePdf } from '../parsers/pdf.ts';

type Over = { catalog?: string; pages?: string; page?: string; resources?: string; font?: string; extra?: string; tail?: string };
const HELVETICA = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>';
const stream = (id: number, dict: string, body: string, pack = false) => { const z = pack ? deflateSync(Buffer.from(body, 'latin1')).toString('latin1') : body; return `${id} 0 obj<<${dict}${pack ? '/Filter/FlateDecode' : ''}/Length ${z.length}>>stream\n${z}\nendstream endobj\n`; };
const make = (content: string, o: Over = {}) => Buffer.from(`%PDF-1.5\n1 0 obj<</Type/Catalog/Pages 2 0 R${o.catalog ?? ''}>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 600 800]${o.pages ?? ''}>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/Contents 4 0 R${o.page ?? ''}/Resources<</Font<</F1 5 0 R>>${o.resources ?? ''}>>>>endobj\n5 0 obj${o.font ?? HELVETICA}endobj\n${o.extra ?? ''}${stream(4, '', content, true)}${o.tail ?? ''}trailer<</Root 1 0 R>>\n%%EOF`, 'latin1');
const say = (s: string, x = 50, y = 700) => `BT /F1 10 Tf ${x} ${y} Td (${s}) Tj ET `;
const read = (content: string, o?: Over) => { const r = parsePdf(make(content, o)); return [r.blocks.map((b) => b.text).join('|'), ...r.warnings]; };
const FORM = '/Type/XObject/Subtype/Form/Resources<</Font<</F1 5 0 R>>>>', X = '/XObject<</X 9 0 R>>';
const LAYER = '9 0 obj<</Type/OCG/Name(x)>>endobj\n', off = (d: string) => `/OCProperties<</OCGs[9 0 R]/D<<${d}>>>>`;

test('text that no reader sees is dropped, and the file says so', () => {
  const ghost = say('ghost', 50, 600), cases: [string, string, Over?][] = [
    ['tiny_text_dropped', 'BT /F1 0.01 Tf 50 600 Td (ghost) Tj ET'],
    ['invisible_text_dropped', `/G gs ${ghost}`, { resources: '/ExtGState<</G<</ca 0/CA 0>>>>' }],
    ['clipped_text_dropped', `q 0 0 1 1 re W n ${ghost}Q`],
    ['clipped_text_dropped', `q W n ${ghost}Q`],
    ['hidden_layer_dropped', `/OC /M BDC /Span BMC ${ghost}EMC EMC`, { catalog: off('/OFF[9 0 R]'), resources: '/Properties<</M 9 0 R>>', extra: LAYER }],
    ['hidden_layer_dropped', `/OC /M BDC ${ghost}EMC`, { catalog: off('/BaseState/OFF'), resources: '/Properties<</M 8 0 R>>', extra: `${LAYER}8 0 obj<</Type/OCMD/OCGs 9 0 R>>endobj\n` }],
    ['hidden_layer_dropped', '/X Do', { catalog: off('/OFF[8 0 R]'), resources: X, extra: `8 0 obj<</Type/OCG>>endobj\n${stream(9, `${FORM}/OC 8 0 R`, ghost)}` }],
    ['invisible_text_dropped', '3 Tr /X Do', { resources: X, extra: stream(9, FORM, ghost) }],
    ['clipped_text_dropped', '/X Do', { resources: X, extra: stream(9, `${FORM}/BBox[0 0 1 1]`, ghost) }],
    ['off_page_text_dropped', say('ghost', 50, 20), { pages: '/CropBox[0 100 600 800]', page: '/MediaBox[0 0 600 800]' }],
  ];
  for (const [warning, content, over] of cases) assert.deepEqual(read(say('seen') + content, over), ['seen', warning], content);
});
test('text that is seen is kept: inside a clip, on a layer that is on, after a clip ends', () => {
  assert.deepEqual(read(`q 40 690 200 30 re W n ${say('a')}Q ${say('b', 50, 600)}`), ['a|b']);
  assert.deepEqual(read(`/OC /M BDC ${say('a')}EMC`, { catalog: off('/BaseState/OFF/ON[9 0 R]'), resources: '/Properties<</M 9 0 R>>', extra: LAYER }), ['a']);
  assert.deepEqual(read(`/X Do ${say('b', 50, 600)}`, { resources: X, extra: stream(9, `${FORM}/BBox[0 0 600 800]`, say('a')) }), ['a|b']);
});

test('a number never changes its value', () => {
  assert.deepEqual(read(say('Dose is 2\\275 mg, area 5\\262')), ['Dose is 2\u00BD mg, area 5\u00B2']);
  assert.deepEqual(read('BT /F1 10 Tf 50 700 Td (limit 10) Tj /F1 6 Tf 4 Ts (5) Tj 0 Ts /F1 10 Tf ( rows) Tj ET'), ['limit 10^5 rows']);
  assert.deepEqual(read('BT /F1 6 Tf 50 698 Td (10) Tj /F1 10 Tf 6.7 2 Td (5) Tj ET'), ['10 5']);
});
test('words stay whole when text is turned, scaled, spaced out or lacks widths', () => {
  assert.deepEqual(read('BT /F1 10 Tf 0 1 -1 0 300 100 Tm (hello world) Tj 0 1 -1 0 312 100 Tm (next line) Tj ET', { page: '/Rotate 90' }), ['hello world\nnext line']);
  assert.deepEqual(read(`${say('across')}BT /F1 10 Tf 0 1 -1 0 300 700 Tm (up) Tj ET`), ['across|up']);
  assert.deepEqual(read('q 0.1 0 0 0.1 0 0 cm BT /F1 100 Tf 2 Tc 500 7000 Td (retry limit 30) Tj ET Q'), ['retry limit 30']);
  assert.deepEqual(read('BT /F1 10 Tf 50 700 Td (will) Tj 17.2 0 Td (fill) Tj 13.9 0 Td (it) Tj ET'), ['will fill it']);
});

test('text that cannot be decoded with certainty is refused', () => {
  const font = (d: string) => `<</Type/Font/Subtype/Type1${d}>>`, widths = `/FirstChar 97/Widths[${'500 '.repeat(26)}]`, map = (to: string) => stream(9, '', `1 begincodespacerange <00><ff> endcodespacerange 1 beginbfrange <61><7a><${to}> endbfrange`);
  const refused: [RegExp, string, Over?][] = [
    [/no Unicode mapping/, say('abc'), { font: font('/BaseFont/Symbol') }],
    [/no Unicode mapping/, say('abc'), { font: font('/BaseFont/ZapfDingbats') }],
    [/no Unicode mapping/, 'BT /F1 10 Tf /G gs 50 700 Td (abc) Tj ET', { resources: '/ExtGState<</G<</Font[7 0 R 10]>>>>', extra: '7 0 obj<</Type/Font/Subtype/Type1/BaseFont/Symbol>>endobj\n' }],
    [/no Unicode mapping/, say('a\\201b')],
    [/without widths/, say('abc'), { font: font('/BaseFont/Unheard/Encoding/WinAnsiEncoding') }],
    [/no readable character map/, say('ab'), { font: font(`/BaseFont/X/ToUnicode 9 0 R${widths}`), extra: map('E061') }],
    [/missing page content/, say('a'), { page: '/Contents 77 0 R' }],
    [/inside a comment/, say('real'), { tail: '%3 0 obj<</Type/Page/Contents 8 0 R>>endobj\n' }],
    [/unsupported layer rule/, `/OC /M BDC ${say('a')}EMC`, { resources: '/Properties<</M 8 0 R>>', extra: '8 0 obj<</Type/OCMD/VE[/Not 9 0 R]>>endobj\n' }],
  ];
  for (const [re, content, over] of refused) assert.throws(() => read(content, over), re, String(re));
  // One bullet from a symbol font does not cost the whole document.
  const bullet = font(`/BaseFont/X/ToUnicode 9 0 R${widths}`);
  assert.deepEqual(read(say('a'), { font: bullet, extra: map('F0B7') }), ['\u2022']);
});

test('a small file cannot ask for endless work', () => {
  const chain = Array.from({ length: 11 }, (_, i) => stream(20 + i, `/Subtype/Form/Resources<</XObject<</X ${21 + i} 0 R>>>>`, '/X Do '.repeat(5))).join('') + stream(31, FORM, say('a'));
  const n = 50_000, head = `${Array.from({ length: n }, (_, i) => `${100 + i} 0`).join(' ')} `, type0 = '<</Type/Font/Subtype/Type0/Encoding/Identity-H/ToUnicode 9 0 R/DescendantFonts[8 0 R]>>';
  const bombs: [string, Over][] = [
    ['/X Do', { resources: '/XObject<</X 20 0 R>>', extra: chain }],
    [say('a'), { font: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 9 0 R>>', extra: stream(9, '', `x beginbfrange ${'<0000><ffff><0041>'.repeat(n)} endbfrange`, true) }],
    [say('aa'), { font: type0, extra: `${stream(9, '', 'x')}8 0 obj<</W[${'0 65535 5 '.repeat(5000)}]>>endobj\n` }],
    [say('a'), { extra: stream(9, `/Type/ObjStm/N ${n}/First ${head.length}`, `${head}[${'0 '.repeat(n)}]`, true) }],
  ];
  for (const [content, over] of bombs) assert.throws(() => read(content, over), /too much work/);
  assert.deepEqual(read(say('a') + 'BI ID x EI '.repeat(100_000)), ['a']);
});
