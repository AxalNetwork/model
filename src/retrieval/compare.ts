import type { AskOptions } from './ask.ts';
import type { Embedder, Judge, Reranker } from './embed.ts';
import { RetrievalError } from './error.ts';
import { evaluate, type CaseSet } from './evaluate.ts';
import { STRATEGIES, type Strategy } from './find.ts';

/** One way to search. Everything else (index, questions, rights, commit) is the same for every arm. */
export type SearchArm = { name: string; strategy: Strategy; graph: boolean; embedder?: Embedder; reranker?: Reranker; judge?: Judge };
export type Gauge = { /** Milliseconds from any fixed point. */ clock: () => number; /** Memory of this process in bytes. */ memory: () => number };

/** The four lexical arms, then the full search with each local model that is present. */
export function arms(models: { embedder?: Embedder; reranker?: Reranker; judge?: Judge } = {}): SearchArm[] {
  const { words, context, ranked, linked } = STRATEGIES, out: SearchArm[] = [words, context, ranked].map((s) => ({ name: s.name, strategy: s, graph: false }));
  out.push({ name: 'linked', strategy: linked, graph: true });
  const { embedder, reranker, judge } = models;
  for (const m of [embedder, reranker, judge]) if (m && m.local !== true) throw new RetrievalError('only a local model may see passages');
  if (embedder) out.push({ name: `linked + ${embedder.model}`, strategy: linked, graph: true, embedder });
  if (reranker) out.push({ name: `linked + ${reranker.model}`, strategy: linked, graph: true, reranker });
  if (embedder && reranker) out.push({ name: `linked + ${embedder.model} + ${reranker.model}`, strategy: linked, graph: true, embedder, reranker });
  // It decides for documents only, so among code it changes nothing.
  if (judge) out.push({ name: `linked + ${judge.model}`, strategy: linked, graph: true, ...(embedder ? { embedder } : {}), judge });
  return out;
}

/**
 * Runs every arm over the same questions, one after the other, so that no arm slows another down.
 * An arm that is better on one set is a candidate, not a winner: only `qualified` on an unseen set says that it is good enough.
 */
export async function compareSearch(set: CaseSet, o: AskOptions, list: readonly SearchArm[], g: Gauge) {
  if (new Set(list.map((a) => a.name)).size !== list.length) throw new RetrievalError('two arms have the same name');
  const rows = [];
  for (const a of list) {
    const { graph, embedder: _e, reranker: _r, judge: _j, strategy: _s, ...rest } = o;
    if (a.embedder) await o.store.embedAll(a.embedder, () => ({ ledger: o.ledger(), now: o.now() }));
    const r = await evaluate(set, { ...rest, strategy: a.strategy, ...(a.graph && graph ? { graph } : {}), ...(a.embedder ? { embedder: a.embedder } : {}), ...(a.reranker ? { reranker: a.reranker } : {}), ...(a.judge ? { judge: a.judge } : {}) }, g.clock);
    rows.push({ arm: a.name, ...r, memoryBytes: g.memory(), indexBytes: o.store.bytes });
  }
  const [first] = rows;
  return { set: set.name, corpus: set.corpus, caseDigest: first?.caseDigest ?? null, cases: set.cases.length, graph: !!o.graph, rows };
}
export type SearchComparison = Awaited<ReturnType<typeof compareSearch>>;

/** Counts first: a percentage alone hides how few questions stand behind it. */
export function table(c: SearchComparison): string {
  const n = (r: { passed: number; of: number; rate: number | null }) => `${r.passed}/${r.of}${r.rate === null ? '' : ` (${(r.rate * 100).toFixed(1)}%)`}`;
  const head = ['Search', 'Right file in 5', 'Right passage in 5', 'Citations support', 'Questions covered', 'Answers right', 'Refusals right', 'p50 / p95 ms', 'Memory MB', 'Index MB'];
  const body = c.rows.map((r) => [r.arm, n(r.recallAt5), n(r.passageRecallAt5), n(r.citationSupport), n(r.citationCoverage), n(r.correctAnswers), n(r.correctAbstentions), `${r.latencyMs.p50} / ${r.latencyMs.p95}`, String(Math.round(r.memoryBytes / 2 ** 20)), String(Math.round(r.indexBytes / 2 ** 20))]);
  return [head, head.map(() => '---'), ...body].map((x) => `| ${x.join(' | ')} |`).join('\n');
}
