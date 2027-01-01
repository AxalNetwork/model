import { ask, filterOf, type AskOptions } from './ask.ts';
import { holds, needsOf, type Case, type CaseSet } from './evaluate.ts';
import { embedQuery } from './embed.ts';
import { intentRelated, relatedFor } from './expand.ts';
import { DEFAULT_STRATEGY, find, type Ranking } from './find.ts';
import type { ModelFault, Moved } from './rerank.ts';
import type { Hit } from './store.ts';
import { terms } from './text.ts';

/**
 * Where a question went wrong. The stages are looked at in order, and the first one that lost the right passage is named:
 *
 * - `query`: the passage shares no word with the question, not even a related one, so no search by words can meet it.
 * - `search`: it matched and was not among the passages that are ranked.
 * - `ranking`: it was ranked, and another passage came first.
 * - `support`: it came first, and the part that was quoted does not hold the fact.
 * - `refusal`: it came first, and the question was refused.
 * - `answered_anyway`: nothing answers this question, and something was quoted.
 */
export const STAGES = ['query', 'search', 'ranking', 'support', 'refusal', 'answered_anyway'] as const;
export type Stage = (typeof STAGES)[number];
/** It holds no question, no quotation and no name of a source, so it can be shown where the case set cannot. */
export type Trace = {
  id: string; kind: string; right: boolean; lostAt: Stage | null; outcome: 'answered' | 'abstained'; reason: string | null; certainty: number | null;
  /** Place of the right passage among all that matched, and after ranking. `null` means that it is not there. */ searchRank: number | null; rank: number | null;
  /** Passages that matched at all, words of the question, and those of them that no readable source has. */ matched: number; words: number; unseen: number;
  /** With several needs, how many were met by the first five passages. */ needs: number; needsInFive: number;
  /** What put the passages in order, how many a second look or a local model was given, and why a model's order was not used. */
  order: { by: Ranking['by']; considered: number; fault: ModelFault | null };
  /** How the second look came to the place of the right passage. */ moved: Moved | null;
  ms: { search: number; rank: number; answer: number };
};
/** More than any search returns, so that a passage that was left out is told from one that never matched. */
const ALL = 1_000_000, POOL = 150, RANKED = 20;

export async function diagnose(set: CaseSet, o: AskOptions, clock: () => number = () => 0): Promise<Trace[]> {
  const out: Trace[] = [];
  for (const c of set.cases) out.push(await one(c, o, clock));
  return out;
}

async function one(c: Case, o: AskOptions, clock: () => number): Promise<Trace> {
  const s = o.strategy ?? DEFAULT_STRATEGY, fresh = () => filterOf(o), needs = needsOf(c), f = fresh(), t0 = clock();
  const vector = o.embedder ? { model: o.embedder.model, query: await embedQuery(o.embedder, c.question), ...(s.dense ? { mode: 'dense' as const } : {}) } : undefined;
  const found = o.store.search(c.question, vector ? fresh() : f, vector ? POOL : ALL, vector, { ...(s.related ? { related: s.intent ? intentRelated(c.question, f) : relatedFor(f) } : {}), file: s.file }), t1 = clock();
  const second = await find(c.question, fresh(), { ...o, strategy: s, fresh }, RANKED), ranked = second.candidates.map((x) => x.hit), t2 = clock();
  const a = await ask(c.question, { ...o, useCache: false }), t3 = clock();
  const at = (list: readonly Hit[]) => { const i = list.findIndex((h) => needs.some((n) => holds(n, h, h.text))); return i < 0 ? null : i + 1; };
  const quoted = needs.length > 0 && a.status === 'answered' && needs.every((n) => a.claims.some((cl) => cl.support.verdict === 'supported' && cl.citations.some((x) => holds(n, x, cl.text))));
  const right = needs.length ? quoted : a.status === 'abstained' && (c.reason ? c.reason === a.reason : a.reason !== 'revocation_state_unavailable' && a.reason !== 'evidence_withdrawn');
  const searchRank = at(found.hits), rank = at(ranked);
  // A graph can bring in a passage that no word matched.
  const lost = (): Stage => {
    if (!needs.length) return a.status === 'answered' ? 'answered_anyway' : 'refusal';
    if (rank === null) return searchRank === null ? (vector ? 'search' : 'query') : searchRank > POOL ? 'search' : 'ranking';
    if (rank > 1 && !(a.status === 'answered' && a.claims[0]?.citations.some((x) => x.chunkId === ranked[rank - 1]!.chunkId))) return 'ranking';
    return a.status === 'answered' ? 'support' : 'refusal';
  };
  return {
    id: c.id, kind: c.kind ?? 'all', right, lostAt: right ? null : lost(), outcome: a.status, reason: a.reason, certainty: a.certainty, searchRank, rank,
    matched: found.hits.length, words: new Set(terms(c.question)).size, unseen: found.unseen.size, needs: needs.length, needsInFive: needs.filter((n) => ranked.slice(0, 5).some((h) => holds(n, h, h.text))).length,
    order: { by: second.ranking.by, considered: second.ranking.model?.given ?? second.ranking.rules?.considered ?? 0, fault: second.ranking.model?.fault ?? null }, moved: rank === null ? null : second.candidates[rank - 1]!.reranked ?? null,
    ms: { search: t1 - t0, rank: t2 - t1, answer: t3 - t2 },
  };
}

/** Counts by kind of question. Every failed case is in exactly one column, so the columns add up to the failures. */
export function stageTable(traces: readonly Trace[]): string {
  const kinds = [...new Set(traces.map((t) => t.kind))].sort(), head = ['Kind of question', 'Right', ...STAGES];
  const row = (name: string, l: readonly Trace[]) => [name, `${l.filter((t) => t.right).length}/${l.length}`, ...STAGES.map((s) => String(l.filter((t) => t.lostAt === s).length))];
  return [head, head.map(() => '---'), ...kinds.map((k) => row(k, traces.filter((t) => t.kind === k))), row('all', traces)].map((r) => `| ${r.join(' | ')} |`).join('\n');
}
