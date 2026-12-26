import { RetrievalError } from './error.ts';
import { identifiers } from './text.ts';

type Ref = { commit: string; path: string; startLine: number; endLine: number };
type Found<T> = { commit: string; outcome: string; results: T[] };
/** The part of `GraphQueries` from `src/graph` that retrieval uses. Any implementation of that interface fits. */
export interface CodeGraph {
  info(): { commit: string };
  definition(q: { name: string; limit?: number }): Found<{ id: string; ref: Ref }>;
  callers(symbolId: string, limit?: number): Found<{ ref: Ref }>;
}
export type Place = { path: string; startLine: number; endLine: number };

/** Asks for the place itself. The graph knows that exactly, so a file that only mentions the name must not win. */
export const ASKS_FOR_DEFINITION = /^\s*(?:where|(?:in )?(?:which|what) (?:file|module))\b.*\b(?:defined|defines?|declared|declares?|implemented|implements?)\b/i;
const ASKS_FOR_CALLERS = /\b(?:who|what|which|where)\b.*\b(?:calls?|uses?|used|callers?|invokes?)\b/i;

/**
 * Places the graph gives for the names in a question: where each is defined and, if asked, what calls it.
 * They only say where to look. The text still comes from the index, under the reader's rights.
 */
export function placesFor(question: string, graph: CodeGraph, commit: string | undefined): Place[] {
  const check = (c: string) => { if (!commit || c !== commit) throw new RetrievalError('code graph is for another commit'); };
  check(graph.info().commit);
  const out: Place[] = [];
  const add = (r: Ref) => { check(r.commit); if (!out.some((p) => p.path === r.path && p.startLine === r.startLine)) out.push({ path: r.path, startLine: r.startLine, endLine: r.endLine }); };
  // identifiers() lowercases, and symbol names are case sensitive, so the original spelling is recovered.
  for (const id of identifiers(question).slice(0, 5)) {
    const at = question.toLowerCase().indexOf(id);
    const d = graph.definition({ name: question.slice(at, at + id.length), limit: 5 });
    check(d.commit);
    for (const n of d.results) {
      if (ASKS_FOR_CALLERS.test(question)) { const c = graph.callers(n.id, 10); check(c.commit); for (const e of c.results) add(e.ref); }
      add(n.ref);
    }
  }
  return out;
}
