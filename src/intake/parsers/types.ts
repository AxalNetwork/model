/** Where a span sits in its own source. A citation is a source, a revision and one of these. */
export type Locator =
  | { kind: 'lines'; start: number; end: number }
  | { kind: 'section'; heading: string; start: number; end: number }
  | { kind: 'page'; page: number }
  | { kind: 'range'; tab: string; range: string };

/** Blocks under the same heading share one `heading` array, so two sections with equal names stay apart. */
export type Block = { text: string; heading: string[]; locator: Locator };
export type Parsed = { blocks: Block[]; warnings: string[] };

export function describeLocator(l: Locator): string {
  if (l.kind === 'lines') return l.start === l.end ? `L${l.start}` : `L${l.start}-L${l.end}`;
  if (l.kind === 'page') return `page ${l.page}`;
  if (l.kind === 'range') return `${l.tab}!${l.range}`;
  return `${l.heading || 'start'} ¶${l.start}${l.end === l.start ? '' : `-${l.end}`}`;
}

/** The headings above a block, kept in step as headings are met. */
export class HeadingTrail {
  #trail: string[] = [];
  path: string[] = [];
  enter(level: number, text: string) { this.#trail = [...Array.from({ length: level - 1 }, (_, i) => this.#trail[i] ?? ''), text]; this.path = this.#trail.filter(Boolean); }
}
