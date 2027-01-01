import { IntakeError } from '../canonical.ts';
import { kid, kids, parseXml, walk, type XmlNode } from '../xml.ts';
import { readZip } from '../zip.ts';
import { projectDocumentRow, type TableHeader } from './document-table.ts';
import { GAP, HeadingTrail, type Block, type Parsed, type TableRow } from './types.ts';

const TRACKED = new Set(['w:ins', 'w:del', 'w:moveFrom', 'w:moveTo', 'w:rPrChange', 'w:pPrChange']);
const on = (n: XmlNode | undefined) => !!n && !['0', 'false', 'none'].includes(n.attrs['w:val'] ?? '');

/** Elements that only wrap others: content controls and custom tags. What is in them is part of the document. */
const within = (n: XmlNode): XmlNode[] => (n.name === 'w:sdt' ? within(kid(n, 'w:sdtContent') ?? { name: '', attrs: {}, children: [] }) : kids(n).flatMap((c) => (c.name === 'w:sdt' || c.name === 'w:customXml' ? within(c) : [c])));

type Mark = 'hidden' | 'struck';
const MARKS: Record<Mark, string[]> = { hidden: ['w:vanish', 'w:webHidden'], struck: ['w:strike', 'w:dstrike'] };
/** Whether a run property hides or strikes out text, does the opposite, or says nothing. */
const says = (pr: XmlNode | undefined, m: Mark): boolean | null => {
  const marks = pr ? MARKS[m].map((x) => kid(pr, x)).filter((x) => x !== undefined) : [];
  return marks.length ? marks.some(on) : null;
};

export function parseDocx(bytes: Uint8Array, captureColumns = false): Parsed {
  const z = readZip(bytes, (n) => /^word\/(document|styles|footnotes|endnotes|header\d*|footer\d*)\.xml$/.test(n));
  const doc = z.get('word/document.xml');
  if (!doc) throw new IntakeError('docx: no document part');
  const root = parseXml(doc.toString('utf8').replace(/^\uFEFF/, ''));
  const body = kid(root, 'w:body');
  if (!body) throw new IntakeError('docx: no body');
  // Which wording is approved is undecided while changes are pending, so the file is refused.
  for (const n of walk(body)) if (TRACKED.has(n.name)) throw new IntakeError('docx: unresolved tracked changes');

  const level = new Map<string, number>(), look = new Map<string, Record<Mark, boolean | null> & { basedOn: string }>();
  let plain = '';
  const styles = z.get('word/styles.xml');
  if (styles) for (const s of kids(parseXml(styles.toString('utf8').replace(/^\uFEFF/, '')), 'w:style')) {
    const id = s.attrs['w:styleId'], name = kid(s, 'w:name')?.attrs['w:val'] ?? '';
    if (id) look.set(id, { hidden: says(kid(s, 'w:rPr'), 'hidden'), struck: says(kid(s, 'w:rPr'), 'struck'), basedOn: kid(s, 'w:basedOn')?.attrs['w:val'] ?? '' });
    if (id && s.attrs['w:type'] === 'paragraph' && on({ attrs: { 'w:val': s.attrs['w:default'] ?? '0' } } as unknown as XmlNode)) plain = id;
    const ppr = kid(s, 'w:pPr'), outline = ppr && kid(ppr, 'w:outlineLvl')?.attrs['w:val'];
    const n = /^heading (\d)$/i.exec(name)?.[1] ?? (outline !== undefined && Number(outline) < 9 ? Number(outline) + 1 : /^title$/i.test(name) ? 1 : undefined);
    if (id && n !== undefined) level.set(id, Number(n));
  }

  /** Marked by a style, or by one it is based on. A style that switches the mark off wins over its base. */
  const byStyle = (id: string | undefined, m: Mark): boolean | null => {
    for (let at = id, n = 0; at && n < 50; n++) { const s = look.get(at); if (!s) return null; if (s[m] !== null) return s[m]; at = s.basedOn; }
    return null;
  };
  const warnings = new Set<string>();
  for (const p of ['footnotes', 'endnotes']) {
    const f = z.get(`word/${p}.xml`);
    if (f && /<w:t[ >]/.test(f.toString('utf8'))) warnings.add(`${p}_not_indexed`);
  }
  if ([...z].some(([name, f]) => /^word\/(header|footer)/.test(name) && /<w:t[ >]/.test(f.toString('utf8')))) warnings.add('header_or_footer_not_indexed');
  const text = (n: XmlNode, style = plain): string => {
    if (n.name === 'w:p') style = kid(kid(n, 'w:pPr') ?? n, 'w:pStyle')?.attrs['w:val'] ?? plain;
    if (n.name === 'w:r') {
      const pr = kid(n, 'w:rPr'), is = (m: Mark) => says(pr, m) ?? byStyle(pr && kid(pr, 'w:rStyle')?.attrs['w:val'], m) ?? byStyle(style, m);
      if (is('hidden')) { warnings.add('hidden_text_dropped'); return ''; }
      // The author took it back. A quote would show it without the line through it.
      if (is('struck')) { warnings.add('struck_out_text_dropped'); return ''; }
    }
    if (n.name === 'w:t') return n.children.filter((c) => typeof c === 'string').join('');
    if (n.name === 'w:tab') return '\t';
    if (n.name === 'w:br' || n.name === 'w:cr') return '\n';
    if (n.name === 'w:noBreakHyphen') return '-';
    // A letter of a symbol font, or a formula. It can be a sign like `≤`, so its place stays visible.
    if (n.name === 'w:sym') { warnings.add('symbol_not_indexed'); return GAP; }
    if (n.name === 'm:oMath') { warnings.add('equation_not_indexed'); return GAP; }
    if (n.name === 'a:blip' || n.name === 'v:imagedata') { warnings.add('image_not_indexed'); return captureColumns ? GAP : ''; }
    if (n.name === 'mc:Fallback' || n.name === 'w:pPr' || n.name === 'w:rPr') return '';
    if (n.name === 'w:txbxContent') { warnings.add('text_box_not_indexed'); return ''; }
    return kids(n).map((c) => text(c, style)).join('');
  };

  const blocks: Block[] = [], trail = new HeadingTrail();
  let para = 0, table = 0;
  const add = (t: string, at?: TableRow, columns?: string): Block | undefined => {
    para++;
    if (!t.trim()) return;
    const block: Block = { text: t.trim(), heading: trail.path, locator: { kind: 'section', heading: trail.path.at(-1) ?? '', start: para, end: para, ...(at ? { rows: { from: at, to: at } } : {}) }, ...(columns ? { columns } : {}) };
    blocks.push(block);
    return block;
  };
  const visit = (container: XmlNode) => {
    for (const n of within(container)) {
      if (n.name === 'w:p') {
        const ppr = kid(n, 'w:pPr'), own = ppr && kid(ppr, 'w:outlineLvl')?.attrs['w:val'];
        const l = own !== undefined && Number(own) < 9 ? Number(own) + 1 : level.get((ppr && kid(ppr, 'w:pStyle')?.attrs['w:val']) ?? '');
        const t = text(n);
        if (l && t.trim()) { trail.enter(l, t.trim()); para = 0; } else add(t);
      } else if (n.name === 'w:tbl') {
        table++;
        let row = 0, columns = '';
        let header: TableHeader | undefined;
        const irregular = new Set(['w:gridSpan', 'w:gridBefore', 'w:gridAfter', 'w:vMerge', 'w:hMerge', 'w:cellMerge']);
        const rectangular = !captureColumns || ![...walk(n)].some((x) => (x !== n && x.name === 'w:tbl') || irregular.has(x.name));
        for (const r of within(n).filter((x) => x.name === 'w:tr')) {
          const values = within(r).filter((x) => x.name === 'w:tc').map((c) => [...walk(c)].filter((x) => x.name === 'w:p').map((x) => text(x)).join(' ').trim());
          const t = values.join(' | '), pr = kid(r, 'w:trPr'), at = { table, row: ++row };
          const block = add(t, at, columns);
          // Only a row that the author marked as header names the columns. A first row can just as well hold values.
          const isHeader = row === 1 && on(pr && kid(pr, 'w:tblHeader'));
          if (isHeader) columns = t;
          if (captureColumns && block) {
            if (isHeader) { header = { values, locator: block.locator }; block.tableColumns = { kind: 'header' }; }
            else { const projected = projectDocumentRow(header, values, at, block.locator, rectangular); if (projected) block.tableColumns = projected; }
          }
        }
      } else if (n.name === 'w:altChunk') warnings.add('embedded_document_not_indexed');
    }
  };
  visit(body);
  return { blocks, warnings: [...warnings].sort() };
}
