/**
 * What one file says on its own. Facts are a pure function of the bytes and
 * the language: no path, commit or other file is consulted, so they can be
 * cached by blob id for ever. Everything cross-file happens in `link.ts`
 * and `compose.ts`.
 */
import type { SymbolKind } from './contract.ts';

/** Bump when any extractor changes what it emits. Part of every cache key and of the graph digest. */
export const EXTRACTOR_VERSION = 'extract/14';

/** startLine, endLine (1-based, inclusive), startByte, endByte (UTF-8, end exclusive). */
export type Span = [number, number, number, number];

export interface FactSymbol {
  name: string;
  /** Qualified inside the file, with `~n` for the nth declaration of the same name. */
  q: string;
  kind: SymbolKind;
  exported: boolean;
  span: Span;
  /** An object literal, class or namespace whose members are listed, so a missing member is a real finding. */
  closed?: true;
}

export interface FactImport {
  specifier: string | null;
  how: 'static' | 'type' | 'reexport' | 'dynamic' | 'require' | 'glob';
  span: Span;
  /** The specifier is a repository path built with `join` or `new URL`, not a module name. */
  asPath?: true;
  /** Set when the specifier is computed: the source text, shortened. */
  text?: string;
}

/** Something a name can stand for: a symbol of this file, or an export of an imported module. */
export type FactTarget =
  | { local: number; members?: string[] }
  | { imp: number; name: string; members?: string[] };

export interface FactExport {
  name: string;
  target?: FactTarget;
  /** `export * from`: index of the import. */
  star?: number;
  /** `export default make()`: the target is a factory whose result is exported. */
  called?: true;
}

export interface FactUse {
  kind: 'calls' | 'references' | 'extends';
  /** Index of the enclosing symbol, or -1 for module level. */
  by: number;
  target: FactTarget;
  label: string;
  span: Span;
  /** The receiver's class is known only from `new C()` or a type annotation. Kept only if `C` declares the member. */
  via?: 'type';
  /** The receiver is a parameter, and this is what its default value says. */
  byDefault?: true;
}

/** A router variable. `key` is the qualified name of its symbol. */
export interface FactRouter { key: string; framework: 'hono' | 'fastapi'; prefix: string; factory?: number; span: Span }
/** How code refers to a router. */
export type RouterRef = { key: string } | { param: number; index: number } | { target: FactTarget; called?: true };

export interface FactRoute { router: RouterRef; method: string; path: string | null; symbol: number; handlers: FactTarget[]; span: Span; over?: FactOver; at?: number }
/** A path that a loop over a constant of another file completes, one value in each turn. */
export interface FactOver { list: FactTarget; prefix: string; suffix: string }
export interface FactMount { parent: RouterRef | null; path: string | null; child: RouterRef; span: Span; before?: FactTarget[]; middleware?: true; text?: string; over?: FactOver; /** Where it takes effect, when a helper registers it on a router made there. */ at?: number }

/** A call that hands a URL-like string to `callee` (or to the platform's `fetch`). `\u0001` marks an interpolation. */
export interface FactUrlCall {
  callee: FactTarget | 'fetch'; url: string; method: string | null; by: number; span: Span; rest?: FactArgument[];
  /** The URLs that the conditions in it can give, when there is more than one. */
  alternatives?: string[];
  /** The same request as every caller of the helper around it makes it. Only for a helper that nothing outside this file can call. */
  sites?: FactRequestSite[];
}
export interface FactRequestSite { url: string; method: string | null; by: number; span: Span }
/** An argument after the URL, read both ways: as fetch options, and as a constant text. Which one it is depends on the callee. */
export interface FactArgument { method: string | null; text: string | null }
/** Where a request helper takes its method from: fixed, the caller's options, one of its own parameters, or unknown. */
export type WrapperMethod = string | null | { options: number } | { param: number; fallback: string | null };
/** A function that forwards its parameter into a request, e.g. `request(path) => fetch('/api' + path)`. */
export interface FactWrapper { symbol: number; via: FactTarget | 'fetch'; prefix: string; param: number; method: WrapperMethod; rest?: FactArgument[] }

export interface FactSql { op: 'reads' | 'writes' | 'creates' | 'alters' | 'drops'; object: 'table' | 'index' | 'trigger' | 'view'; name: string | null; by: number; span: Span; note?: string; keys?: FactKey[] }
/** A foreign or unique key of one table, as declared. */
export interface FactKey { kind: 'foreign-key' | 'unique'; columns: string[]; target?: string; targetColumns?: string[]; detail?: string; span: Span }
export interface FactBinding { name: string; kind: string; env: string; className?: string; script?: string; queue?: string; deadLetter?: string; span: Span; symbol: number }
/** A `<Route path>` of the browser app: what it renders, and the checks and roles written around that. */
export interface FactPage { symbol: number; components: { target: FactTarget; label: string; span: Span }[]; requires: string[] }

export interface FileFacts {
  symbols: FactSymbol[];
  imports: FactImport[];
  exports: FactExport[];
  uses: FactUse[];
  routers: FactRouter[];
  routes: FactRoute[];
  mounts: FactMount[];
  urlCalls: FactUrlCall[];
  wrappers: FactWrapper[];
  sql: FactSql[];
  /** `env.NAME` reads. */
  env: { name: string; by: number; span: Span }[];
  /** Tools declared in this file: symbol index and the constant that lists them. */
  tools: { symbol: number; container: number; requires?: string[] }[];
  /** Constant lists of texts, or the keys of a constant object, which another file may loop over to mount middleware or routes. */
  lists: { symbol: number; values: string[] }[];
  /** Names of a constant object, dotted for a group, whose value is a function or object that is known elsewhere. */
  tables: { symbol: number; entries: [string, FactTarget][] }[];
  /** CI jobs that wait for others: symbol index and the job keys. */
  needs: { by: number; jobs: string[]; span: Span }[];
  bindings: FactBinding[];
  pages: FactPage[];
  /** GitHub workflow: its name, the workflows it runs after, and the local workflows and actions that its jobs use. */
  workflow?: { name: string; after: { name: string; span: Span }[]; uses: { by: number; path: string; span: Span }[]; /** Variables under `env:`. `by` is the job, or -1 for the whole workflow. */ sets: { by: number; name: string; span: Span }[] };
  /** Wrangler: Worker name and entry module. */
  worker?: { name: string; main: string; span: Span };
  /** Exported values made by calling something: symbol index and the callee. A router built by a factory is one. */
  made: { symbol: number; target: FactTarget }[];
  /** Repository paths written as string literals or in prose. */
  paths: { text: string; by: number; span: Span }[];
  /** Commands of a CI job or npm script. */
  runs: { by: number; command: string; cwd: string; span: Span }[];
  /** Decision ids cited in comments or prose, first mention each. */
  cites: { id: string; span: Span }[];
  supersedes: { from: string; to: string; span: Span }[];
  /** tsconfig `paths`. */
  aliases?: Record<string, string>;
  /** Calls whose target is a value the parser cannot follow (parameters, results, collections). */
  dynamicCalls: number;
  problems: { code: 'syntax-error' | 'computed-import' | 'parser-unavailable' | 'too-deep'; span: Span; detail: string }[];
}

export const emptyFacts = (): FileFacts => ({
  symbols: [], imports: [], exports: [], uses: [], routers: [], routes: [], mounts: [], urlCalls: [], wrappers: [], sql: [], env: [],
  tools: [], lists: [], tables: [], needs: [], bindings: [], pages: [], made: [], paths: [], runs: [], cites: [], supersedes: [], dynamicCalls: 0, problems: [],
});

/** Converts UTF-16 offsets to lines and UTF-8 bytes. */
export class Positions {
  private readonly starts: number[] = [0];
  private readonly bytes: Uint32Array | null;
  constructor(text: string) {
    let ascii = true;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 10) this.starts.push(i + 1);
      else if (code > 127) ascii = false;
    }
    if (ascii) { this.bytes = null; return; }
    this.bytes = new Uint32Array(text.length + 1);
    for (let i = 0, at = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      // Each half of a surrogate pair counts two of the four bytes.
      at += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdfff ? 2 : 3;
      this.bytes[i + 1] = at;
    }
  }
  line(offset: number): number {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle]! <= offset) low = middle; else high = middle - 1;
    }
    return low + 1;
  }
  byte(offset: number): number { return this.bytes ? this.bytes[offset]! : offset; }
  span(start: number, end: number): Span { return [this.line(start), this.line(Math.max(start, end - 1)), this.byte(start), this.byte(end)]; }
}

/** Allocates symbols and numbers repeats, so an id is stable for one version of a file. */
export class SymbolTable {
  readonly list: FactSymbol[] = [];
  private readonly seen = new Map<string, number>();
  add(symbol: Omit<FactSymbol, 'q'> & { q: string }): number {
    const count = (this.seen.get(symbol.q) ?? 0) + 1;
    this.seen.set(symbol.q, count);
    this.list.push(count === 1 ? symbol : { ...symbol, q: `${symbol.q}~${count}` });
    return this.list.length - 1;
  }
}

const CITE = /\bD(\d{2,5})\b/g;
/** `D1` is left out: in this repository it nearly always means the Cloudflare D1 database. */
export function citations(text: string, base: number, positions: Positions, into: FileFacts['cites'], seen: Set<string>): void {
  for (const match of text.matchAll(CITE)) {
    const id = `D${Number(match[1])}`;
    if (match[0] !== id || seen.has(id)) continue;
    seen.add(id);
    into.push({ id, span: positions.span(base + match.index, base + match.index + match[0].length) });
  }
}
