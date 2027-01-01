import { digestOf, ledgerHead } from '../intake/index.ts';
import { filterOf, type AskOptions } from './ask.ts';
import { MalformedEmbedding, type Embedder, type Judge, type Reranker } from './embed.ts';
import { RetrievalError } from './error.ts';
import { evaluate, type CaseSet } from './evaluate.ts';
import { DEFAULT_STRATEGY, STRATEGIES, type Strategy } from './find.ts';
import { ModelRefused, type ModelFault } from './rerank.ts';
import type { Lane } from './store.ts';

/** One way to search. Everything else (index, questions, rights, commit) is the same for every arm. */
export type SearchArm = { name: string; strategy: Strategy; graph: boolean; lanes?: readonly Lane[]; embedder?: Embedder; reranker?: Reranker; judge?: Judge };
export type Gauge = { /** Milliseconds from any fixed point. */ clock: () => number; /** Memory of this process in bytes. */ memory: () => number; /** Optional RSS sampler between cases. */ sampleRss?: () => number };
/** A cell of the comparison that was not measured, and why. It is shown, so that a missing result is not taken for a bad or a good one. */
export type Unavailable = { arm: string; reason: 'no_approved_driver' | 'no_graph' | 'conditions_changed' | 'rights_unreadable' | 'driver_failed' | 'malformed_embedding' | 'no_model_calls' | ModelFault };

/** The arms that search by words, one part added at a time, then the full search with each local model that is present. */
export function arms(models: { embedder?: Embedder; reranker?: Reranker; judge?: Judge } = {}, filterLanes?: readonly Lane[]): SearchArm[] {
  const { words, expanded, context, ranked, linked, intent, reranked } = STRATEGIES, out: SearchArm[] = [words, expanded, context, ranked].map((s) => ({ name: s.name, strategy: s, graph: false }));
  out.push({ name: 'linked', strategy: linked, graph: true }, { name: 'intent', strategy: intent, graph: true }, { name: 'reranked', strategy: reranked, graph: true });
  if (filterLanes?.length) out.push({ name: 'linked + lane filter', strategy: linked, graph: true, lanes: filterLanes });
  const { embedder, reranker, judge } = models;
  for (const m of [embedder, reranker, judge]) if (m && m.local !== true) throw new RetrievalError('only a local model may see passages');
  if (embedder) out.push(
    { name: `dense + ${embedder.model}`, strategy: { ...words, name: 'dense', dense: true }, graph: false, embedder },
    { name: `linked + ${embedder.model}`, strategy: linked, graph: true, embedder },
  );
  if (reranker) out.push({ name: `linked + ${reranker.model}`, strategy: linked, graph: true, reranker });
  if (embedder && reranker) out.push({ name: `linked + ${embedder.model} + ${reranker.model}`, strategy: linked, graph: true, embedder, reranker });
  // It decides for documents only, so among code it changes nothing.
  if (judge) out.push({ name: `linked + ${judge.model}`, strategy: linked, graph: true, ...(embedder ? { embedder } : {}), judge });
  return out;
}

/** Everything that has to stay the same from the first arm to the last. */
function conditions(o: AskOptions): string {
  const f = filterOf(o), { now: _now, ledger, ...reader } = f, g = o.graph?.info?.() ?? null;
  return digestOf({ reader, head: ledgerHead(ledger), view: o.store.view(f), generation: o.store.generation, manifest: o.store.applied, graph: g });
}
/** Counts what a local model was asked for. It has no price here, so its calls and the texts it read stand for the cost. */
function counted(a: SearchArm) {
  const n = { calls: 0, texts: 0 }, add = (k: number) => { n.calls++; n.texts += k; };
  const { embedder: e, reranker: r, judge: j } = a;
  return { n, models: {
    ...(e ? { embedder: { local: true as const, model: e.model, dims: e.dims, embed: (t: string[]) => { add(t.length); return e.embed(t); } } } : {}),
    ...(r ? { reranker: { local: true as const, model: r.model, score: (q: string, t: string[], stop?: AbortSignal) => { add(t.length); return r.score(q, t, stop); } } } : {}),
    ...(j ? { judge: { local: true as const, model: j.model, minSupport: j.minSupport, support: (q: string, t: string[]) => { add(t.length); return j.support(q, t); } } } : {}),
  } };
}

/**
 * Runs every arm over the same questions, one after the other, so that no arm slows another down.
 * An arm that is better on one set is a candidate, not a winner: only `qualified` on an unseen set says that it is good enough.
 *
 * Rights, index and graph are looked at before and after every arm. If anything has changed, also by the clock alone, the arms did not search
 * the same sources. Then that arm's row is thrown away, the rest is not run, and the result says that it cannot be compared.
 */
export async function compareSearch(set: CaseSet, o: AskOptions, list: readonly SearchArm[], g: Gauge) {
  if (new Set(list.map((a) => a.name)).size !== list.length) throw new RetrievalError('two arms have the same name');
  if (list.some((a) => [a.embedder, a.reranker, a.judge].some((model) => model && model.local !== true))) throw new RetrievalError('only a local model may see passages');
  const rows: ({ arm: string; modelCalls: number; modelTexts: number; memoryBytes: number; peakSampledRssBytes: number; preparationMs: number; indexedVectors: number; indexingCalls: number; indexBytes: number } & Awaited<ReturnType<typeof evaluate>>)[] = [], unavailable: Unavailable[] = [], base = list.find((a) => a.name === DEFAULT_STRATEGY.name)?.name ?? list[0]?.name ?? null;
  const same = (): string | null => { try { return conditions(o); } catch { return null; } };
  const start = same();
  let stopped: Unavailable['reason'] | null = start === null ? 'rights_unreadable' : null;
  for (const a of list) {
    if (stopped) { unavailable.push({ arm: a.name, reason: stopped }); continue; }
    const { graph, onModelFault: _o, embedder: _e, reranker: _r, judge: _j, strategy: _s, ...rest } = o;
    const lanes = a.lanes?.filter((lane) => !o.where?.lanes || o.where.lanes.includes(lane));
    const options = lanes ? { ...rest, where: { ...o.where, lanes } } : rest;
    const check = () => {
      if (stopped) return false;
      const now = same();
      if (now !== start) stopped = now === null ? 'rights_unreadable' : 'conditions_changed';
      return !stopped;
    };
    const { n, models } = counted(a);
    let peak = g.sampleRss?.() ?? 0, indexedVectors = 0, preparationMs = 0, indexingCalls = 0;
    const observe = () => {
      peak = Math.max(peak, g.sampleRss?.() ?? 0);
      if (!check()) throw new RetrievalError('comparison conditions changed');
    };
    let r: Awaited<ReturnType<typeof evaluate>> | null = null;
    try {
      if (models.embedder) {
        const before = g.clock();
        indexedVectors = await o.store.embedAll(models.embedder, () => filterOf(options));
        preparationMs = g.clock() - before;
        indexingCalls = n.calls;
      }
      if (check()) r = await evaluate(set, { ...options, strategy: a.strategy, ...(a.graph && graph ? { graph } : {}), ...models }, g.clock, observe);
    } catch (e) {
      // Rights that ran out can look like a fault of the model, so they are looked at first.
      if (check()) { if (!(a.embedder || a.reranker || a.judge)) throw e; unavailable.push({ arm: a.name, reason: e instanceof MalformedEmbedding ? 'malformed_embedding' : e instanceof ModelRefused ? e.fault : 'driver_failed' }); continue; }
    }
    if (!check() || !r) { unavailable.push({ arm: a.name, reason: stopped! }); continue; }
    if ((a.embedder || a.reranker || a.judge) && n.calls === indexingCalls) { unavailable.push({ arm: a.name, reason: 'no_model_calls' }); continue; }
    const memoryBytes = g.memory();
    rows.push({ arm: a.name, ...r, modelCalls: n.calls, modelTexts: n.texts, memoryBytes, peakSampledRssBytes: Math.max(peak, memoryBytes), indexedVectors, indexingCalls, preparationMs, indexBytes: o.store.bytes });
  }
  if (!list.some((a) => a.embedder || a.reranker || a.judge)) unavailable.push({ arm: `${base} + a local model`, reason: 'no_approved_driver' });
  if (!o.graph) unavailable.push({ arm: `${base} + code graph`, reason: 'no_graph' });
  const comparable = !stopped && same() === start, first = rows[0], from = rows.find((r) => r.arm === base), answerable = new Set(set.cases.filter((c) => c.expect.length || c.groups?.length).map((c) => c.id));
  const wrong = (r: (typeof rows)[number]) => new Map(r.failures.map((f) => [f.id, f.got]));
  /** Case by case against the search that is on by default. A rise in the total can hide what was lost. */
  const matched = !comparable || !from ? [] : rows.filter((r) => r !== from).map((r) => {
    const a = wrong(from), b = wrong(r), ids = set.cases.map((c) => c.id), says = (x: string | undefined) => x !== undefined && !x.startsWith('abstained');
    const previous = new Map(from.traces.map((t) => [t.id, t])), rank = (v: number | null) => v ?? 21;
    const rankChanges = r.traces.flatMap((t) => {
      const was = previous.get(t.id)!;
      return was.rank !== t.rank ? [{ id: t.id, from: was.rank, to: t.rank, improved: rank(t.rank) < rank(was.rank) }] : [];
    });
    return { arm: r.arm, against: from.arm, rankChanges, answersGained: ids.filter((i) => answerable.has(i) && a.has(i) && !b.has(i)), answersLost: ids.filter((i) => answerable.has(i) && !a.has(i) && b.has(i)), refusalsGained: ids.filter((i) => !answerable.has(i) && a.has(i) && !b.has(i)), refusalsLost: ids.filter((i) => !answerable.has(i) && !a.has(i) && b.has(i)), /** Wrong things said that the default did not say. */ newlyUnsupported: ids.filter((i) => says(b.get(i)) && !says(a.get(i))) };
  });
  const results = comparable ? rows : rows.map((row) => ({ ...row, qualified: false, blockers: [...row.blockers, 'comparison_conditions_changed'] }));
  return { set: set.name, corpus: set.corpus, caseDigest: first?.caseDigest ?? null, cases: set.cases.length, graph: !!o.graph, comparable, conditions: start, rows: results, matched, unavailable };
}
export type SearchComparison = Awaited<ReturnType<typeof compareSearch>>;

/** Counts first: a percentage alone hides how few questions stand behind it. */
export function table(c: SearchComparison): string {
  const n = (r: { passed: number; of: number; rate: number | null }) => `${r.passed}/${r.of}${r.rate === null ? '' : ` (${(r.rate * 100).toFixed(1)}%)`}`;
  const head = ['Search', 'Right file in 5', 'Top 1', 'Right passage in 5', 'Right passage in 20', 'MRR@20', 'Citations support', 'Questions covered', 'Answers right', 'Refusals right', 'p50 / p95 ms', 'Peak sampled RSS MiB', 'Index MB'];
  const body = c.rows.map((r) => [r.arm, n(r.recallAt5), n(r.ranking.top1), n(r.passageRecallAt5), n(r.ranking.recallAt20), String(r.ranking.mrrAt20 ?? '–'), n(r.citationSupport), n(r.citationCoverage), n(r.correctAnswers), n(r.correctAbstentions), `${r.latencyMs.p50} / ${r.latencyMs.p95}`, String(Math.round(r.peakSampledRssBytes / 2 ** 20)), String(Math.round(r.indexBytes / 2 ** 20))]);
  const main = [head, head.map(() => '---'), ...body].map((x) => `| ${x.join(' | ')} |`).join('\n');
  const pairs = c.matched.map((m) => `- ${m.arm} against ${m.against}: answers +${m.answersGained.length} -${m.answersLost.length}, refusals +${m.refusalsGained.length} -${m.refusalsLost.length}, newly unsupported ${m.newlyUnsupported.length}`);
  const gone = c.unavailable.map((u) => `- not measured: ${u.arm} (${u.reason})`);
  return [...(c.comparable ? [] : ['**Not comparable: rights, index or graph changed between the arms.**', '']), main, ...(pairs.length || gone.length ? ['', ...pairs, ...gone] : [])].join('\n');
}
