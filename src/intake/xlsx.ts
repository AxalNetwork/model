import { IntakeError } from './canonical.ts';
import type { Tab } from './register.ts';
import { kid, kids, parseXml, textOf, walk, type XmlNode } from './xml.ts';
import { readZip } from './zip.ts';

const MAX_ROWS = 200_000, MAX_COLS = 16_384;
const runs = (n: XmlNode): string => kids(n).map((c) => (c.name === 't' ? textOf(c) : c.name === 'r' ? runs(c) : '')).join('');

/** Cell text as stored. Formulas give their cached value, and a formula without one is refused rather than guessed. */
export function readXlsx(bytes: Uint8Array): Tab[] {
  const z = readZip(bytes, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(n));
  const part = (n: string) => { const f = z.get(n); if (!f) throw new IntakeError('xlsx: missing part'); return parseXml(f.toString('utf8').replace(/^\uFEFF/, '')); };
  const strings = z.has('xl/sharedStrings.xml') ? kids(part('xl/sharedStrings.xml'), 'si').map(runs) : [];
  const rels = new Map(kids(part('xl/_rels/workbook.xml.rels'), 'Relationship').map((r) => [r.attrs.Id, r.attrs.Target ?? '']));
  const sheets = kid(part('xl/workbook.xml'), 'sheets');
  return (sheets ? kids(sheets, 'sheet') : []).map((s) => {
    const target = (rels.get(s.attrs['r:id'] ?? '') ?? '').replace(/^\/?(?:xl\/)?/, 'xl/');
    const rows: string[][] = [];
    let next = 0;
    for (const r of walk(part(target))) {
      if (r.name !== 'row') continue;
      const at = r.attrs.r ? Number(r.attrs.r) - 1 : next;
      if (!Number.isInteger(at) || at < next || at >= MAX_ROWS) throw new IntakeError('xlsx: bad row number');
      while (rows.length < at) rows.push([]);
      const cells: string[] = [];
      for (const c of kids(r, 'c')) {
        const letters = /^([A-Z]+)\d+$/.exec(c.attrs.r ?? '')?.[1];
        const col = letters ? [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (col < cells.length || col >= MAX_COLS) throw new IntakeError('xlsx: bad cell reference');
        while (cells.length < col) cells.push('');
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
}
