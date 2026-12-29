import { COPIES, withoutCopies, type Copies } from './copies.ts';
import type { Embedder, Reranker } from './embed.ts';
import { evidenceFor, evidencePoints, type Evidence } from './evidence.ts';
import { amongDocuments, relatedFor } from './expand.ts';
import { ASKS_FOR_DEFINITION, calledFrom, namedPlaces, placesFor, type CodeGraph, type Place } from './graph.ts';
import { signals, weigh, type Signals } from './rank.ts';
import { boundsOf, fitting, ModelRefused, RERANK, rerank, scoreWithin, type ModelBounds, type ModelFault, type Moved, type Reranked, type RerankConfig } from './rerank.ts';
import type { EvidenceStore, Filter, Hit } from './store.ts';

/** The parts of a search that can be switched, so that each can be measured by leaving it out. */
export type Strategy = { name: string; related: boolean; file: number; /** Keeps a few passages of each form, so that reports from one template do not fill the list. */ copies?: Copies; rank: boolean; follow: boolean; /** Judges a document by its best statement: meaning, kind of answer and names. For documents that are searched without code. */ statements?: boolean; /** Looks at the first documents a second time, with these limits and weights. See `rerank.ts`. */ rerank?: RerankConfig };
export const STRATEGIES = {
  words: { name: 'words', related: false, file: 0, rank: false, follow: false },
  expanded: { name: 'expanded', related: true, file: 0, rank: false, follow: false },
  context: { name: 'context', related: true, file: 0.5, rank: false, follow: false },
  ranked: { name: 'ranked', related: true, file: 0.5, rank: true, follow: false },
  linked: { name: 'linked', related: true, file: 0.5, rank: true, follow: true },
  stated: { name: 'stated', related: true, file: 0.5, rank: true, follow: true, statements: true },
  spread: { name: 'spread', related: true, file: 0.5, rank: true, follow: true, statements: true, copies: COPIES },
  reranked: { name: 'reranked', related: true, file: 0.5, rank: true, follow: true, rerank: RERANK },
} as const satisfies Record<string, Strategy>;
export const DEFAULT_STRATEGY: Strategy = STRATEGIES.linked;

export type Candidate = { hit: Hit; signals: Signals; /** The statement that speaks best to the question. Only for documents that are searched without code. */ evidence?: Evidence; /** How the second look placed it. */ reranked?: Moved };
/** What put the passages in their final order. `fault` says why a local model that was asked for did not. */
export type Ranking = { by: 'search' | 'rules' | 'model'; rules: Reranked | null; model: { name: string; given: number; fault: ModelFault | null } | null };
export type FindOptions = { store: EvidenceStore; commit?: string; graph?: CodeGraph; embedder?: Embedder; reranker?: Reranker; /** Limits for the local reranker. */ bounds?: Partial<ModelBounds>; /** What to do when it fails: an error, or the order it would have changed. An error unless the host says otherwise. */ onModelFault?: 'error' | 'keep_order'; /** Ends the search. */ cancel?: AbortSignal; strategy?: Strategy; /** Reads clock and withdrawals again after a model has run. */ fresh?: () => Filter };
export type FindResult = { candidates: Candidate[]; weights: Map<string, number>; unseen: Set<string>; /** Line within the chunk where a definition starts. */ defined: Map<string, number>; ranking: Ranking };
const POOL = 150;
/** What the best vector match adds, and the range that an unranked list is spread over. */
const VECTOR = 4, SPREAD = 15;

/** Finds passages for a question among what this reader may see now, best first. It quotes and claims nothing. */
export async function find(question: string, f: Filter, o: FindOptions, limit = 20): Promise<FindResult> {
  const s = o.strategy ?? DEFAULT_STRATEGY;
  const vector = o.embedder ? { model: o.embedder.model, query: (await o.embedder.embed([question]))[0]! } : undefined;
  // Embedding takes time, and a withdrawal may have come in.
  if (vector && o.fresh) f = o.fresh();
  const related = relatedFor(f), few = s.rank && amongDocuments(f) ? s.copies : undefined;
  const found = o.store.search(question, f, few ? few.depth : s.rank ? POOL : limit, vector, { ...(s.related ? { related } : {}), file: s.file, ...(s.rank ? { deep: 6 } : {}) });
  const defined = new Map<string, number>();
  const at = (places: Place[]) => places.flatMap((p) => o.store.chunksAt(p.path, p.startLine, p.endLine, f));
  let hits: Hit[] = few ? withoutCopies(found.hits, POOL, few.most) : found.hits;
  /** Where a named route or table starts, and the rest of it. */
  const pinned = new Map<string, number>();
  if (o.graph) {
    const lead = Math.max(0, ...hits.map((h) => h.score)) || 1, places = placesFor(question, o.graph, o.commit), named = s.follow ? namedPlaces(question, o.graph, o.commit) : [];
    const placed = at([...places, ...named]).map((h) => ({ ...h, score: lead }));
    if (ASKS_FOR_DEFINITION.test(question)) for (const p of places) for (const h of placed) {
      const l = h.locator;
      if (h.sourceId === p.path && l.kind === 'lines' && l.start <= p.startLine && l.end >= p.startLine) defined.set(h.chunkId, p.startLine - l.start);
    }
    for (const p of named) for (const h of placed) if (h.sourceId === p.path && h.locator.kind === 'lines' && h.locator.start <= p.endLine && h.locator.end >= p.startLine) pinned.set(h.chunkId, Math.max(pinned.get(h.chunkId) ?? 0, h.locator.start <= p.startLine ? 6 : 4.5));
    hits = unique([...placed, ...hits]).sort((a, b) => b.score - a.score);
    if (defined.size) hits = placed.filter((h) => defined.has(h.chunkId));
  }
  const rank = (list: Hit[]): Candidate[] => {
    const sg = signals(question, list.map((hit) => ({ hit, ...found.scoresOf(hit) })), found.weights, related), highest = Math.max(...list.map((h) => h.score)) || 1;
    // A route or table named in the question was asked for, so the place it is declared at goes first.
    const score = (h: Hit, i: number) => (s.rank ? weigh(sg[i]!) + (pinned.get(h.chunkId) ?? 0) + (vector ? VECTOR * (h.score / highest) : 0) : (SPREAD * h.score) / highest);
    const read = s.statements && s.rank && amongDocuments(f) ? evidenceFor(question, found.weights, found.unseen) : null;
    return list.map((h, i): Candidate => {
      const e = read && h.lane === 'research' ? read(h) : null;
      return { hit: { ...h, score: score(h, i) + (e ? evidencePoints(e) : 0) }, signals: sg[i]!, ...(e ? { evidence: e } : {}) };
    }).sort((x, y) => y.hit.score - x.hit.score || (x.hit.chunkId < y.hit.chunkId ? -1 : 1));
  };
  let candidates = hits.length ? rank(hits) : [];
  if (s.follow && o.graph && candidates.length && !defined.size) {
    const more = at(candidates.slice(0, 3).filter((c) => c.hit.lane === 'code').flatMap((c) => calledFrom(c.hit.text, o.graph!, o.commit)));
    const known = new Set(hits.map((h) => h.chunkId)), fresh = unique(more).filter((h) => !known.has(h.chunkId));
    if (fresh.length) candidates = rank([...hits, ...fresh]);
  }
  const ranking: Ranking = { by: 'search', rules: null, model: null };
  // The features read prose, so among code the order stays.
  if (s.rerank && candidates.length && amongDocuments(f)) {
    const r = rerank(question, candidates, { weights: found.weights, unseen: found.unseen, standing: (c) => o.store.standing(c.hit) }, s.rerank);
    candidates = r.candidates; ranking.by = 'rules'; ranking.rules = r.report;
  }
  candidates = candidates.slice(0, limit);
  if (o.reranker) {
    const b = boundsOf(o.bounds), still = () => { if (o.fresh) { const now = o.fresh(); candidates = candidates.filter((c) => o.store.recheck(c.hit.chunkId, now)); } };
    still();
    const given = fitting(candidates.map((c) => c.hit.text), b);
    ranking.model = { name: o.reranker.model, given, fault: null };
    if (given) {
      try {
        const scores = await scoreWithin(o.reranker, question, candidates.slice(0, given).map((c) => c.hit.text), b, o.cancel);
        // Its scale is its own, so the places it gives out keep the scores they had. What it was not shown stays behind.
        const order = scores.map((_, i) => i).sort((x, y) => scores[y]! - scores[x]! || x - y), ladder = candidates.map((c) => c.hit.score);
        candidates = [...order.map((i, at) => ({ ...candidates[i]!, hit: { ...candidates[i]!.hit, score: ladder[at]! } })), ...candidates.slice(given)];
        ranking.by = 'model';
      } catch (e) {
        if (!(e instanceof ModelRefused) || o.onModelFault !== 'keep_order') throw e;
        ranking.model.fault = e.fault;
      }
      // It took time, and a withdrawal may have come in.
      still();
    }
  }
  return { candidates, weights: found.weights, unseen: found.unseen, defined, ranking };
}
const unique = (hits: Hit[]): Hit[] => [...new Map(hits.map((h) => [h.chunkId, h] as const).reverse()).values()].reverse();
