import { IntakeError } from './canonical.ts';
import type { Tab } from './register.ts';
import { kid, kids, parseXml, textOf, walk, type XmlNode } from './xml.ts';
import { readZip } from './zip.ts';

const MAX_ROWS = 200_000, MAX_COLS = 16_384, MAX_CELLS = 5_000_000;
const runs = (n: XmlNode): string => kids(n).map((c) => (c.name === 't' ? textOf(c) : c.name === 'r' ? runs(c) : '')).join('');

/** Cell text as stored. Formulas give their cached value, and a formula without one is refused rather than guessed. */
export const readXlsx = (bytes: Uint8Array): Tab[] => readBook(bytes, 'keep').tabs;
const isHidden = (n: XmlNode) => n.attrs.hidden === '1' || n.attrs.hidden === 'true';

/**
 * A register keeps hidden rows, because a filter left on must not change its counts. Content meant for an index
 * drops them. A dropped row or column stays as a gap, so cell addresses hold.
 */
export function readBook(bytes: Uint8Array, hidden: 'keep' | 'drop'): { tabs: Tab[]; dropped: boolean } {
  let dropped = false, total = 0;
  const drop = () => { dropped = true; return true; };
  const z = readZip(bytes, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(n));
  const part = (n: string) => { const f = z.get(n); if (!f) throw new IntakeError('xlsx: missing part'); return parseXml(f.toString('utf8').replace(/^\uFEFF/, '')); };
  const strings = z.has('xl/sharedStrings.xml') ? kids(part('xl/sharedStrings.xml'), 'si').map(runs) : [];
  const rels = new Map(kids(part('xl/_rels/workbook.xml.rels'), 'Relationship').map((r) => [r.attrs.Id, r.attrs.Target ?? '']));
  const sheets = kid(part('xl/workbook.xml'), 'sheets');
  const shown = (sheets ? kids(sheets, 'sheet') : []).filter((s) => !(hidden === 'drop' && (s.attrs.state ?? 'visible') !== 'visible' && drop()));
  const tabs = shown.map((s) => {
    const target = (rels.get(s.attrs['r:id'] ?? '') ?? '').replace(/^\/?(?:xl\/)?/, 'xl/');
    const rows: string[][] = [], sheet = part(target);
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
        const letters = /^([A-Z]+)\d+$/.exec(c.attrs.r ?? '')?.[1];
        const col = letters ? [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (col < cells.length || col >= MAX_COLS) throw new IntakeError('xlsx: bad cell reference');
        // A row can name its last column alone, so a small file could ask for billions of empty cells.
        if ((total += col - cells.length + 1) > MAX_CELLS) throw new IntakeError('xlsx: too many cells');
        while (cells.length < col) cells.push('');
        if (cols.some(([a, b]) => col >= a && col <= b)) { if (kids(c).length) drop(); cells.push(''); continue; }
        const v = kid(c, 'v');
        if (c.attrs.t === 'e') throw new IntakeError('xlsx: cell holds an error value');
        if (c.attrs.t === 's') { const x = strings[Number(v && textOf(v))]; if (x === undefined) throw new IntakeError('xlsx: bad shared string'); cells.push(x); }
        else if (c.attrs.t === 'inlineStr') cells.push(kid(c, 'is') ? runs(kid(c, 'is')!) : '');
        else if (!v && kid(c, 'f')) throw new IntakeError('xlsx: formula without a cached value');
        else cells.push(v ? textOf(v) : '');
      }
      rows.push(cells);
      next = at + 1;
    }
    return { name: s.attrs.name ?? '', rows };
  });
  return { tabs, dropped };
}
