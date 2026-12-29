import { IntakeError } from '../canonical.ts';
import { inflateSync } from 'node:zlib';
import { standardWidths } from './font-widths.ts';
import { apart, Canvas, HOLD, type Box, type Colour, type HoldReason } from './pdf-paint.ts';
import type { Block, HeldPage, Parsed } from './types.ts';

/**
 * Text and page numbers from PDFs that carry a text layer. Encryption, unmapped fonts, unknown filters and
 * broken structure throw, so the caller quarantines the file instead of indexing wrong text. A page on which
 * it cannot tell what a reader sees is held whole, and the other pages stay.
 */
class Name { readonly name: string; constructor(name: string) { this.name = name; } }
class Ref { readonly id: number; constructor(id: number) { this.id = id; } }
class Op { readonly op: string; constructor(op: string) { this.op = op; } }
type Dict = Map<string, Obj>;
type Stream = { dict: Dict; raw: Buffer };
type Obj = null | boolean | number | Buffer | Name | Ref | Op | Obj[] | Dict | Stream;

const MAX_DEPTH = 64, MAX_STREAM = 64 << 20, MAX_TOTAL = 256 << 20, MAX_PAGES = 5000;
/** Steps one file may cost. A small file can ask for endless work, by calling forms or repeating ranges. */
const MAX_WORK = 30_000_000, FORM_COST = 500, MAP_COST = 4;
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

const ALL: Box = [-Infinity, -Infinity, Infinity, Infinity];
const meet = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
type Page = { dict: Dict; resources: Dict; box: Box };

class Pdf {
  readonly objects = new Map<number, Obj>();
  readonly trailers: Dict[] = [];
  #inflated = 0;
  #work = 0;
  /** Optional content that is switched off when the file opens. */
  #off: (id: number) => boolean = () => false;
  /** Some layers go on or off by themselves, for example on paper. */
  viewerDecides = false;

  constructor(b: Buffer) {
    if (b.subarray(0, 1024).indexOf('%PDF-') < 0) throw new IntakeError('pdf: no header');
    const re = /(?<![0-9])(\d{1,10})[\s\0]+\d{1,5}[\s\0]+obj\b|\btrailer\b|%[^\r\n]*/g;
    const text = b.toString('latin1'), found = new Map<number, { at: number; from: number; to: number }[]>();
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[0][0] === '%') {
        // No reader follows an object inside a comment, and taking either version would be a guess.
        if (/\d[\s\0]+\d{1,5}[\s\0]+obj\b/.test(m[0])) throw new IntakeError('pdf: object inside a comment');
        continue;
      }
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
      const id = Number(m[1]), one = { at: m.index, from: m.index + m[0].length, to: lx.pos };
      this.objects.set(id, obj); // A later definition replaces an earlier one, as an update does. `#settle` checks that it was one.
      if (found.has(id)) found.get(id)!.push(one); else found.set(id, [one]);
      re.lastIndex = Math.max(lx.pos, re.lastIndex);
    }
    for (const o of [...this.objects.values()]) if (isStream(o) && nameOf(o.dict.get('Type')) === 'XRef') this.trailers.push(o.dict);
    if (this.trailers.some((t) => t.has('Encrypt'))) throw new IntakeError('pdf: encrypted');
    const roots = new Set(this.trailers.flatMap((t) => { const x = t.get('Root'); return x instanceof Ref ? [x.id] : []; }));
    if (roots.size > 1) throw new IntakeError('pdf: two document roots');
    const table = this.#table(text, found);
    for (const [id, all] of found) {
      const last = all.at(-1)!, words = (x: { from: number; to: number }) => text.slice(x.from, x.to);
      if (all.some((x) => words(x) !== words(last)) && table?.get(id) !== last.at) throw new IntakeError('pdf: object defined twice');
    }
    const direct = new Set(this.objects.keys()), packed = new Set<number>();
    for (const o of [...this.objects.values()]) {
      if (!isStream(o) || nameOf(o.dict.get('Type')) !== 'ObjStm') continue;
      const data = this.data(o), n = this.get(o.dict.get('N')), first = this.get(o.dict.get('First'));
      if (typeof n !== 'number' || typeof first !== 'number' || n > 1e5) throw new IntakeError('pdf: bad object stream');
      const head = new Lexer(data);
      const pairs = Array.from({ length: n }, () => [head.next(), head.next()]);
      for (const [id, off] of pairs) {
        if (typeof id !== 'number' || typeof off !== 'number') throw new IntakeError('pdf: bad object stream');
        // Without the cross-reference table the newer of two definitions is unknown.
        if (direct.has(id) || packed.has(id)) throw new IntakeError('pdf: object defined twice');
        packed.add(id);
        const at = new Lexer(data, first + off);
        this.objects.set(id, at.next() ?? null);
        this.spend(at.pos - first - off);
      }
    }
    // What the newest table leaves out or marks as free is not there for a reader.
    if (table) for (const id of [...this.objects.keys()]) if (!table.has(id)) this.objects.delete(id);
  }
  /**
   * Where the cross-reference tables say that each object is, the newest first: an offset, or -1 inside an object stream. Null if they are missing, broken or
   * of a kind that is not read here. A viewer then searches the file as this program does, so nothing is lost, but nothing settles two versions either.
   */
  #table(text: string, found: ReadonlyMap<number, readonly { at: number }[]>): Map<number, number> | null {
    const end = text.lastIndexOf('startxref'), start = end < 0 ? null : /^startxref\s+(\d+)/.exec(text.slice(end, end + 40)), base = text.indexOf('%PDF-');
    const out = new Map<number, number>(), free = new Set<number>(), done = new Set<number>(), bytes = Buffer.from(text, 'latin1');
    const put = (id: number, at: number | null) => { this.spend(1); if (out.has(id) || free.has(id)) return; if (at === null) free.add(id); else out.set(id, at < 0 ? at : at + base); };
    const todo = start ? [Number(start[1])] : [];
    if (!todo.length) return null;
    while (todo.length) {
      const pos = todo.shift()! + base;
      if (done.has(pos) || done.size > 100 || !(pos < text.length)) return null;
      done.add(pos);
      let dict: Dict;
      if (/^\s*xref\s/.test(text.slice(pos, pos + 12))) {
        const lx = new Lexer(bytes, text.indexOf('xref', pos) + 4), row = /\s*(\d+)\s+(\d+)\s+([nf])(?=\s)/y, part = /\s*(\d+)\s+(\d+)(?=\s)/y;
        for (let p = part.exec((part.lastIndex = lx.pos, text)); p; p = part.exec((part.lastIndex = lx.pos, text))) {
          lx.pos = part.lastIndex;
          for (let i = 0; i < Number(p[2]); i++) {
            row.lastIndex = lx.pos;
            const e = row.exec(text);
            if (!e) return null;
            put(Number(p[1]) + i, e[3] === 'n' ? Number(e[1]) : null);
            lx.pos = row.lastIndex;
          }
        }
        if (!/^\s*trailer/.test(text.slice(lx.pos, lx.pos + 20))) return null;
        lx.pos = text.indexOf('trailer', lx.pos) + 7;
        const t = lx.next();
        if (!isDict(t)) return null;
        dict = t;
        // The table of a hybrid file is completed by a stream, which counts before any older table.
        const more = dict.get('XRefStm'), prev = dict.get('Prev');
        if (typeof prev === 'number') todo.unshift(prev);
        if (typeof more === 'number') todo.unshift(more);
      } else {
        const head = /^\s*(\d+)\s+\d+\s+obj\b/.exec(text.slice(pos, pos + 40)), s = head ? this.objects.get(Number(head[1])) : undefined;
        if (!isStream(s) || nameOf(s.dict.get('Type')) !== 'XRef' || found.get(Number(head![1]))!.length > 1) return null;
        dict = s.dict;
        const w = dict.get('W'), size = dict.get('Size'), index = dict.get('Index') ?? [0, size ?? 0];
        let d: Buffer;
        try { d = this.data(s); } catch { return null; }
        if (!Array.isArray(w) || w.length !== 3 || !w.every((x) => typeof x === 'number' && x >= 0 && x <= 6) || !Array.isArray(index)) return null;
        const [a, b, c] = w as number[];
        let at = 0;
        for (let i = 0; i + 1 < index.length; i += 2) for (let k = 0; k < Number(index[i + 1]); k++) {
          if (at + a! + b! + c! > d.length) return null;
          const kind = a ? d.readUIntBE(at, a) : 1, field = b ? d.readUIntBE(at + a!, b) : 0;
          put(Number(index[i]) + k, kind === 1 ? field : kind === 2 ? -1 : null);
          at += a! + b! + c!;
        }
        const prev = dict.get('Prev');
        if (typeof prev === 'number') todo.unshift(prev);
      }
    }
    // One wrong entry is enough for a viewer to give up the table, so it settles nothing.
    for (const [id, at] of out) if (at >= 0) {
      const hit = found.get(id)?.find((x) => at <= x.at && x.at - at < 8 && !text.slice(at, x.at).trim());
      if (!hit) return null;
      out.set(id, hit.at);
    }
    return out;
  }
  spend(steps: number) { this.#work += Number.isFinite(steps) ? Math.max(0, steps) : MAX_WORK; if (this.#work > MAX_WORK) throw new IntakeError('pdf: too much work'); }
  #hiddenLayers(catalog: Dict) {
    const d = this.dict(this.dict(catalog.get('OCProperties')).get('D'));
    const auto = this.get(d.get('AS'));
    this.viewerDecides = Array.isArray(auto) && auto.length > 0;
    const ids = (k: string) => { const a = this.get(d.get(k)); return new Set(Array.isArray(a) ? a.flatMap((r) => (r instanceof Ref ? [r.id] : [])) : []); };
    const off = ids('OFF'), shown = ids('ON'), none = nameOf(this.get(d.get('BaseState'))) === 'OFF';
    this.#off = (id) => off.has(id) || (none && !shown.has(id));
  }
  /** Whether a layer, or a rule about several layers, hides what it marks. */
  hides(o: Obj | undefined): boolean {
    if (o instanceof Ref && nameOf(this.dict(o).get('Type')) !== 'OCMD') return this.#off(o.id);
    const d = this.dict(o);
    if (nameOf(d.get('Type')) !== 'OCMD') return false;
    if (d.has('VE')) throw new IntakeError('pdf: unsupported layer rule');
    const g = d.get('OCGs'), list = g instanceof Ref && !Array.isArray(this.get(g)) ? [g] : this.get(g);
    const off = (Array.isArray(list) ? list : []).flatMap((r) => (r instanceof Ref ? [this.#off(r.id)] : []));
    if (!off.length) return false;
    const p = nameOf(this.get(d.get('P'))) ?? 'AnyOn';
    return p === 'AllOn' ? off.some(Boolean) : p === 'AnyOff' ? !off.some(Boolean) : p === 'AllOff' ? !off.every(Boolean) : off.every(Boolean);
  }
  get(o: Obj | undefined): Obj | undefined { for (let i = 0; o instanceof Ref; i++) { if (i > 16) throw new IntakeError('pdf: reference loop'); o = this.objects.get(o.id); } return o; }
  dict(o: Obj | undefined): Dict { const d = this.get(o); return isDict(d) ? d : isStream(d) ? d.dict : new Map(); }
  data(s: Stream): Buffer {
    const f = this.get(s.dict.get('Filter')), list = f === undefined || f === null ? [] : Array.isArray(f) ? f : [f];
    const p = this.get(s.dict.get('DecodeParms'));
    for (const x of Array.isArray(p) ? p : [p]) { const pr = this.get(this.dict(x).get('Predictor')); if (typeof pr === 'number' && pr > 1) throw new IntakeError('pdf: unsupported predictor'); }
    let d = s.raw;
    const count = () => { if ((this.#inflated += d.length) > MAX_TOTAL) throw new IntakeError('pdf: too large when expanded'); };
    count();
    for (const x of list) {
      const n = nameOf(this.get(x));
      if (n === 'FlateDecode' || n === 'Fl') { try { d = inflateSync(d, { maxOutputLength: MAX_STREAM }); } catch (e) { throw new IntakeError((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? 'pdf: too large when expanded' : 'pdf: compressed data is damaged'); } }
      else if (n === 'ASCIIHexDecode' || n === 'AHx') d = Buffer.from(d.toString('latin1').replace(/>[\s\S]*$/, '').replace(/\s/g, ''), 'hex');
      else if (n === 'ASCII85Decode' || n === 'A85') d = ascii85(d);
      else throw new IntakeError('pdf: unsupported filter');
      count();
    }
    return d;
  }
  box(o: Obj | undefined): Box | null {
    const raw = this.get(o), v = Array.isArray(raw) && raw.length === 4 ? raw.map((x) => Number(this.get(x))) : null;
    return v && v.every(Number.isFinite) ? [Math.min(v[0]!, v[2]!), Math.min(v[1]!, v[3]!), Math.max(v[0]!, v[2]!), Math.max(v[1]!, v[3]!)] : null;
  }
  pages(): Page[] {
    const root = this.trailers.map((t) => t.get('Root')).filter((r) => r !== undefined).at(-1);
    const catalog = this.dict(root);
    const out: Page[] = [], seen = new Set<Dict>();
    const visit = (o: Obj | undefined, inherited: Dict, outer: { crop: Box | null; media: Box | null }, depth: number) => {
      const d = this.dict(o);
      if (depth > MAX_DEPTH || seen.has(d)) throw new IntakeError('pdf: page tree loop');
      seen.add(d);
      const res = d.has('Resources') ? this.dict(d.get('Resources')) : inherited;
      const crop = this.box(d.get('CropBox')) ?? outer.crop, media = this.box(d.get('MediaBox')) ?? outer.media;
      const children = this.get(d.get('Kids'));
      if (Array.isArray(children)) for (const k of children) visit(k, res, { crop, media }, depth + 1);
      else if (nameOf(this.get(d.get('Type'))) === 'Page') out.push({ dict: d, resources: res, box: meet(crop ?? ALL, media ?? ALL) });
      else throw new IntakeError('pdf: broken page tree');
      if (out.length > MAX_PAGES) throw new IntakeError('pdf: too many pages');
    };
    if (!catalog.has('Pages')) throw new IntakeError('pdf: no page tree');
    this.#hiddenLayers(catalog);
    visit(catalog.get('Pages'), new Map(), { crop: null, media: null }, 0);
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

type Font = { /** Its glyphs have their own scale, so the type size says nothing about what is seen. */ ownScale?: boolean; decode(b: Buffer): { text: string; width: number; space: boolean; /** The font names one letter for this code and its Unicode map another. */ conflict?: boolean }[] };
const WORD = /[\p{L}\p{N}]/u;
const utf16 = (b: Buffer) => { let s = ''; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b.readUInt16BE(i)); return s; };

function cmap(pdf: Pdf, data: Buffer): { size: number; map: Map<number, string> } {
  const lx = new Lexer(data), map = new Map<number, string>(), stack: Obj[] = [];
  let size = 0;
  const num = (b: Obj | undefined) => { if (!Buffer.isBuffer(b) || b.length < 1 || b.length > 4) throw new IntakeError('pdf: bad character map'); return b.readUIntBE(0, b.length); };
  for (let o = lx.next(); o !== undefined; o = lx.next()) {
    pdf.spend(1);
    if (!(o instanceof Op)) { stack.push(o); continue; }
    if (o.op === 'endcodespacerange') for (const c of stack) if (Buffer.isBuffer(c)) { if (size && size !== c.length) throw new IntakeError('pdf: mixed-width character map'); size = c.length; }
    if (o.op === 'endbfchar') for (let i = 0; i + 1 < stack.length; i += 2) map.set(num(stack[i]), utf16(stack[i + 1] as Buffer));
    if (o.op === 'endbfrange') for (let i = 0; i + 2 < stack.length; i += 3) {
      const a = num(stack[i]), z = num(stack[i + 1]), to = stack[i + 2]!;
      if (z - a > 0xffff) throw new IntakeError('pdf: bad character map');
      pdf.spend((z - a + 1) * MAP_COST);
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
  const tu = pdf.get(f.get('ToUnicode')), uni = isStream(tu) ? cmap(pdf, pdf.data(tu)) : null;
  const need = (t: string | undefined) => { if (t === undefined || t === '' || /[\uFFFD\0-\x08\x0E-\x1F\x7F-\x9F]/.test(t)) throw new IntakeError('pdf: a character has no Unicode mapping'); return t; };
  if (kind === 'Type0') {
    if (!uni) throw new IntakeError('pdf: font without a Unicode map');
    const enc = nameOf(pdf.get(f.get('Encoding')));
    if (enc !== 'Identity-H') throw new IntakeError('pdf: unsupported font encoding');
    const list = pdf.get(f.get('DescendantFonts')), d = pdf.dict(Array.isArray(list) ? list[0] : undefined);
    const dw = pdf.get(d.get('DW')), w = pdf.get(d.get('W')), widths = new Map<number, number>();
    if (Array.isArray(w)) for (let i = 0; i < w.length;) {
      const a = Number(pdf.get(w[i])), n = pdf.get(w[i + 1]);
      if (Array.isArray(n)) { n.forEach((x, k) => widths.set(a + k, Number(pdf.get(x)))); i += 2; }
      else { pdf.spend(Math.min(Number(n), 65535) - a + 1); for (let c = a; c <= Math.min(Number(n), 65535); c++) widths.set(c, Number(pdf.get(w[i + 2]))); i += 3; }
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
  const name = nameOf(pdf.get(f.get('BaseFont'))) ?? '', pictorial = /(?:^|\+)(?:Symbol|ZapfDingbats|Wingdings|Webdings)/i.test(name);
  const win = new TextDecoder('windows-1252');
  const std = new Set(['WinAnsiEncoding', undefined, 'StandardEncoding', 'MacRomanEncoding']);
  const first = Number(pdf.get(f.get('FirstChar')) ?? 0), ws = pdf.get(f.get('Widths'));
  const matrix = pdf.get(f.get('FontMatrix')), scale = kind === 'Type3' && Array.isArray(matrix) ? Number(matrix[0]) : 0.001;
  const known = Array.isArray(ws) ? null : standardWidths(name);
  if (!Array.isArray(ws) && !known && !pictorial) throw new IntakeError('pdf: font without widths');
  return { ownScale: kind === 'Type3', decode: (b) => [...b].map((c) => {
    let t = uni?.map.get(c);
    const plain = diff.has(c) ? glyph(diff.get(c)!) : !symbolic && !pictorial && base && std.has(base) && c > 32 && c < 127 ? String.fromCharCode(c) : undefined, conflict = !!t && !!plain && WORD.test(plain) && t.normalize('NFKC') !== plain.normalize('NFKC');
    if (t === undefined && diff.has(c)) t = glyph(diff.get(c)!);
    else if (t === undefined && !uni && std.has(base) && !(symbolic && !base) && (!pictorial || c === 32)) {
      // Outside ASCII the encodings disagree, so only the Windows one is trusted there.
      if ((c >= 32 && c < 127) || (c > 159 && base === 'WinAnsiEncoding') || (c > 127 && base === 'WinAnsiEncoding')) t = win.decode(Uint8Array.of(c));
    }
    const w = Array.isArray(ws) ? pdf.get(ws[c - first]) : undefined;
    return { text: need(t), width: typeof w === 'number' ? w * scale : known ? known(c) / 1000 : 0.5, space: c === 32, conflict };
  }) };
}

type M = [number, number, number, number, number, number];
const mul = (a: M, b: M): M => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];

type State = { ctm: M; font: Font | null; fs: number; tc: number; tw: number; th: number; tl: number; ts: number; tr: number; fill: number; stroke: number; clip: Box; /** Clips that are more than one upright rectangle. */ odd: { boxes: Box[]; exact: boolean }[]; ink: Colour | null; edge: Colour | null; spaces: [Obj | undefined, Obj | undefined]; lw: number; /** A mask or an unusual way to mix colours is on. */ mixed: boolean };
/** Text smaller than this, in points, cannot be read. */
const TINY = 1;
const bounds = (m: M, x0: number, y0: number, x1: number, y1: number): Box => {
  const xs = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => x! * m[0] + y! * m[2] + m[4]), ys = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => x! * m[1] + y! * m[3] + m[5]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const BLACK: Colour = [0, 0, 0];
/** A colour in one of the usual spaces, or null if working it out would be a guess. */
function colourOf(pdf: Pdf, space: Obj | undefined, v: number[]): Colour | null {
  const s = pdf.get(space), kind = nameOf(Array.isArray(s) ? pdf.get(s[0]) : s);
  if (v.some((x) => !Number.isFinite(x))) return null;
  const n = kind === 'DeviceGray' || kind === 'CalGray' || kind === 'G' ? 1 : kind === 'DeviceRGB' || kind === 'CalRGB' || kind === 'RGB' ? 3 : kind === 'DeviceCMYK' || kind === 'CMYK' ? 4 : kind === 'ICCBased' && Array.isArray(s) ? Number(pdf.get(pdf.dict(s[1]).get('N'))) : 0;
  const c = v.map((x) => Math.min(1, Math.max(0, x)));
  if (kind === 'Separation' && Array.isArray(s) && c.length === 1 && ['Black', 'All'].includes(nameOf(pdf.get(s[1])) ?? '')) return [1 - c[0]!, 1 - c[0]!, 1 - c[0]!];
  if (!n || c.length !== n) return null;
  return n === 1 ? [c[0]!, c[0]!, c[0]!] : n === 3 ? (c as Colour) : n === 4 ? (c.slice(0, 3).map((x) => (1 - x) * (1 - c[3]!)) as Colour) : null;
}
const START: Record<string, number[]> = { DeviceGray: [0], G: [0], CalGray: [0], DeviceRGB: [0, 0, 0], RGB: [0, 0, 0], CalRGB: [0, 0, 0], DeviceCMYK: [0, 0, 0, 1], CMYK: [0, 0, 0, 1], Separation: [1] };

type Sub = { pts: [number, number][]; curved: boolean; closed: boolean };
const around = (p: readonly [number, number][]): Box => { let b: Box = [Infinity, Infinity, -Infinity, -Infinity]; for (const [x, y] of p) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)]; return b; };
const level = (a: readonly [number, number], b: readonly [number, number]) => Math.abs(a[0] - b[0]) < 0.05 || Math.abs(a[1] - b[1]) < 0.05;
/** The box of a plain upright rectangle, or null for any other shape. */
const rect = (s: Sub): Box | null => {
  const p = s.pts.length === 5 && level(s.pts[0]!, s.pts[4]!) && Math.hypot(s.pts[0]![0] - s.pts[4]![0], s.pts[0]![1] - s.pts[4]![1]) < 0.05 ? s.pts.slice(0, 4) : s.pts;
  return !s.curved && p.length === 4 && p.every((x, i) => level(x, p[(i + 1) % 4]!)) && !level(p[0]!, p[2]!) ? around(p) : null;
};
/** Anything thinner, in points, is a line and hides no letter. */
const THIN = 1.2;

const isDigit = (c: string | undefined) => !!c && /\p{Nd}/u.test(c);

function pageText(pdf: Pdf, page: Page, warnings: Set<string>): { text: string; held: Set<HoldReason> } {
  const canvas = new Canvas((n) => pdf.spend(n));
  let cur: { from: number; to: number; up: number; h: number; dir: number; text: string; gap: boolean } | null = null;
  const close = () => { if (cur) canvas.run({ from: cur.from, to: cur.to, up: cur.up, h: cur.h, dir: cur.dir, gap: cur.gap, words: cur.text.match(/\p{L}{2,}/gu)?.length ?? 0 }); cur = null; };
  let out = '', endX = 0, endY = 0, size = 0, started = false, ux = 1, uy = 0;
  let edge: { x: number; y: number; cut: boolean } | null = null;
  const fonts = new Map<Dict, Font>();
  const run = (data: Buffer, res: Dict, start: State, depth: number, outer: boolean[]) => {
    if (depth > 12) throw new IntakeError('pdf: forms nested too deeply');
    let g: State = { ...start };
    const saved: State[] = [], marked: boolean[] = [], layered: boolean[] = [...outer];
    let tm: M = [1, 0, 0, 1, 0, 0], line = tm, a: Obj[] = [], path: Sub[] = [], clips = false, latin: string | null = null;
    const lx = new Lexer(data);
    const n = (i: number) => { const v = a[i]; if (typeof v !== 'number') throw new IntakeError('pdf: bad operand'); return v; };
    const m6 = (): M => [n(0), n(1), n(2), n(3), n(4), n(5)];
    const move = (x: number, y: number) => { line = mul([1, 0, 0, 1, x, y], line); tm = line; };
    const at = (x: number, y: number): [number, number] => [x * g.ctm[0] + y * g.ctm[2] + g.ctm[4], x * g.ctm[1] + y * g.ctm[3] + g.ctm[5]];
    const seen = () => !marked.includes(true);
    /** What is painted here is cut to the clip and the page. A clip of another shape makes the area uncertain, not smaller. */
    const cover = (b: Box, colour: Colour | null, alpha: number, exact: boolean) => { const c = meet(meet(b, g.clip), page.box); canvas.paint(c, g.mixed ? null : colour, alpha, exact && !g.odd.length); };
    const fillPath = () => {
      const boxes = path.map((s) => ({ r: rect(s), b: around(s.pts) }));
      pdf.spend(boxes.length);
      for (const [i, { r, b }] of boxes.entries()) {
        if (Math.min(b[2] - b[0], b[3] - b[1]) < THIN) { if (g.fill >= 0.05) canvas.line(meet(b, g.clip)); continue; }
        // One shape inside another may be a hole.
        const alone = boxes.length === 1 || (boxes.length <= 200 && boxes.every((o, k) => k === i || apart(o.b, b)));
        if (boxes.length > 1 && boxes.length <= 200) pdf.spend(boxes.length);
        cover(b, g.ink, g.fill, r !== null && alone);
      }
    };
    const strokePath = (shut: boolean) => {
      const lw = Math.max(0.1, g.lw * Math.sqrt(Math.abs(g.ctm[0] * g.ctm[3] - g.ctm[1] * g.ctm[2])));
      for (const s of path) for (let i = 0; i < s.pts.length; i++) {
        const p = s.pts[i]!, q = s.pts[i + 1] ?? (s.closed || shut ? s.pts[0] : undefined);
        if (!q) continue;
        pdf.spend(1);
        const b = around([p, q]), wide: Box = [b[0] - lw / 2, b[1] - lw / 2, b[2] + lw / 2, b[3] + lw / 2];
        if (lw >= THIN) cover(wide, g.edge, g.stroke, level(p, q) && !s.curved);
        else if (Math.abs(p[1] - q[1]) < 0.05 && g.stroke >= 0.05) canvas.line(meet(wide, g.clip));
      }
    };
    const setFont = (o: Obj | undefined, size: number) => {
      const d = pdf.dict(o);
      if (!d.size) throw new IntakeError('pdf: missing font');
      if (!fonts.has(d)) fonts.set(d, loadFont(pdf, d));
      g.font = fonts.get(d)!; g.fs = size;
    };
    const show = (o: Obj | undefined) => {
      if (!Buffer.isBuffer(o)) throw new IntakeError('pdf: bad operand');
      if (!g.font) throw new IntakeError('pdf: text without a font');
      for (const ch of g.font.decode(o)) {
        pdf.spend(1);
        const place = () => mul([g.fs * g.th, 0, 0, g.fs, 0, g.ts], mul(tm, g.ctm));
        const at = place(), h = Math.hypot(at[2], at[3]), was = tm;
        tm = mul([1, 0, 0, 1, ch.width * g.fs * g.th, 0], was);
        const after = place();
        tm = mul([1, 0, 0, 1, (ch.width * g.fs + g.tc + (ch.space ? g.tw : 0)) * g.th, 0], was);
        // Text a reader cannot see is not evidence.
        const drop = (w: string) => { if (ch.text.trim()) warnings.add(w); };
        const core = bounds(at, (ch.width || 0.1) * 0.15, 0.08, (ch.width || 0.1) * 0.85, 0.45);
        const ink = bounds(at, 0, -0.2, ch.width || 0.1, 0.7), alpha = g.tr % 4 === 1 ? g.stroke : g.tr % 4 === 2 ? Math.max(g.fill, g.stroke) : g.fill;
        if (g.tr > 3) canvas.hold('text_used_as_clip');
        if (g.tr === 3 || g.tr === 7 || alpha < 0.05) { drop('invisible_text_dropped'); continue; }
        if (marked.includes(true)) { drop('hidden_layer_dropped'); continue; }
        if (!g.font.ownScale && h < TINY) { drop('tiny_text_dropped'); continue; }
        const lost = apart(ink, page.box) ? 'off_page_text_dropped' : apart(ink, g.clip) ? 'clipped_text_dropped' : null;
        if (ch.text.trim()) {
          // A line that is cut between two letters reads like a whole one: 40 becomes 4.
          if (edge && edge.cut !== !!lost && Math.hypot(at[4] - edge.x, at[5] - edge.y) < h) canvas.hold('text_partly_clipped');
          edge = { x: after[4], y: after[5], cut: !!lost };
        }
        if (lost) { drop(lost); continue; }
        if (ch.text.trim()) {
          if (g.font.ownScale && WORD.test(ch.text)) canvas.hold('drawn_font');
          if (ch.conflict) canvas.hold('font_maps_disagree');
          if (g.mixed) canvas.hold('blend_or_mask');
          if (pdf.viewerDecides && layered.includes(true)) canvas.hold('layer_depends_on_viewer');
          const fits = (b: Box) => core[0] >= b[0] - 0.5 && core[1] >= b[1] - 0.5 && core[2] <= b[2] + 0.5 && core[3] <= b[3] + 0.5;
          if (!fits(g.clip) || !fits(page.box) || g.odd.some((c) => !c.exact || !c.boxes.some(fits))) canvas.hold('text_partly_clipped');
          const colour = g.tr % 4 === 1 ? g.edge : g.ink;
          if (!canvas.glyph(core, ch.text, colour, alpha)) continue;
        }
        // Distances are measured along the line of writing, so turned text reads like any other.
        const w = Math.hypot(at[0], at[1]) || 1, vx = at[0] / w, vy = at[1] / w;
        const dir = Math.round((Math.atan2(vy, vx) * 180) / Math.PI), from = at[4] * vx + at[5] * vy, up0 = at[5] * vx - at[4] * vy, to = after[4] * vx + after[5] * vy;
        const jump = !started || dir !== cur?.dir || Math.abs(up0 - cur.up) > 0.45 * Math.max(h, size), gap = !jump && from - cur!.to > 1.2 * Math.max(h, size);
        if (ch.text.trim() || !cur) {
          if (jump || gap || (cur && from < cur.to - Math.max(h, size))) { close(); cur = { from, to, up: up0, h, dir, text: '', gap }; }
          else if (cur && from - cur.to > 0.15 * h) cur.text += ' ';
        }
        if (cur && (ch.text.trim() || from - cur.to < h * 0.5)) { cur.to = ch.text.trim() ? Math.max(cur.to, to) : cur.to; cur.text += ch.text; }
        if (started) {
          const lineH = Math.max(h, size), turned = vx * ux + vy * uy < 0.9;
          const along = (at[4] - endX) * ux + (at[5] - endY) * uy, up = (at[5] - endY) * ux - (at[4] - endX) * uy, dy = Math.abs(up);
          if (turned || dy > lineH * 1.8) out += '\n\n';
          else {
            const raised = dy > lineH * 0.1 && dy < lineH * 0.8 && along > -lineH * 0.3 && along < lineH && isDigit(out.at(-1)) && isDigit(ch.text[0]);
            // A raised 5 after 10 is a power or a note, never the number 105.
            if (raised) out += up > 0 && (g.ts > 0 || h < size * 0.9) ? '^' : ' ';
            else if (dy > lineH * 0.45) out += '\n';
            else if ((along > lineH * 0.15 || along < -lineH) && !/\s$/.test(out) && !/^\s/.test(ch.text)) out += ' ';
          }
        }
        out += ch.text;
        endX = after[4]; endY = after[5]; size = h; ux = vx; uy = vy; started = true;
      }
    };
    for (let o = lx.next(); o !== undefined || lx.pos < data.length; o = lx.next()) {
      if (o === undefined) throw new IntakeError('pdf: broken page content');
      pdf.spend(1);
      if (!(o instanceof Op)) { a.push(o); continue; }
      switch (o.op) {
        case 'q': saved.push({ ...g }); break;
        case 'Q': g = saved.pop() ?? g; break;
        case 'cm': g.ctm = mul(m6(), g.ctm); break;
        case 'BT': tm = line = [1, 0, 0, 1, 0, 0]; break;
        case 'Tf': setFont(pdf.dict(res.get('Font')).get(nameOf(a[0]) ?? ''), n(1)); break;
        case 'gs': {
          const s = pdf.dict(pdf.dict(res.get('ExtGState')).get(nameOf(a[0]) ?? '')), f = pdf.get(s.get('Font')), ca = pdf.get(s.get('ca')), CA = pdf.get(s.get('CA'));
          if (typeof ca === 'number') g.fill = ca;
          if (typeof CA === 'number') g.stroke = CA;
          const bm = pdf.get(s.get('BM')), mask = pdf.get(s.get('SMask')), lw = pdf.get(s.get('LW')), mode = nameOf(Array.isArray(bm) ? pdf.get(bm[0]) : bm);
          if (typeof lw === 'number') g.lw = lw;
          if (bm !== undefined || mask !== undefined) g.mixed = (mode !== undefined && mode !== 'Normal' && mode !== 'Compatible') || (mask !== undefined && mask !== null && nameOf(mask) !== 'None');
          if (Array.isArray(f)) setFont(f[0], Number(pdf.get(f[1])));
          break;
        }
        case 're': { const x = n(0), y = n(1), w = n(2), h = n(3); path.push({ pts: [at(x, y), at(x + w, y), at(x + w, y + h), at(x, y + h)], curved: false, closed: true }); break; }
        case 'm': path.push({ pts: [at(n(0), n(1))], curved: false, closed: false }); break;
        case 'l': case 'c': case 'v': case 'y': { const s = path.at(-1); if (!s) throw new IntakeError('pdf: broken path'); for (let i = 0; i + 1 < a.length; i += 2) s.pts.push(at(n(i), n(i + 1))); if (o.op !== 'l') s.curved = true; break; }
        case 'h': { const s = path.at(-1); if (s) s.closed = true; break; }
        case 'W': case 'W*': clips = true; break;
        case 'n': case 'S': case 's': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': {
          if (seen() && /^[fFBb]/.test(o.op)) fillPath();
          if (seen() && /^[SsBb]/.test(o.op)) strokePath(/^[sb]/.test(o.op));
          if (clips) {
            const boxes = path.map(rect), all = path.length ? around(path.flatMap((s) => s.pts)) : ([0, 0, 0, 0] as Box);
            // Text outside the box around the clip is surely hidden. Inside it, only a plain rectangle tells.
            if (path.length > 1 || (path.length && !boxes[0])) g.odd = [...g.odd, { boxes: boxes.map((b, i) => b ?? around(path[i]!.pts)), exact: boxes.every(Boolean) && (o.op === 'n') && boxes.every((b, i) => boxes.every((c, k) => k === i || apart(b!, c!))) }];
            g.clip = meet(g.clip, all);
          }
          clips = false; path = []; break;
        }
        case 'w': g.lw = n(0); break;
        case 'g': case 'G': case 'rg': case 'RG': case 'k': case 'K': {
          const space = new Name({ g: 'DeviceGray', rg: 'DeviceRGB', k: 'DeviceCMYK' }[o.op.toLowerCase()]!), c = colourOf(pdf, space, a.map(Number));
          if (o.op === o.op.toLowerCase()) { g.ink = c; g.spaces = [space, g.spaces[1]]; } else { g.edge = c; g.spaces = [g.spaces[0], space]; }
          break;
        }
        case 'cs': case 'CS': {
          const name = nameOf(a[0]) ?? '', space = pdf.dict(res.get('ColorSpace')).get(name) ?? new Name(name), s = pdf.get(space), kind = nameOf(Array.isArray(s) ? pdf.get(s[0]) : s) ?? '';
          const begin = kind === 'ICCBased' && Array.isArray(s) ? { 1: [0], 3: [0, 0, 0], 4: [0, 0, 0, 1] }[Number(pdf.get(pdf.dict(s[1]).get('N')))] : START[kind], c = begin ? colourOf(pdf, space, begin) : null;
          if (o.op === 'cs') { g.ink = c; g.spaces = [space, g.spaces[1]]; } else { g.edge = c; g.spaces = [g.spaces[0], space]; }
          break;
        }
        case 'sc': case 'scn': g.ink = colourOf(pdf, g.spaces[0], a.map((x) => (typeof x === 'number' ? x : NaN))); break;
        case 'SC': case 'SCN': g.edge = colourOf(pdf, g.spaces[1], a.map((x) => (typeof x === 'number' ? x : NaN))); break;
        case 'sh': if (seen()) cover(g.clip, null, g.fill, false); break;
        case 'BMC': marked.push(false); layered.push(false); break;
        case 'BDC': marked.push(nameOf(a[0]) === 'OC' && pdf.hides(pdf.dict(res.get('Properties')).get(nameOf(a[1]) ?? ''))); layered.push(nameOf(a[0]) === 'OC'); break;
        case 'EMC': marked.pop(); layered.pop(); break;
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
        case 'BI': { const end = /[\s\0]EI(?=[\s\0]|$)/g; end.lastIndex = lx.pos; const m = end.exec(latin ??= data.toString('latin1')); if (!m) throw new IntakeError('pdf: broken inline image'); lx.pos = end.lastIndex; if (seen()) { canvas.images++; cover(bounds(g.ctm, 0, 0, 1, 1), null, g.fill, false); } break; }
        case 'Do': {
          const x = pdf.get(pdf.dict(res.get('XObject')).get(nameOf(a[0]) ?? ''));
          if (isStream(x) && nameOf(pdf.get(x.dict.get('Subtype'))) !== 'Form' && seen() && !pdf.hides(x.dict.get('OC'))) { canvas.images++; cover(bounds(g.ctm, 0, 0, 1, 1), null, g.fill, false); }
          if (isStream(x) && nameOf(pdf.get(x.dict.get('Subtype'))) === 'Form') {
            pdf.spend(FORM_COST);
            if (marked.includes(true) || pdf.hides(x.dict.get('OC'))) { warnings.add('hidden_layer_dropped'); break; }
            const mt = pdf.get(x.dict.get('Matrix')), mm = Array.isArray(mt) && mt.length === 6 ? (mt.map((v) => Number(pdf.get(v))) as M) : ([1, 0, 0, 1, 0, 0] as M);
            const ctm = mul(mm, g.ctm), bb = pdf.box(x.dict.get('BBox'));
            run(pdf.data(x), x.dict.has('Resources') ? pdf.dict(x.dict.get('Resources')) : res, { ...g, ctm, clip: bb ? meet(g.clip, bounds(ctm, ...bb)) : g.clip }, depth + 1, [...layered, x.dict.has('OC')]);
          }
          break;
        }
        default: break;
      }
      a = [];
    }
  };
  const c = pdf.get(page.dict.get('Contents'));
  const parts = (page.dict.has('Contents') && c !== null ? (Array.isArray(c) ? c : [c]) : []).map((x) => { const s = pdf.get(x); if (!isStream(s)) throw new IntakeError('pdf: missing page content'); return pdf.data(s); });
  run(Buffer.concat(parts.flatMap((p) => [p, Buffer.from('\n')])), page.resources, { ctm: [1, 0, 0, 1, 0, 0], font: null, fs: 0, tc: 0, tw: 0, th: 1, tl: 0, ts: 0, tr: 0, fill: 1, stroke: 1, clip: ALL, odd: [], ink: BLACK, edge: BLACK, spaces: [undefined, undefined], lw: 1, mixed: false }, 0, []);
  close();
  // Notes and stamps lie over the page. Only the kinds that draw nothing of their own are harmless.
  const notes = pdf.get(page.dict.get('Annots'));
  if (Array.isArray(notes)) for (const x of notes) {
    const d = pdf.dict(x), flags = Number(pdf.get(d.get('F')) ?? 0), box = pdf.box(d.get('Rect')), quiet = ['Link', 'Popup', 'Highlight', 'Underline', 'Squiggly', 'Text'].includes(nameOf(pdf.get(d.get('Subtype'))) ?? '');
    pdf.spend(1);
    if ((flags & 2) || (flags & 32) || pdf.hides(d.get('OC')) || (quiet && !d.has('AP')) || !box) continue;
    if (canvas.over(box)) canvas.hold('annotation_over_text');
  }
  canvas.finish();
  if (canvas.images && !canvas.letters) canvas.hold('image_only');
  return { text: out, held: canvas.reasons };
}

/** Joined letters and odd spaces are spelled out. Nothing else is folded: that would turn 2\u00BD into 21/2 and 5\u00B2 into 52. */
const tidy = (t: string) => t.normalize('NFC').replace(/[\uFB00-\uFB06\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, (c) => c.normalize('NFKC'));
/** Bullets from the usual symbol fonts have fixed private codes. Any other private code means nothing outside its font. */
const BULLET = /[\uF0A7\uF0B7\uF0D8\uF0FC]/g, PRIVATE = /[\uE000-\uF8FF]/g;

/** Raised whenever the same file could give other text or other held pages. Text from an older reader is not served. */
export const PDF_PARSER = 'pdf/2';

/** With `review`, a held page carries its text, for a person who compares it with the page. It never goes into an index. */
export function parsePdf(bytes: Uint8Array, o: { review?: boolean } = {}): Parsed {
  const pdf = new Pdf(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const blocks: Block[] = [], warnings = new Set<string>(), heading: string[] = [], held: HeldPage[] = [];
  let unread = 0, total = 0;
  pdf.pages().forEach((p, i) => {
    const seen = pageText(pdf, p, warnings), raw = tidy(seen.text).replace(BULLET, '\u2022'), text = raw.replace(PRIVATE, '\uFFFD');
    total += raw.length; unread += raw.match(PRIVATE)?.length ?? 0;
    const parts = text.split(/\n{2,}/).map((t) => t.trim()).filter(Boolean);
    if (seen.held.size) {
      const reasons = [...seen.held].sort(), kinds = new Set(reasons.map((r) => HOLD[r]));
      held.push({ page: i + 1, disposition: kinds.has('image_only') ? 'image_only' : kinds.has('uncertain_visibility') ? 'uncertain_visibility' : 'unsupported_structure', reasons, ...(o.review ? { text } : {}) });
      return;
    }
    if (!parts.length) warnings.add(`page_without_text:${i + 1}`);
    for (const t of parts) blocks.push({ text: t, heading, locator: { kind: 'page', page: i + 1 } });
  });
  if (!blocks.length && !held.length) throw new IntakeError('pdf: no text layer');
  if (unread > total * 0.02) throw new IntakeError('pdf: a font has no readable character map');
  if (unread) warnings.add('unreadable_characters_marked');
  return { blocks, warnings: [...warnings].sort(), parser: PDF_PARSER, held };
}
