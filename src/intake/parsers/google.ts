import { IntakeError } from '../canonical.ts';
import type { Tab } from '../register.ts';
import { HeadingTrail, type Block, type Parsed, type TableRow } from './types.ts';

/** A `documents.get` response, read with suggestions hidden. */
export function parseGoogleDoc(doc: any): Parsed {
  const blocks: Block[] = [], warnings = new Set<string>();
  const paragraph = (p: any): string => (p.elements ?? []).map((e: any) => {
    if (e.textRun?.suggestedInsertionIds?.length || e.textRun?.suggestedDeletionIds?.length) throw new IntakeError('google doc: unresolved suggestions');
    if (e.footnoteReference) warnings.add('footnotes_not_indexed');
    if (e.inlineObjectElement) warnings.add('image_not_indexed');
    return e.textRun?.content ?? '';
  }).join('');
  let table = 0;
  const body = (content: any[], tab: string) => {
    const trail = new HeadingTrail();
    if (tab) trail.enter(1, tab);
    const shift = tab ? 1 : 0;
    let para = 0;
    const add = (t: string, at?: TableRow, columns?: string) => { para++; if (t.trim()) blocks.push({ text: t.trim(), heading: trail.path, locator: { kind: 'section', heading: trail.path.at(-1) ?? '', start: para, end: para, ...(at ? { rows: { from: at, to: at } } : {}) }, ...(columns ? { columns } : {}) }); };
    for (const c of content) {
      if (c.paragraph) {
        const t = paragraph(c.paragraph), style = c.paragraph.paragraphStyle?.namedStyleType ?? '';
        const l = style === 'TITLE' ? 1 : Number(/^HEADING_(\d)$/.exec(style)?.[1] ?? 0);
        if (l && t.trim()) { trail.enter(l + shift, t.trim()); para = 0; } else add(t);
      } else if (c.table) {
        table++;
        let row = 0, columns = '';
        for (const r of c.table.tableRows ?? []) {
          const t = (r.tableCells ?? []).map((cell: any) => (cell.content ?? []).map((x: any) => (x.paragraph ? paragraph(x.paragraph) : '')).join(' ').trim()).join(' | ');
          add(t, { table, row: ++row }, columns);
          if (row === 1 && r.tableRowStyle?.tableHeader === true) columns = t;
        }
      }
    }
  };
  const tabs = (list: any[]) => { for (const t of list) { if (t.documentTab) body(t.documentTab.body?.content ?? [], list.length > 1 ? t.tabProperties?.title ?? '' : ''); tabs(t.childTabs ?? []); } };
  if (doc?.tabs) tabs(doc.tabs);
  else if (doc?.body?.content) body(doc.body.content, '');
  else throw new IntakeError('google doc: unknown shape');
  return { blocks, warnings: [...warnings].sort() };
}

const column = (n: number): string => (n < 26 ? '' : column(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));

/** One block per row, each value next to its column name, addressed by its A1 range. The first row is the header. */
export function parseSheet(tabs: Tab[], hiddenDropped = false): Parsed {
  const blocks: Block[] = [];
  for (const t of tabs) {
    const header = t.rows[0] ?? [], heading = [t.name];
    for (let i = 1; i < t.rows.length; i++) {
      const cells = t.rows[i]!;
      const text = cells.flatMap((v, c) => (v.trim() ? [`${header[c]?.trim() || column(c)}: ${v.trim()}`] : [])).join(' | ');
      if (text) blocks.push({ text, heading, locator: { kind: 'range', tab: t.name, range: `A${i + 1}:${column(cells.length - 1)}${i + 1}` } });
    }
  }
  return { blocks, warnings: hiddenDropped ? ['hidden_cells_dropped'] : [] };
}
