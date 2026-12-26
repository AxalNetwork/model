import { sha256 } from '#shared';
import { refuse } from './error.ts';
import type { CodeState } from './lookup.ts';

type Place = { path: string; startLine: number; endLine: number };
/** The part of `GraphQueries` from `src/graph` that memory uses. */
export interface SymbolGraph {
  info(): { commit: string };
  definition(q: { name: string; path: string; includeNonProduction: true; limit: number }): { commit: string; truncated: boolean; results: { ref: Place & { commit: string } }[] };
}

/**
 * The graph says where a symbol is and `read` returns the whole file at that commit, so the digest covers the
 * symbol's own lines. Several definitions of one name count together. Moving a symbol does not change it.
 */
export function symbolDigests(graph: SymbolGraph, commit: string, read: (path: string) => string | null): CodeState['symbolDigest'] {
  const at = (c: string) => { if (c !== commit) refuse('LESSON_INVALID', 'the code graph is for another commit'); };
  at(graph.info().commit);
  return (path, name) => {
    const found = graph.definition({ name, path, includeNonProduction: true, limit: 100 });
    at(found.commit);
    const text = found.results.length && !found.truncated ? read(path) : null;
    if (text === null) return null;
    const lines = text.split(/\r\n|\n/), parts: string[] = [];
    for (const { ref } of found.results.toSorted((a, b) => a.ref.startLine - b.ref.startLine || a.ref.endLine - b.ref.endLine)) {
      at(ref.commit);
      if (ref.path !== path || ref.startLine < 1 || ref.endLine < ref.startLine || ref.endLine > lines.length) return null;
      parts.push(lines.slice(ref.startLine - 1, ref.endLine).join('\n'));
    }
    return sha256(JSON.stringify(parts));
  };
}
