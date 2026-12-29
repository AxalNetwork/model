import { IntakeError } from '../canonical.ts';
import type { Tab } from '../register.ts';
import { GAP, HeadingTrail, type Block, type Parsed, type TableRow } from './types.ts';

/** Elements without a text of their own. */
const SILENT = ['footnoteReference', 'inlineObjectElement', 'autoText', 'columnBreak', 'pageBreak', 'horizontalRule'];
const unknown = (): never => { throw new IntakeError('google doc: unknown shape'); };
/** A list, or nothing. Anything else means that this reader does not understand the answer, so it does not guess what is missing. */
const list = (v: any): any[] => (v === undefined ? [] : Array.isArray(v) && v.every((x) => x && typeof x === 'object') ? v : unknown());
const words = (v: any): string => (v === undefined || typeof v === 'string' ? v ?? '' : unknown());

/** A `documents.get` response, read with suggestions hidden. */
export function parseGoogleDoc(doc: any): Parsed {
  const blocks: Block[] = [], warnings = new Set<string>();
  const missing = (what: string): string => { warnings.add(`${what}_not_indexed`); return GAP; };
  const settled = (x: any) => { if (x?.suggestedInsertionIds?.length || x?.suggestedDeletionIds?.length) throw new IntakeError('google doc: unresolved suggestions'); };
  const element = (e: any): string => {
    Object.values(e).forEach(settled);
    if (Object.values(e).some((x: any) => x?.textStyle?.strikethrough === true)) { warnings.add('struck_out_text_dropped'); return ''; }
    if (e.textRun) return words(e.textRun.content).replaceAll('\uE907', GAP);
    // Chips show a text that is no run. What a reader sees counts, so an address behind a name is not used.
    if (e.person) return words(e.person.personProperties?.name) || missing('person');
    if (e.richLink) return words(e.richLink.richLinkProperties?.title) || missing('link');
    if (e.dateElement) return words(e.dateElement.dateElementProperties?.displayText) || missing('date');
    if (e.dropdown) return words(e.dropdown.dropdownProperties?.displayValue) || missing('dropdown');
    if (e.equation) return missing('equation');
    if (e.footnoteReference) warnings.add('footnotes_not_indexed');
    if (e.inlineObjectElement) warnings.add('image_not_indexed');
    // A kind of element that Google added later.
    if (!SILENT.some((k) => k in e)) return missing('unknown_element');
    return '';
  };
  const paragraph = (p: any): string => list(p.elements).map(element).join('');
  /** All the text of a cell, with the tables inside it. */
  const cell = (c: any): string => { settled(c); return list(c.content).map((x) => (x.paragraph ? paragraph(x.paragraph) : x.table ? list(x.table.tableRows).map((r) => list(r.tableCells).map(cell).join(' ')).join(' ') : '')).join(' ').trim(); };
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
        for (const r of list(c.table.tableRows)) {
          settled(r);
          const t = list(r.tableCells).map(cell).join(' | ');
          add(t, { table, row: ++row }, columns);
          if (row === 1 && r.tableRowStyle?.tableHeader === true) columns = t;
        }
      } else if (!c.sectionBreak && !c.tableOfContents) unknown();
    }
  };
  const frame = (d: any) => { if ([d.headers, d.footers].some((x) => x && Object.values(x).some((h: any) => list(h?.content).some((c) => c.paragraph && list(c.paragraph.elements).some((e) => words(e.textRun?.content).trim()))))) warnings.add('header_or_footer_not_indexed'); };
  const tabs = (all: any[]) => { for (const t of all) { if (t.documentTab) { body(list(t.documentTab.body?.content), all.length > 1 ? words(t.tabProperties?.title) : ''); frame(t.documentTab); } tabs(list(t.childTabs)); } };
  if (doc?.tabs) tabs(list(doc.tabs));
  else if (doc?.body?.content) { body(list(doc.body.content), ''); frame(doc); }
  else unknown();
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
