import { IntakeError } from '../canonical.ts';
import { inflateSync } from 'node:zlib';
import type { Block, Parsed } from './types.ts';

/**
 * Text and page numbers from PDFs that carry a text layer. Encryption, unmapped fonts, unknown filters and
 * broken structure throw, so the caller quarantines the file instead of indexing wrong text.
 */
class Name { readonly name: string; constructor(name: string) { this.name = name; } }
class Ref { readonly id: number; constructor(id: number) { this.id = id; } }
class Op { readonly op: string; constructor(op: string) { this.op = op; } }
type Dict = Map<string, Obj>;
type Stream = { dict: Dict; raw: Buffer };
type Obj = null | boolean | number | Buffer | Name | Ref | Op | Obj[] | Dict | Stream;

const MAX_DEPTH = 64, MAX_STREAM = 64 << 20, MAX_TOTAL = 256 << 20, MAX_PAGES = 5000;
const isDict = (o: Obj | undefined): o is Dict => o instanceof Map;
const isStream = (o: Obj | undefined): o is Stream => !!o && typeof o === 'object' && 'raw' in o;
const nameOf = (o: Obj | undefined) => (o instanceof Name ? o.name : undefined);
const SPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)));

class Lexer {
  pos: number;
  readonly b: Buffer;
  constructor(b: Buffer, pos = 0) { this.b = b; this.pos = pos; }
  skip() {
    for (; this.pos < this.b.length; this.pos++) {
      const c = this.b[this.pos]!;
      if (c === 0x25) while (this.pos < this.b.length && this.b[this.pos] !== 10 && this.b[this.pos] !== 13) this.pos++;
      else if (!SPACE.has(c)) return;
    }
  }
  word(): string { const s = this.pos; while (this.pos < this.b.length && !SPACE.has(this.b[this.pos]!) && !DELIM.has(this.b[this.pos]!)) this.pos++; return this.b.toString('latin1', s, this.pos); }
  /** undefined at the end of input or at a closing bracket. */
  next(depth = 0): Obj | undefined {
    if (depth > MAX_DEPTH) throw new IntakeError('pdf: nested too deeply');
    this.skip();
    const b = this.b, c = b[this.pos];
    if (c === undefined) return undefined;
    if (c === 0x2f) { this.pos++; return new Name(this.word().replace(/#([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))); }
    if (c === 0x28) return this.string();
    if (c === 0x3c && b[this.pos + 1] === 0x3c) {
      this.pos += 2;
      const d: Dict = new Map();
      for (;;) {
        const k = this.next(depth + 1);
        if (k === undefined) break;
        if (!(k instanceof Name)) throw new IntakeError('pdf: bad dictionary');
        const v = this.next(depth + 1);
        if (v === undefined) throw new IntakeError('pdf: bad dictionary');
        d.set(k.name, v);
      }
      if (b[this.pos] !== 0x3e || b[this.pos + 1] !== 0x3e) throw new IntakeError('pdf: unclosed dictionary');
      this.pos += 2;
      return d;
    }
    if (c === 0x3c) {
      const end = b.indexOf(0x3e, this.pos);
      if (end < 0) throw new IntakeError('pdf: unclosed string');
      const h = b.toString('latin1', this.pos + 1, end).replace(/[\s\0]/g, '');
      if (/[^0-9a-f]/i.test(h)) throw new IntakeError('pdf: bad hex string');
      this.pos = end + 1;
      return Buffer.from(h.length % 2 ? `${h}0` : h, 'hex');
    }
    if (c === 0x5b) {
      this.pos++;
      const a: Obj[] = [];
      for (let v = this.next(depth + 1); v !== undefined; v = this.next(depth + 1)) a.push(v);
      if (b[this.pos] !== 0x5d) throw new IntakeError('pdf: unclosed array');
      this.pos++;
      return a;
    }
    if (c === 0x5d || c === 0x3e) return undefined;
    if (DELIM.has(c)) { this.pos++; return new Op(String.fromCharCode(c)); }
    const w = this.word();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) {
      if (/^\d+$/.test(w)) {
        const back = this.pos;
        this.skip(); const g = this.word(); this.skip();
        if (/^\d+$/.test(g) && b[this.pos] === 0x52 && (this.pos + 1 >= b.length || SPACE.has(b[this.pos + 1]!) || DELIM.has(b[this.pos + 1]!))) { this.pos++; return new Ref(Number(w)); }
        this.pos = back;
      }
      return Number(w);
    }
    return w === 'true' ? true : w === 'false' ? false : w === 'null' ? null : new Op(w);
  }
  string(): Buffer {
    const out: number[] = [], b = this.b;
    let depth = 0;
    for (;;) {
      const c = b[this.pos++];
      if (c === undefined) throw new IntakeError('pdf: unclosed string');
      if (c === 0x5c) {
        const e = b[this.pos++]!;
        const map: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 };
        if (e >= 48 && e <= 55) { let v = e - 48; for (let i = 0; i < 2 && b[this.pos]! >= 48 && b[this.pos]! <= 55; i++) v = v * 8 + b[this.pos++]! - 48; out.push(v & 255); }
        else if (e === 13) { if (b[this.pos] === 10) this.pos++; } else if (e !== 10) out.push(map[e] ?? e);
      } else if (c === 0x28) { if (depth++) out.push(c); }
      else if (c === 0x29) { if (!--depth) return Buffer.from(out); out.push(c); }
      else out.push(c);
    }
  }
}

type Page = { dict: Dict; resources: Dict; box: number[] | null };

class Pdf {
  readonly objects = new Map<number, Obj>();
  readonly trailers: Dict[] = [];
  #inflated = 0;

  constructor(b: Buffer) {
    if (b.subarray(0, 1024).indexOf('%PDF-') < 0) throw new IntakeError('pdf: no header');
    const re = /(?<![0-9])(\d{1,10})[\s\0]+\d{1,5}[\s\0]+obj\b|\btrailer\b/g;
    const text = b.toString('latin1');
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const lx = new Lexer(b, re.lastIndex);
      const v = lx.next();
      if (m[1] === undefined) { if (isDict(v)) this.trailers.push(v); re.lastIndex = Math.max(lx.pos, re.lastIndex); continue; }
      let obj: Obj = v ?? null;
      lx.skip();
      if (isDict(v) && text.startsWith('stream', lx.pos)) {
        let s = lx.pos + 6;
        if (b[s] === 13) s++;
        if (b[s] === 10) s++;
        const len = v.get('Length');
        let e = typeof len === 'number' ? s + len : -1;
        // The declared length is used only when it lands on the end marker.
        if (e < 0 || !/^[\s\0]*endstream/.test(text.slice(e, e + 20))) e = text.indexOf('endstream', s);
        if (e < 0) throw new IntakeError('pdf: unclosed stream');
        obj = { dict: v, raw: b.subarray(s, e) };
        lx.pos = e;
      }
      this.objects.set(Number(m[1]), obj); // A later definition replaces an earlier one, as an update does.
      re.lastIndex = Math.max(lx.pos, re.lastIndex);
    }
    for (const o of [...this.objects.values()]) if (isStream(o) && nameOf(o.dict.get('Type')) === 'XRef') this.trailers.push(o.dict);
    if (this.trailers.some((t) => t.has('Encrypt'))) throw new IntakeError('pdf: encrypted');
    const direct = new Set(this.objects.keys());
    for (const o of [...this.objects.values()]) {
      if (!isStream(o) || nameOf(o.dict.get('Type')) !== 'ObjStm') continue;
      const data = this.data(o), n = this.get(o.dict.get('N')), first = this.get(o.dict.get('First'));
      if (typeof n !== 'number' || typeof first !== 'number' || n > 1e5) throw new IntakeError('pdf: bad object stream');
      const head = new Lexer(data);
      const pairs = Array.from({ length: n }, () => [head.next(), head.next()]);
      for (const [id, off] of pairs) {
        if (typeof id !== 'number' || typeof off !== 'number') throw new IntakeError('pdf: bad object stream');
        // Without the cross-reference table the newer of two definitions is unknown.
        if (direct.has(id)) throw new IntakeError('pdf: object defined twice');
        this.objects.set(id, new Lexer(data, first + off).next() ?? null);
      }
    }
  }
  get(o: Obj | undefined): Obj | undefined { for (let i = 0; o instanceof Ref; i++) { if (i > 16) throw new IntakeError('pdf: reference loop'); o = this.objects.get(o.id); } return o; }
  dict(o: Obj | undefined): Dict { const d = this.get(o); return isDict(d) ? d : isStream(d) ? d.dict : new Map(); }
  data(s: Stream): Buffer {
    const f = this.get(s.dict.get('Filter')), list = f === undefined || f === null ? [] : Array.isArray(f) ? f : [f];
    const p = this.get(s.dict.get('DecodeParms'));
    for (const x of Array.isArray(p) ? p : [p]) { const pr = this.get(this.dict(x).get('Predictor')); if (typeof pr === 'number' && pr > 1) throw new IntakeError('pdf: unsupported predictor'); }
    let d = s.raw;
    for (const x of list) {
      const n = nameOf(this.get(x));
      if (n === 'FlateDecode' || n === 'Fl') d = inflateSync(d, { maxOutputLength: MAX_STREAM });
      else if (n === 'ASCIIHexDecode' || n === 'AHx') d = Buffer.from(d.toString('latin1').replace(/>[\s\S]*$/, '').replace(/\s/g, ''), 'hex');
      else if (n === 'ASCII85Decode' || n === 'A85') d = ascii85(d);
      else throw new IntakeError('pdf: unsupported filter');
      if ((this.#inflated += d.length) > MAX_TOTAL) throw new IntakeError('pdf: too large when expanded');
    }
    return d;
  }
  pages(): Page[] {
    const root = this.trailers.map((t) => t.get('Root')).filter((r) => r !== undefined).at(-1);
    const catalog = this.dict(root);
    const out: Page[] = [], seen = new Set<Dict>();
    const visit = (o: Obj | undefined, inherited: Dict, outerBox: number[] | null, depth: number) => {
      const d = this.dict(o);
      if (depth > MAX_DEPTH || seen.has(d)) throw new IntakeError('pdf: page tree loop');
      seen.add(d);
      const res = d.has('Resources') ? this.dict(d.get('Resources')) : inherited;
      const raw = this.get(d.get('CropBox') ?? d.get('MediaBox'));
      const box = Array.isArray(raw) && raw.length === 4 ? raw.map((v) => Number(this.get(v))) : outerBox;
      const children = this.get(d.get('Kids'));
      if (Array.isArray(children)) for (const k of children) visit(k, res, box, depth + 1);
      else if (nameOf(this.get(d.get('Type'))) === 'Page') out.push({ dict: d, resources: res, box });
      else throw new IntakeError('pdf: broken page tree');
      if (out.length > MAX_PAGES) throw new IntakeError('pdf: too many pages');
    };
    if (!catalog.has('Pages')) throw new IntakeError('pdf: no page tree');
    visit(catalog.get('Pages'), new Map(), null, 0);
    return out;
  }
}

function ascii85(d: Buffer): Buffer {
  const s = d.toString('latin1').replace(/\s/g, '').replace(/~>[\s\S]*$/, ''), out: number[] = [];
  for (let i = 0; i < s.length;) {
    if (s[i] === 'z') { out.push(0, 0, 0, 0); i++; continue; }
    const g = s.slice(i, i + 5); i += 5;
    let v = 0;
    for (const c of g.padEnd(5, 'u')) { const n = c.charCodeAt(0) - 33; if (n < 0 || n > 84) throw new IntakeError('pdf: bad ASCII85'); v = v * 85 + n; }
    if (g.length < 2 || v > 0xffffffff) throw new IntakeError('pdf: bad ASCII85');
    out.push(...[v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].slice(0, g.length - 1));
  }
  return Buffer.from(out);
}

const GLYPHS: Record<string, string> = Object.fromEntries('space:20 exclam:21 quotedbl:22 numbersign:23 dollar:24 percent:25 ampersand:26 quotesingle:27 parenleft:28 parenright:29 asterisk:2a plus:2b comma:2c hyphen:2d minus:2212 period:2e slash:2f zero:30 one:31 two:32 three:33 four:34 five:35 six:36 seven:37 eight:38 nine:39 colon:3a semicolon:3b less:3c equal:3d greater:3e question:3f at:40 bracketleft:5b backslash:5c bracketright:5d asciicircum:5e underscore:5f grave:60 braceleft:7b bar:7c braceright:7d asciitilde:7e bullet:2022 endash:2013 emdash:2014 quoteleft:2018 quoteright:2019 quotedblleft:201c quotedblright:201d ellipsis:2026 fi:fb01 fl:fb02 ff:fb00 ffi:fb03 ffl:fb04 section:a7 copyright:a9 registered:ae degree:b0 multiply:d7 divide:f7 trademark:2122'.split(' ').map((p) => { const [n, h] = p.split(':'); return [n, String.fromCodePoint(parseInt(h!, 16))]; }));
const glyph = (n: string): string | undefined => GLYPHS[n] ?? (/^[A-Za-z]$/.test(n) ? n : /^uni[0-9A-F]{4}$/.test(n) ? String.fromCodePoint(parseInt(n.slice(3), 16)) : undefined);

type Font = { decode(b: Buffer): { text: string; width: number; space: boolean }[] };
const utf16 = (b: Buffer) => { let s = ''; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b.readUInt16BE(i)); return s; };

function cmap(data: Buffer): { size: number; map: Map<number, string> } {
  const lx = new Lexer(data), map = new Map<number, string>(), stack: Obj[] = [];
  let size = 0;
  const num = (b: Obj | undefined) => { if (!Buffer.isBuffer(b) || b.length < 1 || b.length > 4) throw new IntakeError('pdf: bad character map'); return b.readUIntBE(0, b.length); };
  for (let o = lx.next(); o !== undefined; o = lx.next()) {
    if (!(o instanceof Op)) { stack.push(o); continue; }
    if (o.op === 'endcodespacerange') for (const c of stack) if (Buffer.isBuffer(c)) { if (size && size !== c.length) throw new IntakeError('pdf: mixed-width character map'); size = c.length; }
    if (o.op === 'endbfchar') for (let i = 0; i + 1 < stack.length; i += 2) map.set(num(stack[i]), utf16(stack[i + 1] as Buffer));
    if (o.op === 'endbfrange') for (let i = 0; i + 2 < stack.length; i += 3) {
      const a = num(stack[i]), z = num(stack[i + 1]), to = stack[i + 2]!;
      if (z - a > 0xffff) throw new IntakeError('pdf: bad character map');
      for (let c = a; c <= z; c++) {
        if (Array.isArray(to)) { const t = to[c - a]; if (Buffer.isBuffer(t)) map.set(c, utf16(t)); }
        else if (Buffer.isBuffer(to)) { const t = Buffer.from(to); if (t.length > 1) t.writeUInt16BE((t.readUInt16BE(t.length - 2) + c - a) & 0xffff, t.length - 2); map.set(c, utf16(t)); }
      }
    }
    stack.length = 0;
  }
  return { size, map };
}

function loadFont(pdf: Pdf, f: Dict): Font {
  const kind = nameOf(pdf.get(f.get('Subtype')));
  const tu = pdf.get(f.get('ToUnicode')), uni = isStream(tu) ? cmap(pdf.data(tu)) : null;
  const need = (t: string | undefined) => { if (t === undefined || t === '' || t === '\uFFFD' || t === '\0') throw new IntakeError('pdf: a character has no Unicode mapping'); return t; };
  if (kind === 'Type0') {
    if (!uni) throw new IntakeError('pdf: font without a Unicode map');
    const enc = nameOf(pdf.get(f.get('Encoding')));
    if (enc !== 'Identity-H') throw new IntakeError('pdf: unsupported font encoding');
    const list = pdf.get(f.get('DescendantFonts')), d = pdf.dict(Array.isArray(list) ? list[0] : undefined);
    const dw = pdf.get(d.get('DW')), w = pdf.get(d.get('W')), widths = new Map<number, number>();
    if (Array.isArray(w)) for (let i = 0; i < w.length;) {
      const a = Number(pdf.get(w[i])), n = pdf.get(w[i + 1]);
      if (Array.isArray(n)) { n.forEach((x, k) => widths.set(a + k, Number(pdf.get(x)))); i += 2; }
      else { for (let c = a; c <= Math.min(Number(n), 65535); c++) widths.set(c, Number(pdf.get(w[i + 2]))); i += 3; }
    }
    return { decode: (b) => {
      if (b.length % 2) throw new IntakeError('pdf: odd-length text');
      return Array.from({ length: b.length / 2 }, (_, i) => { const c = b.readUInt16BE(i * 2); return { text: need(uni.map.get(c)), width: (widths.get(c) ?? (typeof dw === 'number' ? dw : 1000)) / 1000, space: false }; });
    } };
  }
  const enc = pdf.get(f.get('Encoding')), base = nameOf(isDict(enc) ? pdf.get(enc.get('BaseEncoding')) : enc);
  const diff = new Map<number, string>();
  const list = isDict(enc) ? pdf.get(enc.get('Differences')) : undefined;
  if (Array.isArray(list)) { let c = 0; for (const x of list) { const v = pdf.get(x); if (typeof v === 'number') c = v; else diff.set(c++, nameOf(v) ?? ''); } }
  const symbolic = (Number(pdf.get(pdf.dict(f.get('FontDescriptor')).get('Flags')) ?? 0) & 4) !== 0;
  const win = new TextDecoder('windows-1252');
  const std = new Set(['WinAnsiEncoding', undefined, 'StandardEncoding', 'MacRomanEncoding']);
  const first = Number(pdf.get(f.get('FirstChar')) ?? 0), ws = pdf.get(f.get('Widths'));
  const matrix = pdf.get(f.get('FontMatrix')), scale = kind === 'Type3' && Array.isArray(matrix) ? Number(matrix[0]) : 0.001;
  return { decode: (b) => [...b].map((c) => {
    let t = uni?.map.get(c);
    if (t === undefined && diff.has(c)) t = glyph(diff.get(c)!);
    else if (t === undefined && !uni && std.has(base) && !(symbolic && !base)) {
      // Outside ASCII the encodings disagree, so only the Windows one is trusted there.
      if ((c >= 32 && c < 127) || (c > 159 && base === 'WinAnsiEncoding') || (c > 127 && base === 'WinAnsiEncoding')) t = win.decode(Uint8Array.of(c));
    }
    const w = Array.isArray(ws) ? pdf.get(ws[c - first]) : undefined;
    return { text: need(t), width: typeof w === 'number' ? w * scale : 0.5, space: c === 32 };
  }) };
}

type M = [number, number, number, number, number, number];
const mul = (a: M, b: M): M => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];

function pageText(pdf: Pdf, page: Page, warnings: Set<string>): string {
  let out = '', endX = 0, endY = 0, size = 0, started = false;
  const fonts = new Map<Dict, Font>();
  const box = page.box ?? [-Infinity, -Infinity, Infinity, Infinity];
  const [x0, x1] = [Math.min(box[0]!, box[2]!), Math.max(box[0]!, box[2]!)], [y0, y1] = [Math.min(box[1]!, box[3]!), Math.max(box[1]!, box[3]!)];
  const run = (data: Buffer, res: Dict, base: M, depth: number) => {
    if (depth > 12) throw new IntakeError('pdf: forms nested too deeply');
    type G = { ctm: M; font: Font | null; fs: number; tc: number; tw: number; th: number; tl: number; ts: number; tr: number };
    let g: G = { ctm: base, font: null, fs: 0, tc: 0, tw: 0, th: 1, tl: 0, ts: 0, tr: 0 };
    const saved: G[] = [];
    let tm: M = [1, 0, 0, 1, 0, 0], line = tm, a: Obj[] = [];
    const lx = new Lexer(data);
    const n = (i: number) => { const v = a[i]; if (typeof v !== 'number') throw new IntakeError('pdf: bad operand'); return v; };
    const m6 = (): M => [n(0), n(1), n(2), n(3), n(4), n(5)];
    const move = (x: number, y: number) => { line = mul([1, 0, 0, 1, x, y], line); tm = line; };
    const show = (o: Obj | undefined) => {
      if (!Buffer.isBuffer(o)) throw new IntakeError('pdf: bad operand');
      if (!g.font) throw new IntakeError('pdf: text without a font');
      for (const ch of g.font.decode(o)) {
        const at = mul([g.fs * g.th, 0, 0, g.fs, 0, g.ts], mul(tm, g.ctm)), h = Math.hypot(at[2], at[3]) || 1;
        tm = mul([1, 0, 0, 1, (ch.width * g.fs + g.tc + (ch.space ? g.tw : 0)) * g.th, 0], tm);
        // Text a reader cannot see is not evidence.
        if (g.tr === 3 || g.tr === 7) { warnings.add('invisible_text_dropped'); continue; }
        if (at[4] < x0 || at[4] > x1 || at[5] < y0 || at[5] > y1) { if (ch.text.trim()) warnings.add('off_page_text_dropped'); continue; }
        if (started) {
          const dy = Math.abs(at[5] - endY), lineH = Math.max(h, size);
          if (dy > lineH * 1.8) out += '\n\n';
          else if (dy > lineH * 0.45) out += '\n';
          else if ((at[4] - endX > lineH * 0.15 || at[4] < endX - lineH) && !/\s$/.test(out) && !/^\s/.test(ch.text)) out += ' ';
        }
        out += ch.text;
        const after = mul([g.fs * g.th, 0, 0, g.fs, 0, g.ts], mul(tm, g.ctm));
        endX = after[4] - g.tc * g.th; endY = at[5]; size = h; started = true;
      }
    };
    for (let o = lx.next(); o !== undefined || lx.pos < data.length; o = lx.next()) {
      if (o === undefined) throw new IntakeError('pdf: broken page content');
      if (!(o instanceof Op)) { a.push(o); continue; }
      switch (o.op) {
        case 'q': saved.push({ ...g }); break;
        case 'Q': g = saved.pop() ?? g; break;
        case 'cm': g.ctm = mul(m6(), g.ctm); break;
        case 'BT': tm = line = [1, 0, 0, 1, 0, 0]; break;
        case 'Tf': {
          const d = pdf.dict(pdf.dict(res.get('Font')).get(nameOf(a[0]) ?? ''));
          if (!d.size) throw new IntakeError('pdf: missing font');
          if (!fonts.has(d)) fonts.set(d, loadFont(pdf, d));
          g.font = fonts.get(d)!; g.fs = n(1); break;
        }
        case 'Tc': g.tc = n(0); break;
        case 'Tw': g.tw = n(0); break;
        case 'Tz': g.th = n(0) / 100; break;
        case 'TL': g.tl = n(0); break;
        case 'Ts': g.ts = n(0); break;
        case 'Tr': g.tr = n(0); break;
        case 'Td': move(n(0), n(1)); break;
        case 'TD': g.tl = -n(1); move(n(0), n(1)); break;
        case 'Tm': tm = line = m6(); break;
        case 'T*': move(0, -g.tl); break;
        case 'Tj': show(a[0]); break;
        case "'": move(0, -g.tl); show(a[0]); break;
        case '"': g.tw = n(0); g.tc = n(1); move(0, -g.tl); show(a[2]); break;
        case 'TJ': for (const x of Array.isArray(a[0]) ? a[0] : []) { if (typeof x === 'number') tm = mul([1, 0, 0, 1, (-x / 1000) * g.fs * g.th, 0], tm); else show(x); } break;
        case 'BI': { const end = /[\s\0]EI(?=[\s\0]|$)/g; end.lastIndex = lx.pos; const m = end.exec(data.toString('latin1')); if (!m) throw new IntakeError('pdf: broken inline image'); lx.pos = end.lastIndex; break; }
        case 'Do': {
          const x = pdf.get(pdf.dict(res.get('XObject')).get(nameOf(a[0]) ?? ''));
          if (isStream(x) && nameOf(pdf.get(x.dict.get('Subtype'))) === 'Form') {
            const mt = pdf.get(x.dict.get('Matrix')), mm = Array.isArray(mt) && mt.length === 6 ? (mt.map((v) => Number(pdf.get(v))) as M) : ([1, 0, 0, 1, 0, 0] as M);
            run(pdf.data(x), x.dict.has('Resources') ? pdf.dict(x.dict.get('Resources')) : res, mul(mm, g.ctm), depth + 1);
          }
          break;
        }
        default: break;
      }
      a = [];
    }
  };
  const c = pdf.get(page.dict.get('Contents'));
  const parts = (Array.isArray(c) ? c : [c]).map((x) => pdf.get(x)).filter(isStream).map((s) => pdf.data(s));
  run(Buffer.concat(parts.flatMap((p) => [p, Buffer.from('\n')])), page.resources, [1, 0, 0, 1, 0, 0], 0);
  return out;
}

export function parsePdf(bytes: Uint8Array): Parsed {
  const pdf = new Pdf(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const blocks: Block[] = [], warnings = new Set<string>(), heading: string[] = [];
  pdf.pages().forEach((p, i) => {
    const text = pageText(pdf, p, warnings).normalize('NFKC');
    const parts = text.split(/\n{2,}/).map((t) => t.trim()).filter(Boolean);
    if (!parts.length) warnings.add(`page_without_text:${i + 1}`);
    for (const t of parts) blocks.push({ text: t, heading, locator: { kind: 'page', page: i + 1 } });
  });
  if (!blocks.length) throw new IntakeError('pdf: no text layer');
  return { blocks, warnings: [...warnings].sort() };
}
