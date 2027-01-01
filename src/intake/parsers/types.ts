/** A row of a table. Tables are counted through the whole document, and rows within a table, both from 1. */
export type TableRow = { table: number; row: number };
/** Where a span sits in its own source. A citation is a source, a revision and one of these. */
export type Locator =
  | { kind: 'lines'; start: number; end: number }
  | { kind: 'section'; heading: string; start: number; end: number; /** The first and last table row in the span, if it holds any. */ rows?: { from: TableRow; to: TableRow } }
  | { kind: 'page'; page: number }
  | { kind: 'range'; tab: string; range: string };

/** A parser can tie a displayed cell to its exact text offsets without asking a caller to split a flattened row. */
export type TableColumns = { kind: 'header' | 'unavailable' } | {
  kind: 'cells'; table: number; row: number;
  cells: { column: number; header: string; headerLocator: Locator; locator: Locator; start: number; end: number }[];
};
export const MAX_COLUMN_COUNT = 64, MAX_COLUMN_HEADER = 400;

/** Blocks under the same heading share one `heading` array, so two sections with equal names stay apart. */
export type Block = { text: string; heading: string[]; locator: Locator; /** For a row below the header of a table: that header, for a passage that begins here. */ columns?: string; tableColumns?: TableColumns };
export type Disposition = 'uncertain_visibility' | 'unsupported_structure' | 'image_only';
/** A page whose text is no evidence, because nobody can tell from the file what a reader sees there. */
export type HeldPage = { page: number; disposition: Disposition; reasons: string[]; /** Only for a review on this machine. */ text?: string };
export type Parsed = { blocks: Block[]; warnings: string[]; /** Which reader made this, for formats whose reader can hold pages back. */ parser?: string; held?: HeldPage[] };

export function describeLocator(l: Locator): string {
  if (l.kind === 'lines') return l.start === l.end ? `L${l.start}` : `L${l.start}-L${l.end}`;
  if (l.kind === 'page') return `page ${l.page}`;
  if (l.kind === 'range') return `${l.tab}!${l.range}`;
  return `${l.heading || 'start'} ¶${l.start}${l.end === l.start ? '' : `-${l.end}`}${l.rows ? ` (${rowsOf(l.rows)})` : ''}`;
}
const rowsOf = ({ from, to }: { from: TableRow; to: TableRow }): string =>
  from.table !== to.table ? `table ${from.table} row ${from.row} to table ${to.table} row ${to.row}` : `table ${from.table} row${from.row === to.row ? ` ${from.row}` : `s ${from.row}-${to.row}`}`;

/** The headings above a block, kept in step as headings are met. */
export class HeadingTrail {
  #trail: string[] = [];
  path: string[] = [];
  enter(level: number, text: string) { this.#trail = [...Array.from({ length: level - 1 }, (_, i) => this.#trail[i] ?? ''), text]; this.path = this.#trail.filter(Boolean); }
}

/** Stands where a reader sees something that has no text here, such as a formula. Without it, `≤ 5` could be passed on as `5`. */
export const GAP = '\uFFFD';
