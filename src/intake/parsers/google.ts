import { IntakeError } from '../canonical.ts';
import type { Tab } from '../register.ts';
import { projectDocumentRow, type TableHeader } from './document-table.ts';
import { GAP, HeadingTrail, MAX_COLUMN_COUNT, MAX_COLUMN_HEADER, type Block, type Parsed, type TableColumns, type TableRow } from './types.ts';

/** Elements without a text of their own. */
const SILENT = ['footnoteReference', 'inlineObjectElement', 'autoText', 'columnBreak', 'pageBreak', 'horizontalRule'];
const unknown = (): never => { throw new IntakeError('google doc: unknown shape'); };
/** A list, or nothing. Anything else means that this reader does not understand the answer, so it does not guess what is missing. */
const list = (v: any): any[] => (v === undefined ? [] : Array.isArray(v) && v.every((x) => x && typeof x === 'object') ? v : unknown());
const words = (v: any): string => (v === undefined || typeof v === 'string' ? v ?? '' : unknown());

/** A `documents.get` response, read with suggestions hidden. */
export function parseGoogleDoc(doc: any, captureColumns = false): Parsed {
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
    if (e.inlineObjectElement) { if (captureColumns) return missing('image'); warnings.add('image_not_indexed'); }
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
    const add = (t: string, at?: TableRow, columns?: string): Block | undefined => {
      para++;
      if (!t.trim()) return;
      const block: Block = { text: t.trim(), heading: trail.path, locator: { kind: 'section', heading: trail.path.at(-1) ?? '', start: para, end: para, ...(at ? { rows: { from: at, to: at } } : {}) }, ...(columns ? { columns } : {}) };
      blocks.push(block);
      return block;
    };
    for (const c of content) {
      if (c.paragraph) {
        const t = paragraph(c.paragraph), style = c.paragraph.paragraphStyle?.namedStyleType ?? '';
        const l = style === 'TITLE' ? 1 : Number(/^HEADING_(\d)$/.exec(style)?.[1] ?? 0);
        if (l && t.trim()) { trail.enter(l + shift, t.trim()); para = 0; } else add(t);
      } else if (c.table) {
        table++;
        let row = 0, columns = '';
        let header: TableHeader | undefined;
        const rows = list(c.table.tableRows);
        const rectangular = !captureColumns || rows.every((r) => list(r.tableCells).every((column) => {
          const x = column.tableCellStyle;
          return (x?.columnSpan ?? 1) === 1 && (x?.rowSpan ?? 1) === 1 && list(column.content).every((piece) => !!piece.paragraph);
        }));
        for (const r of rows) {
          settled(r);
          const values = list(r.tableCells).map(cell), t = values.join(' | '), at = { table, row: ++row };
          const block = add(t, at, columns), isHeader = row === 1 && r.tableRowStyle?.tableHeader === true;
          if (isHeader) columns = t;
          if (captureColumns && block) {
            if (isHeader) { header = { values, locator: block.locator }; block.tableColumns = { kind: 'header' }; }
            else { const projected = projectDocumentRow(header, values, at, block.locator, rectangular); if (projected) block.tableColumns = projected; }
          }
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
export function parseSheet(tabs: Tab[], hiddenDropped = false, captureColumns = false): Parsed {
  const blocks: Block[] = [];
  const errors = /^(?:#REF!|#DIV\/0!|#N\/A|#VALUE!|#NAME\?|#NUM!|#NULL!|#ERROR!|#SPILL!|#CALC!)$/;
  for (const [table, t] of tabs.entries()) {
    const header = (t.rows[0] ?? []).map((value) => value.trim()), heading = [t.name];
    if (captureColumns && (header.length > MAX_COLUMN_COUNT || header.join(' | ').length > MAX_COLUMN_HEADER)) throw new IntakeError('document table header exceeds structure limit');
    const named = header.filter(Boolean).map((value) => value.toLowerCase());
    const ambiguous = t.ambiguousColumns || named.length !== new Set(named).size || header.some((value) => value.includes(GAP) || errors.test(value));
    for (let i = 1; i < t.rows.length; i++) {
      const cells = t.rows[i]!;
      const parts: string[] = [], columns: Extract<TableColumns, { kind: 'cells' }>['cells'] = [];
      const range = (c: number, row: number) => ({ kind: 'range' as const, tab: t.name, range: `${column(c)}${row}:${column(c)}${row}` });
      let offset = 0, unavailable = ambiguous || cells.length > header.length;
      for (const [c, raw] of cells.entries()) {
        const value = raw.trim();
        if (!value) continue;
        const name = header[c] || column(c);
        if (captureColumns && c < MAX_COLUMN_COUNT) {
          const start = offset + name.length + 2;
          columns.push({ column: c + 1, header: name, headerLocator: range(c, 1), locator: range(c, i + 1), start, end: start + value.length });
          if (!header[c] || errors.test(value)) unavailable = true;
        }
        const part = `${name}: ${value}`;
        parts.push(part); offset += part.length + 3;
      }
      if (!parts.length) continue;
      const tableColumns: TableColumns = unavailable ? { kind: 'unavailable' } : header.length === cells.length && cells.every((value, c) => value.trim() === header[c])
        ? { kind: 'header' } : { kind: 'cells', table: table + 1, row: i + 1, cells: columns };
      blocks.push({ text: parts.join(' | '), heading, locator: { kind: 'range', tab: t.name, range: `A${i + 1}:${column(cells.length - 1)}${i + 1}` }, ...(captureColumns ? { tableColumns } : {}) });
    }
  }
  return { blocks, warnings: hiddenDropped ? ['hidden_cells_dropped'] : [] };
}
