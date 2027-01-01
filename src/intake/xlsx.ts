import { IntakeError } from './canonical.ts';
import { asShown, looksOf } from './cell-format.ts';
import { GAP } from './parsers/types.ts';
import type { Tab } from './register.ts';
import { kid, kids, parseXml, textOf, walk, type XmlNode } from './xml.ts';
import { readZip } from './zip.ts';

const MAX_ROWS = 200_000, MAX_COLS = 16_384, MAX_CELLS = 5_000_000;
const struck = (r: XmlNode): boolean => { const s = kid(kid(r, 'rPr') ?? r, 'strike'); return !!s && !['0', 'false'].includes(s.attrs.val ?? ''); };
const runs = (n: XmlNode, skip: (r: XmlNode) => boolean = () => false): string => kids(n).map((c) => (c.name === 't' ? textOf(c) : c.name === 'r' && !skip(c) ? runs(c) : '')).join('');

/** Cell text as stored. Formulas give their cached value, and a formula without one is refused rather than guessed. */
export const readXlsx = (bytes: Uint8Array): Tab[] => readBook(bytes, 'keep').tabs;
const isHidden = (n: XmlNode) => n.attrs.hidden === '1' || n.attrs.hidden === 'true';

/**
 * A register keeps hidden rows, because a filter left on must not change its counts. Content meant for an index
 * drops them. A dropped row or column stays as a gap, so cell addresses hold. Content also takes a number as the sheet shows it, as a date for
 * example. A register keeps the stored number, because its reviews are signed over the rows as they are.
 */
export function readBook(bytes: Uint8Array, hidden: 'keep' | 'drop', captureColumns = false): { tabs: Tab[]; dropped: boolean; /** What else a reader should know about the content. */ notes: string[] } {
  let dropped = false, total = 0;
  const content = hidden === 'drop', notes = new Set<string>();
  const old = (r: XmlNode) => content && struck(r) && !!notes.add('struck_out_text_dropped');
  const drop = () => { dropped = true; return true; };
  const z = readZip(bytes, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(n));
  const part = (n: string) => { const f = z.get(n); if (!f) throw new IntakeError('xlsx: missing part'); return parseXml(f.toString('utf8').replace(/^\uFEFF/, '')); };
  const strings = z.has('xl/sharedStrings.xml') ? kids(part('xl/sharedStrings.xml'), 'si').map((x) => { const seen = runs(x, (r) => content && struck(r)); return { seen, cut: content && seen !== runs(x) }; }) : [];
  const looks = content && z.has('xl/styles.xml') ? looksOf(part('xl/styles.xml')) : [];
  const rels = new Map(kids(part('xl/_rels/workbook.xml.rels'), 'Relationship').map((r) => [r.attrs.Id, r.attrs.Target ?? '']));
  const book = part('xl/workbook.xml'), sheets = kid(book, 'sheets'), from1904 = ['1', 'true'].includes(kid(book, 'workbookPr')?.attrs.date1904 ?? '');
  const shown = (sheets ? kids(sheets, 'sheet') : []).filter((s) => !(hidden === 'drop' && (s.attrs.state ?? 'visible') !== 'visible' && drop()));
  const tabs = shown.map((s) => {
    const target = (rels.get(s.attrs['r:id'] ?? '') ?? '').replace(/^\/?(?:xl\/)?/, 'xl/');
    const rows: string[][] = [], sheet = part(target);
    const ambiguousColumns = captureColumns && !!kid(sheet, 'mergeCells');
    if (ambiguousColumns) notes.add('merged_cells_not_verified');
    const cols = hidden === 'drop' ? [...walk(sheet)].filter((n) => n.name === 'col' && isHidden(n)).map((n) => [Number(n.attrs.min) - 1, Number(n.attrs.max) - 1] as const) : [];
    let next = 0;
    for (const r of walk(sheet)) {
      if (r.name !== 'row') continue;
      const at = r.attrs.r ? Number(r.attrs.r) - 1 : next;
      if (!Number.isInteger(at) || at < next || at >= MAX_ROWS) throw new IntakeError('xlsx: bad row number');
      while (rows.length < at) rows.push([]);
      if (hidden === 'drop' && isHidden(r)) { drop(); rows.push([]); next = at + 1; continue; }
      const cells: string[] = [];
      for (const c of kids(r, 'c')) {
        const address = /^([A-Z]+)([1-9]\d*)$/.exec(c.attrs.r ?? '');
        if (captureColumns && c.attrs.r !== undefined && (!address || Number(address[2]) !== at + 1)) throw new IntakeError('xlsx: bad cell reference');
        const letters = address?.[1];
        const col = letters ? [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (col < cells.length || col >= MAX_COLS) throw new IntakeError('xlsx: bad cell reference');
        // A row can name its last column alone, so a small file could ask for billions of empty cells.
        if ((total += col - cells.length + 1) > MAX_CELLS) throw new IntakeError('xlsx: too many cells');
        while (cells.length < col) cells.push('');
        if (cols.some(([a, b]) => col >= a && col <= b)) { if (kids(c).length) drop(); cells.push(''); continue; }
        const v = kid(c, 'v'), look = looks[Number(c.attrs.s ?? 0)];
        if (look?.struck && kids(c).length) { notes.add('struck_out_text_dropped'); cells.push(''); continue; }
        if (captureColumns && (c.attrs.t === 'e' || kid(c, 'f'))) { notes.add(c.attrs.t === 'e' ? 'cell_error_not_verified' : 'formula_value_not_verified'); cells.push(GAP); continue; }
        if (c.attrs.t === 'e') throw new IntakeError('xlsx: cell holds an error value');
        if (c.attrs.t === 's') { const x = strings[Number(v && textOf(v))]; if (x === undefined) throw new IntakeError('xlsx: bad shared string'); if (x.cut) notes.add('struck_out_text_dropped'); cells.push(x.seen); }
        else if (c.attrs.t === 'inlineStr') cells.push(kid(c, 'is') ? runs(kid(c, 'is')!, old) : '');
        else if (!v && kid(c, 'f')) throw new IntakeError('xlsx: formula without a cached value');
        else if (!content || !v) cells.push(v ? textOf(v) : '');
        else if (c.attrs.t === 'b') cells.push(textOf(v) === '1' ? 'TRUE' : 'FALSE');
        else if ((c.attrs.t ?? 'n') !== 'n') cells.push(textOf(v));
        else { const s = asShown(textOf(v), look, from1904); if (s.hidden) drop(); if (s.unclear) notes.add('number_format_unclear'); cells.push(captureColumns && s.unclear ? GAP : s.text); }
      }
      rows.push(cells);
      next = at + 1;
    }
    return { name: s.attrs.name ?? '', rows, ...(ambiguousColumns ? { ambiguousColumns } : {}) };
  });
  return { tabs, dropped, notes: [...notes].sort() };
}
