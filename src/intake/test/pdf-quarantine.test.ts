/** Pages on which a reader might see something else than the file says. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOLD } from '../parsers/pdf-paint.ts';
import { PDF_PARSER, parsePdf } from '../parsers/pdf.ts';
import { sha256 } from '../canonical.ts';
import { modeOf, privateFolder, underLaxUmask } from './private-folder.ts';
import { bytes, pdf, say, stream, update, type Over } from './pdf-maker.ts';

const read = (content: string | string[], o?: Over) => parsePdf(bytes(pdf(content, o)));
const words = (r: ReturnType<typeof parsePdf>) => r.blocks.map((b) => b.text).join('|');
const FORM = '/Type/XObject/Subtype/Form/Resources<</Font<</F1 5 0 R>>>>', IMAGE = stream(9, '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'x'), X = '/XObject<</X 9 0 R>>';
const T = say('The limit is 40 seats'), ANNOT = (d: string) => ({ page: '/Annots[9 0 R]', extra: `9 0 obj<</Type/Annot/Rect[40 690 200 720]${d}>>endobj\n` });
const prose = (x: number, y: number, s: string) => say(s, x, y);

const HELD: [string, string, string, Over?][] = [
  ['text_painted_over', 'a white box over text', `${T}1 g 40 690 200 30 re f`],
  ['text_painted_over', 'an image over text', `${T}q 200 0 0 30 40 690 cm /X Do Q`, { resources: X, extra: IMAGE }],
  ['text_painted_over', 'an inline image over text', `${T}q 200 0 0 30 40 690 cm BI /W 1 /H 1 /BPC 8 /CS /G ID x EI Q`],
  ['text_painted_over', 'a thick stroke over text', `${T}1 G 20 w 40 703 m 240 703 l S`],
  ['text_painted_over', 'a shape with curves over text', `${T}40 690 m 40 720 240 720 240 690 c f`],
  ['text_painted_over', 'a gradient over text', `${T}q 40 690 200 30 re W n /S sh Q`],
  ['text_painted_over', 'a box inside a form', `${T}/X Do`, { resources: X, extra: stream(9, FORM, '1 g 40 690 200 30 re f') }],
  ['text_matches_background', 'white on paper', `1 g ${T}`],
  ['text_matches_background', 'white on paper, in CMYK', `0 0 0 0 k ${T}`],
  ['text_matches_background', 'nearly white', `0.95 0.95 0.95 rg ${T}`],
  ['text_matches_background', 'white, by a colour space', `/DeviceRGB cs 1 1 1 sc ${T}`],
  ['text_matches_background', 'black on black', `0 g 40 690 200 30 re f ${T}`],
  ['text_matches_background', 'an outline in white', `1 G 1 Tr ${T}`],
  ['text_matches_background', 'very transparent', `/G gs ${T}`, { resources: '/ExtGState<</G<</ca 0.1>>>>' }],
  ['text_matches_background', 'white next to its dark box', `0 g 40 690 60 30 re f 1 g ${T}`],
  ['text_colour_unknown', 'a pattern as colour', `/Pattern cs /P scn ${T}`],
  ['text_colour_unknown', 'a colour that only a function knows', `/C cs 1 scn ${T}`, { resources: '/ColorSpace<</C[/Separation/Spot/DeviceRGB 8 0 R]>>' }],
  ['text_over_image_or_pattern', 'text on a photo', `q 200 0 0 30 40 690 cm /X Do Q ${T}`, { resources: X, extra: IMAGE }],
  ['text_partly_clipped', 'half of the line cut off', `q 40 690 60 30 re W n ${T}Q`],
  ['text_partly_clipped', 'the lower half of the letters cut off', `q 40 703 200 30 re W n ${T}Q`],
  ['text_partly_clipped', 'a round clip', `q 40 690 m 40 720 240 720 240 690 c h W n ${T}Q`],
  ['text_partly_clipped', 'a clip of two boxes with a gap', `q 40 690 30 30 re 90 690 200 30 re W n ${T}Q`],
  ['text_partly_clipped', 'the page ends inside the text', say('The limit is 40 seats', 540)],
  ['text_struck_out', 'a line through the words', `${T}0.5 w 48 703.4 m 160 703.4 l S`],
  ['text_struck_out', 'a thin box through the words', `${T}48 703 110 0.6 re f`],
  ['text_over_text', 'two numbers in one place', `${T}${say('The limit is 90 seats')}`],
  ['annotation_over_text', 'a stamp', T, ANNOT('/Subtype/Stamp')],
  ['annotation_over_text', 'a typed correction', T, ANNOT('/Subtype/FreeText/Contents(41)')],
  ['drawn_font', 'letters that are drawings', T, { font: '<</Type/Font/Subtype/Type3/FontMatrix[0.001 0 0 0.001 0 0]/FirstChar 32/Widths[' + '500 '.repeat(95) + ']/ToUnicode 9 0 R>>', extra: stream(9, '', '1 begincodespacerange <00><ff> endcodespacerange 1 beginbfrange <20><7e><0020> endbfrange') }],
  ['font_maps_disagree', 'a map that turns 4 into 9', T, { font: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding/ToUnicode 9 0 R>>', extra: stream(9, '', '1 begincodespacerange <00><ff> endcodespacerange 3 beginbfrange <20><33><0020> <34><34><0039> <35><7e><0035> endbfrange') }],
  ['blend_or_mask', 'an unusual blend', `/G gs ${T}`, { resources: '/ExtGState<</G<</BM/Multiply>>>>' }],
  ['blend_or_mask', 'a mask', `/G gs ${T}`, { resources: '/ExtGState<</G<</SMask<</S/Alpha>>>>>>' }],
  ['text_used_as_clip', 'text as a clip', `4 Tr ${T}`],
  ['layer_depends_on_viewer', 'a layer for paper only', `/OC /M BDC ${T}EMC`, { catalog: '/OCProperties<</OCGs[9 0 R]/D<</AS[<</Event/Print/OCGs[9 0 R]/Category[/Print]>>]>>>>', resources: '/Properties<</M 9 0 R>>', extra: '9 0 obj<</Type/OCG/Name(x)>>endobj\n' }],
  ['reading_order_unclear', 'lines written from the bottom up', prose(50, 676, 'and never more than that.') + prose(50, 688, 'which applies to every plan') + prose(50, 700, 'The limit is forty seats,')],
  ['columns_interleaved', 'two columns written across', [0, 1, 2, 3].map((i) => prose(50, 700 - 12 * i, 'the first column goes on') + prose(300, 700 - 12 * i, 'while the second one says')).join('')],
  ['image_only', 'a scan', 'q 600 0 0 800 0 0 cm /X Do Q', { resources: X, extra: IMAGE }],
  ['image_only', 'a scan with a hidden layer of recognised text', `q 600 0 0 800 0 0 cm /X Do Q 3 Tr ${T}`, { resources: X, extra: IMAGE }],
];
test('a page is held if nobody can tell from the file what a reader sees, and its neighbours stay', () => {
  for (const [reason, what, content, over] of HELD) {
    // Something harmless comes first, on a page of its own.
    const r = read([say('Clean words'), content, say('More words')], over);
    const mine = r.held!.find((h) => h.page === 2);
    assert.deepEqual(mine?.reasons, [reason], what);
    assert.ok(!words(r).includes('seats') && !JSON.stringify(r).includes('seats'), `${what}: no text of the page leaves`);
    if (!over?.page && !over?.font) assert.deepEqual([words(r), r.held!.length], ['Clean words|More words', 1], what);
  }
  assert.deepEqual([...new Set(HELD.map(([r]) => r))].sort(), Object.keys(HOLD).sort(), 'every reason has a case');
});

test('ordinary pages keep all their text and their page numbers', () => {
  const shown: [string, string, Over?][] = [
    ['dark text on a coloured row', `0.9 0.95 1 rg 40 690 200 30 re f 0 g ${T}`],
    ['white text on a dark box', `0.1 g 40 690 200 30 re f 1 g ${T}`],
    ['a white page behind everything', `1 g 0 0 600 800 re f 0 g ${T}`],
    ['a box that is painted over again before the text', `0 g 40 690 200 30 re f 1 g 40 690 200 30 re f 0 g ${T}`],
    ['an underline', `${T}0.5 w 48 698.5 m 160 698.5 l S`],
    ['a frame', `${T}0.5 w 40 690 200 30 re S`],
    ['a box beside the text', `${T}0 g 300 690 200 30 re f`],
    ['an invisible box over the text', `${T}/G gs 40 690 200 30 re f`, { resources: '/ExtGState<</G<</ca 0>>>>' }],
    ['a box outside the clip', `${T}q 300 0 10 10 re W n 40 690 200 30 re f Q`],
    ['a box on a layer that is off', `${T}/OC /M BDC 40 690 200 30 re f EMC`, { catalog: '/OCProperties<</OCGs[9 0 R]/D<</OFF[9 0 R]>>>>', resources: '/Properties<</M 9 0 R>>', extra: '9 0 obj<</Type/OCG/Name(x)>>endobj\n' }],
    ['a normal blend and no mask', `/G gs ${T}`, { resources: '/ExtGState<</G<</BM/Normal/SMask/None/ca 1>>>>' }],
    ['a clip of two boxes, the text in one', `q 40 690 200 30 re 40 100 200 30 re W n ${T}Q`],
    ['a picture elsewhere', `q 200 0 0 30 40 90 cm /X Do Q ${T}`, { resources: X, extra: IMAGE }],
    ['a link', T, ANNOT('/Subtype/Link')], ['a hidden stamp', T, ANNOT('/Subtype/Stamp/F 2')],
    ['bold by printing twice', T + say('The limit is 40 seats', 50.3)],
    ['a black spot colour', `/C cs 1 scn ${T}`, { resources: '/ColorSpace<</C[/Separation/Black/DeviceCMYK 8 0 R]>>' }],
  ];
  for (const [what, content, over] of shown) { const r = read(content, over); assert.deepEqual([words(r), r.held], ['The limit is 40 seats', []], what); }
  const pages = Array.from({ length: 12 }, (_, i) => say(`Page number ${i + 1}`)), r = read(pages);
  assert.deepEqual(r.blocks.map((b) => [b.text, b.locator]), pages.map((_, i) => [`Page number ${i + 1}`, { kind: 'page', page: i + 1 }]));
  assert.equal(r.parser, PDF_PARSER);
});
test('columns one after the other and a table with ruled rows are read, not held', () => {
  const L = 'the first column goes on', R = 'while the second one says', rows = [0, 1, 2, 3], y = (i: number) => 700 - 12 * i;
  assert.deepEqual(read(rows.map((i) => prose(50, y(i), L)).join('') + rows.map((i) => prose(300, y(i), R)).join('')).held, []);
  assert.deepEqual(read(rows.map((i) => `${prose(50, y(i), L)}${prose(300, y(i), R)}0.5 w 40 ${y(i) - 3} m 500 ${y(i) - 3} l S `).join('')).held, []);
  assert.deepEqual(read(rows.map((i) => prose(50, y(i), 'Seats') + prose(300, y(i), '40')).join('')).held, []);
});

test('an update replaces what it says it replaces, and any other second version is refused', () => {
  const base = pdf(say('Limit 40'), { xref: true }), next = stream(41, '', say('Limit 50')), read = (s: string) => words(parsePdf(bytes(s)));
  assert.equal(read(base), 'Limit 40');
  assert.equal(read(update(base, next)), 'Limit 50');
  assert.equal(read(update(update(base, next), stream(41, '', say('Limit 60')))), 'Limit 60');
  const twice = /object defined twice/;
  // The newest table still names the first version, or no table does, or it is damaged.
  const old = base.indexOf('41 0 obj');
  assert.throws(() => read(update(base, next, (o) => o.set(41, old))), twice);
  assert.throws(() => read(update(base, next, (o) => o.delete(41))), twice);
  assert.throws(() => read(base.replace('xref\n', `${next}xref\n`)), twice);
  assert.throws(() => read(update(base, next).replace(/startxref\n\d+\n%%EOF\n$/, 'startxref\n7\n%%EOF\n')), twice);
  assert.throws(() => read(update(base, next, (o) => o.set(40, 12))), twice);
  assert.throws(() => read(pdf(say('Limit 40'), { extra: next })), twice);
  // The same version twice is no question.
  assert.equal(read(pdf(say('Limit 40'), { extra: stream(41, '', say('Limit 40')) })), 'Limit 40');
  // Taken away by the newest table: a viewer shows nothing there.
  assert.throws(() => read(update(base, '9 0 obj 1 endobj\n', (o) => o.set(41, -1))), /missing page content|no text layer/);
  assert.throws(() => read(update(base, '9 0 obj 1 endobj\n').replace(/Root 1 0 R(?=\/Size 100\/Prev)/, 'Root 9 0 R')), /two document roots/);
  // A damaged table alone costs nothing, because then every viewer searches the file.
  assert.equal(read(base.replace(/startxref\n\d+/, 'startxref\n3')), 'Limit 40');
});
test('a table in a stream settles an update too, and one that cannot be read does not', () => {
  const base = pdf(say('Limit 40'), { xref: true }), body = base + stream(41, '', say('Limit 50')), prev = /startxref\n(\d+)/.exec(base)![1];
  const at = (n: number) => String.fromCharCode(1, n >> 8, n & 255, 0);
  const file = (o: { where?: number; w?: string }) => `${body}${stream(8, `/Type/XRef/W${o.w ?? '[1 2 1]'}/Index[8 1 41 1]/Size 100/Root 1 0 R/Prev ${prev}`, at(body.length) + at(o.where ?? base.length))}startxref\n${body.length}\n%%EOF\n`;
  assert.equal(words(parsePdf(bytes(file({})))), 'Limit 50');
  for (const bad of [{ where: base.indexOf('41 0 obj') }, { w: '[1 2]' }, { w: '[1 9 1]' }]) assert.throws(() => parsePdf(bytes(file(bad))), /defined twice/);
});

test('looking at what covers what stays within the fixed amount of work', () => {
  const boxes = '40 100 500 600 re f '.repeat(20_000), tiny = Array.from({ length: 3000 }, (_, i) => say('w', 50 + (i % 60) * 8, 790 - Math.floor(i / 60) * 11)).join('');
  const t = performance.now();
  assert.throws(() => read(boxes + Array.from({ length: 300 }, (_, i) => say('abcdefgh', 50 + (i % 6) * 60, 110 + 11 * Math.floor(i / 6))).join('')), /too much work/);
  assert.ok(read(tiny + '0 g 1 1 1 1 re f '.repeat(2000)).blocks.length);
  // The limit on work is what counts. The clock only catches a hang, so it leaves room for a busy machine.
  assert.ok(performance.now() - t < 20_000);
  assert.deepEqual(read([T, `1 g ${T}`]), read([T, `1 g ${T}`]), 'the same file gives the same result');
});

test('a person can look at held pages on this machine, bound to one file and one revision', () => underLaxUmask(() => {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-review-')), file = join(dir, 'study.pdf'), out = privateFolder(dir, 'out'), body = bytes(pdf([T, `1 g ${say('Secret seats')}`])), cli = fileURLToPath(new URL('../pdf-cli.ts', import.meta.url));
  writeFileSync(file, body);
  const run = (...a: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...a], { encoding: 'utf8' });
  const r = run('--file', file, '--revision', 'r7', '--private-out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { verifiedPages: 1, heldPages: 1, reasons: { text_matches_background: 1 } });
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'pdf-review.json'), 'utf8')), { schemaVersion: 'intake-pdf-review/1', revision: 'r7', contentDigest: sha256(body), parser: PDF_PARSER, held: [{ page: 2, disposition: 'uncertain_visibility', reasons: ['text_matches_background'], text: 'Secret seats' }] });
  assert.deepEqual([modeOf(out), modeOf(join(out, 'pdf-review.json'))], [0o700, 0o600]);
  assert.equal(run('--file', file).status, 2);
  // A folder that others can write to is refused as it is, and nothing is put there.
  for (const mode of [0o775, 0o770, 0o702]) {
    const open = join(dir, `open-${mode}`); mkdirSync(open); chmodSync(open, mode);
    const no = run('--file', file, '--revision', 'r7', '--private-out', open);
    assert.deepEqual([no.status, no.stdout, modeOf(open), existsSync(join(open, 'pdf-review.json'))], [1, '', mode, false]); assert.match(no.stderr, /others can write to the private folder/);
  }
  mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
  const bad = run('--file', file, '--revision', 'r7', '--private-out', join(dir, 'repo'));
  assert.deepEqual([bad.status, bad.stdout], [1, '']); assert.ok(!bad.stderr.includes(dir));
}));
