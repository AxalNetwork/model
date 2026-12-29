import { digestOf } from '../intake/index.ts';
import { disagree, elsewhere } from './about.ts';
import type { Reranker } from './embed.ts';
import { RetrievalError } from './error.ts';
import { evidenceFor } from './evidence.ts';
import type { Candidate } from './find.ts';
import { properNames } from './text.ts';

/**
 * A second look at the first few passages that a search among documents returns. It only changes their order and scores. It adds no passage,
 * and what is quoted still has to pass every later check. Every figure is read from the question and the passages, so the same input gives the same order.
 */
export type Features = {
  /** Score of the first ranking, as a share of the best one. */ before: number;
  /** Share of the question that the best single statement speaks to. */ statement: number;
  /** Whether that statement is the kind of thing asked for: 1, -1, or 0 when the question does not say. */ kind: number;
  /** Share of the question that the title and the headings speak to. */ section: number;
  /** Share of the names in the question that the passage or its headings give. */ entity: number;
  /** 1 when the passage is about another name, period or thing than the question. */ elsewhere: number;
};
export type RerankConfig = { version: 'rerank/1'; /** How many passages are looked at again. */ topK: number; /** Points for a feature of 1. */ weights: Features };
/** Set on the four published sets of questions about invented studios with `test/fit.ts`, and frozen before the unseen sets were opened. */
export const RERANK: RerankConfig = { version: 'rerank/1', topK: 20, weights: { before: 6.28, statement: 13.97, kind: 1.13, section: 8.28, entity: 1.65, elsewhere: -1.55 } };

/** How one passage came to its place. It holds figures only, no text. */
export type Moved = { /** Its place before, from 1. */ from: number; features: Features; /** Why a rule and not its points decided. */ rule?: 'not_current' | 'duplicate' | 'contradicts_the_first' };
export type Reranked = { config: string; /** How many were looked at again. */ considered: number; duplicates: number; notCurrent: number; contradictions: number };
export type RerankContext = { weights: Map<string, number>; unseen: Set<string>; standing: (c: Candidate) => 'current' | 'outdated' | 'draft' };

export const rerankDigest = (c: RerankConfig = RERANK): string => digestOf(c);

export function featuresOf(question: string, list: readonly Candidate[], x: Pick<RerankContext, 'weights' | 'unseen'>): Features[] {
  const read = evidenceFor(question, x.weights, x.unseen), names = properNames(question).map((n) => n.toLowerCase()), best = Math.max(...list.map((c) => c.hit.score)) || 1;
  return list.map((c) => {
    const e = c.evidence ?? read(c.hit), all = [c.hit.title, ...c.hit.heading, c.hit.text].join('\n').toLowerCase();
    return {
      before: c.hit.score / best, statement: e.cover, kind: e.fits === null ? 0 : e.fits ? 1 : -1, section: c.signals.head,
      entity: names.length ? names.filter((n) => all.includes(n)).length / names.length : 0, elsewhere: elsewhere(question, c.hit, x.unseen) ? 1 : 0,
    };
  });
}
export const points = (f: Features, w: Features): number => (Object.keys(w) as (keyof Features)[]).reduce((s, k) => s + w[k] * f[k], 0);

/** Takes a list that is already ranked, best first. Passages after the first `topK` keep their order behind them. */
export function rerank(question: string, all: readonly Candidate[], x: RerankContext, config: RerankConfig = RERANK): { candidates: Candidate[]; report: Reranked } {
  if (!Number.isInteger(config.topK) || config.topK < 1 || config.topK > 50 || Object.values(config.weights).some((w) => !Number.isFinite(w))) throw new RetrievalError('the reranking has no valid bounds');
  const unique = [...new Map(all.map((c) => [c.hit.chunkId, c] as const).reverse()).values()].reverse(), list = unique.slice(0, config.topK), rest = unique.slice(config.topK);
  const report: Reranked = { config: rerankDigest(config), considered: list.length, duplicates: 0, notCurrent: 0, contradictions: 0 };
  if (!list.length) return { candidates: [], report };
  // Reading the statements costs most, so it is done once.
  const read = evidenceFor(question, x.weights, x.unseen), known = list.map((c) => ({ ...c, evidence: c.evidence ?? read(c.hit) }));
  const rows = featuresOf(question, known, x).map((f, i) => ({ c: known[i]!, evidence: known[i]!.evidence, old: list[i]!.hit.score, score: points(f, config.weights), moved: { from: i + 1, features: f } as Moved }));
  type Row = (typeof rows)[number];
  // Of two copies that fit equally well, the one that was looked at last goes first.
  const order = (a: Row, b: Row) => b.score - a.score || (a.c.hit.observedAt > b.c.hit.observedAt ? -1 : a.c.hit.observedAt < b.c.hit.observedAt ? 1 : 0) || (a.c.hit.chunkId < b.c.hit.chunkId ? -1 : 1);
  const first: Row[] = [], copies: Row[] = [], old: Row[] = [], texts = new Set<string>();
  for (const r of rows.sort(order)) {
    const text = r.c.hit.text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (x.standing(r.c) !== 'current') { r.moved.rule = 'not_current'; old.push(r); }
    else if (texts.has(text)) { r.moved.rule = 'duplicate'; copies.push(r); }
    else { texts.add(text); first.push(r); }
  }
  report.duplicates = copies.length; report.notCurrent = old.length;
  // A passage that contradicts the first one must not be pushed out of sight. It stays at least as close as it was.
  const lead = first[0];
  if (lead) for (const r of first.slice(1)) {
    const near = lead.score - Math.max(0, lead.old - r.old);
    if (r.score < near && r.c.hit.sourceId !== lead.c.hit.sourceId && disagree(question, lead.c.hit, r.c.hit, x.weights)) { r.score = near; r.moved.rule = 'contradicts_the_first'; report.contradictions++; }
  }
  const sorted = lead ? [lead, ...first.slice(1).sort(order), ...copies, ...old] : [...copies, ...old];
  // The scores have to fall with the places, because later steps read distances from them.
  let last = Infinity;
  const candidates = sorted.map((r): Candidate => { last = Math.min(last, r.score); return { ...r.c, evidence: r.evidence, reranked: r.moved, hit: { ...r.c.hit, score: last } }; });
  for (const c of rest) { last = Math.min(last, c.hit.score); candidates.push({ ...c, hit: { ...c.hit, score: last } }); }
  return { candidates, report };
}

/** Limits for a local model that reranks. The host may lower them. It cannot raise them above `MOST`. */
export type ModelBounds = { topK: number; /** Characters of all passages together. */ chars: number; timeoutMs: number };
export const MODEL_BOUNDS: ModelBounds = { topK: 20, chars: 60_000, timeoutMs: 5_000 };
const MOST: ModelBounds = { topK: 50, chars: 200_000, timeoutMs: 60_000 };
/** Why the model's order was not used. */
export type ModelFault = 'timed_out' | 'driver_failed' | 'malformed_scores';
export class ModelRefused extends RetrievalError { readonly fault: ModelFault; constructor(fault: ModelFault, why: string) { super(why); this.fault = fault; } }

export function boundsOf(b: Partial<ModelBounds> = {}): ModelBounds {
  const out = { ...MODEL_BOUNDS, ...b };
  for (const k of Object.keys(MOST) as (keyof ModelBounds)[]) if (!Number.isInteger(out[k]) || out[k] < 1 || out[k] > MOST[k]) throw new RetrievalError(`the limit ${k} of the local reranker is not valid`);
  return out;
}
/** How many of the first passages fit within the limits. */
export function fitting(texts: readonly string[], b: ModelBounds): number {
  let n = 0, chars = 0;
  while (n < texts.length && n < b.topK && (chars += texts[n]!.length) <= b.chars) n++;
  return n;
}
/** One call, with an end to it. A model that ignores the signal is no longer waited for, and what it says later is dropped. */
export async function scoreWithin(model: Reranker, question: string, texts: string[], b: ModelBounds, cancel?: AbortSignal): Promise<number[]> {
  const stop = new AbortController();
  let end = (): void => {};
  const cut = new Promise<never>((_, no) => {
    const timer = setTimeout(() => { no(new ModelRefused('timed_out', 'the local reranker took too long')); stop.abort(); }, b.timeoutMs);
    const onCancel = () => { no(new RetrievalError('the search was cancelled')); stop.abort(); };
    end = () => { clearTimeout(timer); cancel?.removeEventListener('abort', onCancel); };
    if (cancel?.aborted) onCancel(); else cancel?.addEventListener('abort', onCancel, { once: true });
  });
  try {
    const scores = await Promise.race([cut, Promise.resolve().then(() => (stop.signal.aborted ? [] : model.score(question, texts, stop.signal))).catch((e: unknown) => { throw new ModelRefused('driver_failed', e instanceof RetrievalError ? e.message : 'the local reranker failed'); })]);
    if (!Array.isArray(scores) || scores.length !== texts.length || scores.some((s) => typeof s !== 'number' || !Number.isFinite(s))) throw new ModelRefused('malformed_scores', 'reranker returned the wrong shape');
    return scores;
  } finally { end(); }
}
