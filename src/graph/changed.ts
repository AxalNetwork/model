/** Which symbols of one file a change touches, from the two texts of the file. Nothing is run. */
import { extract, extractorFor } from './extract/index.ts';

export interface ChangedSymbols {
  /** Qualified names, innermost first in each branch: a method and not also its class. */
  names: string[];
  /** Text outside every symbol changed as well: imports, or statements at the top of the file. */
  outside: boolean;
}

const languageOf = (path: string): string | null => {
  const end = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return { ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx', sql: 'sql', toml: null }[end] ?? null;
};

interface Part { q: string; start: number; end: number; own: string }
/** Each symbol with its own text: what is inside it and inside no smaller symbol. */
function parts(path: string, text: string): Map<string, Part> | null {
  const kind = extractorFor(path, languageOf(path));
  if (!kind || kind === 'python' || kind === 'markdown' || kind === 'decisions') return null;
  const bytes = Buffer.from(text);
  const list = extract(kind, text).symbols.map((symbol) => ({ q: symbol.q, start: symbol.span[2], end: symbol.span[3] })).sort((a, b) => a.start - b.start || b.end - a.end || (a.q < b.q ? -1 : 1));
  const out = new Map<string, Part>();
  const cut = (start: number, end: number, from: number): string => {
    let own = '';
    let at = start;
    for (let i = from; i < list.length && list[i]!.start < end; i += 1) {
      const inner = list[i]!;
      if (inner.start < at || inner.end > end || (inner.start === start && inner.end === end)) continue;
      own += `${bytes.toString('utf8', at, inner.start)}\u0000`;
      at = inner.end;
    }
    return own + bytes.toString('utf8', at, end);
  };
  list.forEach((symbol, index) => out.set(symbol.q, { ...symbol, own: cut(symbol.start, symbol.end, index + 1) }));
  out.set('', { q: '', start: 0, end: bytes.length, own: cut(0, bytes.length, 0) });
  return out;
}

/** Null when the file is of a kind whose symbols are not read, so nothing smaller than the file can be named. */
export function changedSymbols(path: string, before: string | null, after: string | null): ChangedSymbols | null {
  const [was, now] = [before === null ? new Map<string, Part>() : parts(path, before), after === null ? new Map<string, Part>() : parts(path, after)];
  if (!was || !now) return null;
  const names = [...new Set([...was.keys(), ...now.keys()])].filter((q) => q !== '' && was.get(q)?.own !== now.get(q)?.own).sort();
  return { names, outside: before === null || after === null || was.get('')?.own !== now.get('')?.own };
}
