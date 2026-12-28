import { digestOf } from '#shared';
import { RetrievalError } from './error.ts';
import { identifiers } from './text.ts';

type Ref = { commit: string; path: string; startLine: number; endLine: number };
type Found<T> = { commit: string; outcome: string; results: T[] };
/** The part of `GraphQueries` from `src/graph` that retrieval uses. Any implementation of that interface fits. */
export interface CodeGraph {
  /** Besides the commit, what `GraphInfo` says about how this graph was made. Without all of it an answer is given but never kept. */
  info(): { commit: string } & Partial<Record<(typeof LABEL)[number], string>>;
  definition(q: { name: string; limit?: number }): Found<{ id: string; ref: Ref }>;
  callers(symbolId: string, limit?: number): Found<{ ref: Ref }>;
  route?(method: string, path: string): Found<{ route: { ref: Ref }; handlers: { to: string | null; ref: Ref }[] }>;
  tableHistory?(table: string): Found<{ kind: string; ref: Ref }>;
}
const LABEL = ['schemaVersion', 'repository', 'manifestDigest', 'indexerVersion', 'digest'] as const;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/**
 * Holds one question to one graph. Commit and label are read before anything else and again around every use, so a graph that is replaced on the way
 * cannot answer for the one the question began with. `identity` is null if the graph does not say enough to be told apart from a rebuilt one.
 */
export function pinGraph(graph: CodeGraph, commit: string | undefined): { graph: CodeGraph; identity: string | null; steady: () => void } {
  const read = () => {
    let i: Record<string, unknown>;
    try { i = graph.info() as Record<string, unknown>; if (!i || typeof i !== 'object') throw new Error(); } catch { throw new RetrievalError('code graph cannot be read'); }
    if (!commit || i['commit'] !== commit) throw new RetrievalError('code graph is for another commit');
    const whole = LABEL.every((k) => typeof i[k] === 'string' && i[k] !== '') && DIGEST.test(String(i['digest'])) && DIGEST.test(String(i['manifestDigest']));
    return { label: digestOf([commit, ...LABEL.map((k) => (typeof i[k] === 'string' ? i[k] : null))]), whole };
  };
  const { label, whole } = read();
  const steady = () => { if (read().label !== label) throw new RetrievalError('the code graph changed while the question was being answered'); };
  const held = <A extends unknown[], T>(f: (...a: A) => T) => (...a: A): T => { steady(); const r = f(...a); steady(); return r; };
  return {
    identity: whole ? label : null, steady,
    graph: {
      info: () => { steady(); return { commit: commit! }; }, definition: held((q) => graph.definition(q)), callers: held((id, limit) => graph.callers(id, limit)),
      ...(graph.route ? { route: held((m: string, p: string) => graph.route!(m, p)) } : {}), ...(graph.tableHistory ? { tableHistory: held((t: string) => graph.tableHistory!(t)) } : {}),
    },
  };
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

/** Routes a question spells out, and tables it names. */
export function namedPlaces(question: string, graph: CodeGraph, commit: string | undefined): Place[] {
  const out: Place[] = [], add = (r: Ref) => { if (r.commit !== commit) throw new RetrievalError('code graph is for another commit'); out.push({ path: r.path, startLine: r.startLine, endLine: r.endLine }); };
  for (const m of [...question.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w\-/.:{}*]*)/g)].slice(0, 3)) for (const r of graph.route?.(m[1]!, m[2]!.replace(/[.]$/, '')).results.slice(0, 2) ?? []) {
    add(r.route.ref);
    for (const h of r.handlers.slice(0, 2)) if (h.to) for (const d of graph.definition({ name: h.to.slice(h.to.indexOf('#') + 1), limit: 2 }).results) if (d.id === h.to) add(d.ref);
  }
  for (const t of identifiers(question).filter((x) => /^[a-z]\w*_\w+$/.test(x)).slice(0, 3)) for (const e of (graph.tableHistory?.(t).results ?? []).filter((x) => x.kind === 'creates' || x.kind === 'alters').slice(0, 3)) add(e.ref);
  return out;
}

/** Where the functions that a passage calls are defined. An answer often starts in one file and ends in the next. */
export function calledFrom(text: string, graph: CodeGraph, commit: string | undefined, limit = 6): Place[] {
  const names = [...new Set([...text.matchAll(/\b([a-z][\w$]*[A-Z][\w$]*)\s*(?:<[^>()]*>)?\(/g)].map((m) => m[1]!))].slice(0, limit), out: Place[] = [];
  for (const name of names) {
    const d = graph.definition({ name, limit: 2 });
    // Two definitions of one name cannot be told apart from the text alone, so neither is followed.
    if (d.results.length === 1 && d.results[0]!.ref.commit === commit) { const r = d.results[0]!.ref; out.push({ path: r.path, startLine: r.startLine, endLine: r.endLine }); }
  }
  return out;
}
