/** The SQL statements of a Worker, with the database each one goes to. */
import { SOURCE_REF_SCHEMA, type Manifest, type ManifestEntry, type SourceRef } from '../../mirror/index.ts';
import { Positions, type Span } from '../facts.ts';
import { extractTypeScript, type FieldRead } from '../extract/typescript.ts';
import type { SourceReader } from '../scans.ts';
import type { DatabaseRule, Origin } from './history.ts';

export interface Consumer {
  /** Graph id of the function around the statement, or the file. */
  symbol: string;
  path: string;
  text: string;
  receiver: string | null;
  /** `named`: the binding is written beside the statement. `only`: the Worker has one database. `unknown`: it has several, and which one is not written. */
  binding: 'named' | 'only' | 'unknown';
  place(start: number, end: number): SourceRef;
  whole: SourceRef;
}
export interface Field extends FieldRead { symbol: string; ref: SourceRef }

const CODE = new Set(['typescript', 'tsx', 'javascript', 'jsx']);

/** Reads files of one manifest once and answers by path. */
export class Sources {
  readonly manifest: Manifest;
  private readonly reader: SourceReader;
  private readonly entries: Map<string, ManifestEntry>;
  private readonly texts = new Map<string, string>();
  constructor(manifest: Manifest, reader: SourceReader) { this.manifest = manifest; this.reader = reader; this.entries = new Map(manifest.entries.map((entry) => [entry.path, entry])); }
  entry(path: string): ManifestEntry | null { return this.entries.get(path) ?? null; }
  async load(paths: readonly string[]): Promise<void> {
    const ids = new Set(paths.flatMap((path) => { const entry = this.entry(path); return entry && entry.exclusion === null && !this.texts.has(entry.blob) ? [entry.blob] : []; }));
    if (ids.size) await this.reader.readBlobs([...ids].sort(), (id, content) => this.texts.set(id, content.toString('utf8')));
  }
  text(path: string): string | null { const entry = this.entry(path); return entry ? this.texts.get(entry.blob) ?? null : null; }
  ref(path: string, span: Span): SourceRef { return { schemaVersion: SOURCE_REF_SCHEMA, repository: this.manifest.repository, commit: this.manifest.commit, path, blob: this.entry(path)?.blob ?? '', startLine: span[0], endLine: span[1], startByte: span[2], endByte: span[3] }; }
  origin({ path, at }: Origin): SourceRef { const text = this.text(path); return this.ref(path, text === null ? [1, 1, 0, 0] : new Positions(text).span(at.start, at.end)); }
}

/** Which of the rules a statement in this file goes to. Null when it goes to another database, or to none. */
export function bindingOf(path: string, receiver: string | null, rule: DatabaseRule, rules: readonly DatabaseRule[]): Consumer['binding'] | null {
  const here = rules.flatMap((one) => one.bindings.filter((binding) => path.startsWith(binding.sources)).map((binding) => ({ rule: one, name: binding.name })));
  if (!here.some((one) => one.rule === rule)) return null;
  const named = receiver === null ? [] : here.filter((one) => receiver === one.name || receiver.endsWith(`.${one.name}`));
  if (named.length) return named.some((one) => one.rule === rule) ? 'named' : null;
  return new Set(here.map((one) => one.rule)).size === 1 ? 'only' : 'unknown';
}

/**
 * The text of a literal as the program has it: `\\'` is `'`. Every offset stays, so the other character becomes a space, on
 * the outer side of a quote.
 */
export function unescape(text: string): string {
  const quotes = new Map<string, number>();
  return text.replace(/\\(\r\n|[\s\S])/g, (whole, one: string) => {
    if (/[\r\n]/.test(one) || 'nrtvf0b'.includes(one)) return ' '.repeat(whole.length);
    if (!'\'"`'.includes(one)) return one === '\\' ? ' \\' : whole;
    const count = quotes.get(one) ?? 0;
    quotes.set(one, count + 1);
    return count % 2 === 0 ? ` ${one}` : `${one} `;
  });
}

interface Piece { symbol: string; text: string; receiver: string | null; place(start: number, end: number): Span }
/** Statements by path and blob. Most files are the same in both commits, and are read once. */
export type Pieces = Map<string, Piece[]>;

export function consumersOf(sources: Sources, path: string, rule: DatabaseRule, rules: readonly DatabaseRule[], known: Pieces): Consumer[] {
  const entry = sources.entry(path);
  const text = sources.text(path);
  if (!entry || text === null || !CODE.has(entry.language ?? '')) return [];
  const id = `${path} ${entry.blob}`;
  let pieces = known.get(id);
  if (!pieces) {
    const found: (Omit<Piece, 'symbol'> & { by: number })[] = [];
    const facts = extractTypeScript(text, entry.language!, { sql: (piece) => found.push(piece) });
    pieces = found.map(({ by, text: sql, receiver, place }) => ({ symbol: by < 0 ? path : `${path}#${facts.symbols[by]!.q}`, text: unescape(sql), receiver, place }));
    known.set(id, pieces);
  }
  return pieces.flatMap((piece) => {
    const binding = bindingOf(path, piece.receiver, rule, rules);
    if (!binding) return [];
    const place = (start: number, end: number): SourceRef => sources.ref(path, piece.place(start, end));
    return [{ symbol: piece.symbol, path, text: piece.text, receiver: piece.receiver, binding, place, whole: place(0, piece.text.length) }];
  });
}

export function fieldsOf(sources: Sources, path: string, names: ReadonlySet<string>): Field[] {
  const text = sources.text(path);
  const language = sources.entry(path)?.language ?? '';
  if (text === null || !CODE.has(language)) return [];
  const found: FieldRead[] = [];
  const facts = extractTypeScript(text, language, { fields: { names, found: (read) => found.push(read) } });
  return found.map((read) => ({ ...read, symbol: read.by < 0 ? path : `${path}#${facts.symbols[read.by]!.q}`, ref: sources.ref(path, read.span) }));
}
