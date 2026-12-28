import { AxalError, digestOf, nowUtc, sha256 } from '#shared';
import { checkIdentity, type ModelAdapter } from '../../src/inference/index.ts';
import type { PaidRow, Verification } from './authority.ts';
import { requireCovered } from './scope.ts';
import { closeOthers, residentBeside, type BenchOptions } from './harness.ts';

export type RetrievalSet = { documents: readonly { id: string; text: string }[]; queries: readonly { text: string; relevant: readonly string[]; kind: 'same_words' | 'other_words' }[] };
/** Synthetic notes. Half of the questions share words with their answer and half do not. */
export const RETRIEVAL_SET: RetrievalSet = {
  documents: [
    { id: 'lease', text: 'A worker holds a lease with a fence number. A write with an older fence is rejected.' },
    { id: 'budget', text: 'Money is reserved before a call and settled afterwards. An unknown charge stays reserved.' },
    { id: 'sandbox', text: 'Patches run in a container without network access and with a read-only root file system.' },
    { id: 'review', text: 'The author of a patch never approves it. Somebody else accepts or rejects the evidence.' },
    { id: 'cache', text: 'Build artifacts are stored under the hash of their inputs and are deleted after two weeks.' },
    { id: 'route', text: 'Hono matches routes in the order of registration, so a wildcard route belongs at the end.' },
    { id: 'python', text: 'The Python service validates each request body with a Pydantic model and returns 422 on failure.' },
    { id: 'retry', text: 'A failed job is tried three times with growing pauses, and then moves to the dead letter queue.' },
    { id: 'secret', text: 'Tokens are scanned for before every commit. A finding blocks the push.' },
    { id: 'graph', text: 'The code graph links each symbol to its callers and to the tests that reach it.' },
    { id: 'clock', text: 'Functions receive the current time as an argument, so a run can be replayed exactly.' },
    { id: 'migration', text: 'Schema changes are applied in order inside one transaction, and their names are recorded.' },
  ],
  queries: [
    { text: 'Which write is rejected because of an older fence?', relevant: ['lease'], kind: 'same_words' },
    { text: 'What happens to an unknown charge?', relevant: ['budget'], kind: 'same_words' },
    { text: 'Where should a wildcard route be registered?', relevant: ['route'], kind: 'same_words' },
    { text: 'Which tests reach a symbol?', relevant: ['graph'], kind: 'same_words' },
    { text: 'Can untrusted code reach the internet?', relevant: ['sandbox'], kind: 'other_words' },
    { text: 'May I sign off my own change?', relevant: ['review'], kind: 'other_words' },
    { text: 'How long do we keep compiled output?', relevant: ['cache'], kind: 'other_words' },
    { text: 'How do I make behaviour deterministic when dates are involved?', relevant: ['clock'], kind: 'other_words' },
  ],
};
type Rank = (query: string) => Promise<string[]>;
const words = (t: string): string[] => t.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** BM25. This is what a model has to beat. */
export function lexicalRank(set: RetrievalSet): Rank {
  const docs = set.documents.map((d) => ({ id: d.id, w: words(d.text) }));
  const avg = docs.reduce((n, d) => n + d.w.length, 0) / docs.length;
  return async (query) => docs.map((d) => ({ id: d.id, score: [...new Set(words(query))].reduce((sum, q) => {
    const df = docs.filter((x) => x.w.includes(q)).length; const tf = d.w.filter((w) => w === q).length;
    return sum + (Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * d.w.length) / avg));
  }, 0) })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).map((d) => d.id);
}
export async function embeddingRank(set: RetrievalSet, adapter: ModelAdapter, signal: AbortSignal): Promise<Rank> {
  if (!adapter.embed) throw new AxalError('UNSUPPORTED_CAPABILITY', 'the runtime cannot embed');
  const { vectors } = await adapter.embed(set.documents.map((d) => d.text), signal);
  if (vectors.length !== set.documents.length) throw new AxalError('OUTPUT_INVALID', 'a document has no vector');
  const norm = (v: readonly number[]): number => Math.hypot(...v) || 1;
  return async (query) => {
    const q = (await adapter.embed!([query], signal)).vectors[0]!;
    return set.documents.map((d, i) => ({ id: d.id, s: vectors[i]!.reduce((n, x, k) => n + x * (q[k] ?? 0), 0) / (norm(vectors[i]!) * norm(q)) })).sort((a, b) => b.s - a.s || (a.id < b.id ? -1 : 1)).map((d) => d.id);
  };
}
/** Reorders the best results of another ranking. It cannot find what that ranking missed. */
export function rerankTop(set: RetrievalSet, first: Rank, adapter: ModelAdapter, depth: number, signal: AbortSignal): Rank {
  return async (query) => {
    if (!adapter.rerank) throw new AxalError('UNSUPPORTED_CAPABILITY', 'the runtime cannot rerank');
    const ids = await first(query); const top = ids.slice(0, depth);
    const { scores } = await adapter.rerank(query, top.map((id) => set.documents.find((d) => d.id === id)!.text), signal);
    if (scores.length !== top.length) throw new AxalError('OUTPUT_INVALID', 'a document has no score');
    return [...top.map((id, i) => ({ id, s: scores[i]!, i })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.id), ...ids.slice(depth)];
  };
}

export type RetrievalScore = { name: string; queries: number; recallAt1: number; recallAt3: number; reciprocalRankPpm: number; otherWordsRecallAt3: number; latencyMs: number[]; results: { query: string; top: string[] }[] };
/** Counts, not percentages: this set is far too small for a percentage to mean anything. */
export async function scoreRetrieval(name: string, set: RetrievalSet, rank: Rank, monotonicMs: () => number): Promise<RetrievalScore> {
  const out: RetrievalScore = { name, queries: set.queries.length, recallAt1: 0, recallAt3: 0, reciprocalRankPpm: 0, otherWordsRecallAt3: 0, latencyMs: [], results: [] };
  let reciprocal = 0;
  for (const q of set.queries) {
    const t = monotonicMs();
    const ids = await rank(q.text);
    out.latencyMs.push(Math.round(monotonicMs() - t));
    const at = ids.findIndex((id) => q.relevant.includes(id)) + 1;
    if (at === 1) out.recallAt1 += 1;
    if (at >= 1 && at <= 3) { out.recallAt3 += 1; if (q.kind === 'other_words') out.otherWordsRecallAt3 += 1; }
    reciprocal += at ? 1 / at : 0;
    out.results.push({ query: sha256(q.text), top: ids.slice(0, 3) });
  }
  out.reciprocalRankPpm = Math.round((reciprocal * 1e6) / set.queries.length);
  return out;
}
export const retrievalSetDigest = (set: RetrievalSet = RETRIEVAL_SET) => digestOf(set);

export const RETRIEVAL_TIMEOUT_MS = 600_000;
export type RetrievalOptions = Pick<BenchOptions, 'subjects' | 'loaded' | 'machine' | 'authorization' | 'authority' | 'sample' | 'modelBytesAllowed' | 'mayRun' | 'ledger' | 'taskId' | 'monotonicMs' | 'clock'> & { seed: string; /** Needed with an approval, which covers the plan. */ plan?: BenchOptions['plan']; set?: RetrievalSet; timeoutMs?: number };
export type RetrievalResult = { modelId: string; status: 'run' | 'refused' | 'failed'; reason: string | null; score: RetrievalScore | null; costMicros: number | null };
/** Compares embedding and reranking models with lexical search under the same rules as the other benchmark. */
export async function runRetrieval(o: RetrievalOptions, signal: AbortSignal = new AbortController().signal) {
  requireCovered(o);
  const set = o.set ?? RETRIEVAL_SET;
  const startedAt = nowUtc(o.clock);
  const baseline = await scoreRetrieval('bm25', set, lexicalRank(set), o.monotonicMs);
  const results: RetrievalResult[] = [];
  for (const { entry, adapter } of o.subjects) {
    const stop = (status: 'refused' | 'failed', reason: string, costMicros: number | null = null): void => { results.push({ modelId: entry.id, status, reason, score: null, costMicros }); };
    if ((entry.locality === 'synthetic') !== (o.machine.origin === 'synthetic') || entry.locality === 'hosted') throw new AxalError('PLAN_INVALID', 'only local models of one origin can share a report');
    if (signal.aborted) { stop('refused', 'CANCELLED'); continue; }
    const withdrawn = o.authority?.refusal() ?? null;
    if (withdrawn) { stop('refused', withdrawn); continue; }
    let allowed = false;
    try { allowed = o.mayRun(entry) === true; } catch { /* An unavailable check refuses. */ }
    if (!allowed) { stop('refused', 'RIGHTS_MISSING'); continue; }
    const room = o.modelBytesAllowed({ build: false });
    if (room === null || entry.memory.peakBytes + residentBeside(o, entry) > room) { stop('refused', 'INSUFFICIENT_MEMORY'); continue; }
    const wallMs = o.timeoutMs ?? RETRIEVAL_TIMEOUT_MS;
    const energy = (ms: number): number => Math.ceil((entry.power.milliwatts * ms) / 3_600_000);
    let id: string;
    try {
      const { reservation } = o.ledger.reserve({ taskId: o.taskId, operation: 'bench.retrieval', idempotencyKey: digestOf([o.seed, 'retrieval', entry.id]), attempt: 1, inputDigest: digestOf(set), model: entry.id, payer: 'imputed', rateCard: entry.rateCard, ceiling: { hardware_ms: wallMs, energy_mwh: energy(wallMs) }, wallMs });
      o.ledger.start(reservation.id); id = reservation.id;
    } catch (error) { stop('refused', error instanceof AxalError ? error.code : 'BUDGET_UNAVAILABLE'); continue; }
    const began = o.monotonicMs();
    const timer = new AbortController(); const alarm = setTimeout(() => timer.abort(), wallMs);
    const limit = AbortSignal.any([signal, timer.signal]);
    let score: RetrievalScore | null = null; let reason: string | null = null;
    try {
      await closeOthers(o, adapter);
      checkIdentity(entry, await adapter.describe(limit));
      const rank = entry.capabilities.includes('embed') ? await embeddingRank(set, adapter, limit) : rerankTop(set, lexicalRank(set), adapter, 10, limit);
      const permitted = (): void => { const ended = o.authority?.refusal() ?? null; if (ended) throw new AxalError(ended, 'the approval ended during this model'); };
      const found = await scoreRetrieval(entry.id, set, async (q) => { permitted(); return rank(q); }, o.monotonicMs);
      permitted();
      score = found;
    } catch (error) { reason = signal.aborted ? 'CANCELLED' : timer.signal.aborted ? 'TIMEOUT' : error instanceof AxalError ? error.code : 'ADAPTER_PROTOCOL'; } finally { clearTimeout(alarm); }
    const ms = Math.max(1, Math.ceil(o.monotonicMs() - began));
    const { reservation: r } = o.ledger.settle(id, { usage: { hardware_ms: ms, energy_mwh: energy(ms) }, wallMs: ms, outcome: score ? 'succeeded' : reason === 'CANCELLED' ? 'cancelled' : 'failed', evidenceDigest: digestOf([score, reason]) });
    if (score) results.push({ modelId: entry.id, status: 'run', reason: null, score, costMicros: r.billedMicros }); else stop('failed', reason ?? 'ADAPTER_PROTOCOL', r.billedMicros);
  }
  const body = {
    schemaVersion: 'axal.retrieval-benchmark/1' as const, origin: o.machine.origin, hardwareProfile: o.machine.profile, authorization: o.authority ? 'verified' as const : o.authorization, verification: (o.authority?.reference ?? null) as Verification | null, startedAt, setDigest: retrievalSetDigest(set), models: o.subjects.map((s) => ({ entry: s.entry, digest: digestOf(s.entry) })), baseline, results,
    limitations: ['The set has only a few synthetic questions. It shows that a model works, not that it is better. Session 02 owns the real retrieval evaluation.', ...(o.machine.origin === 'synthetic' ? ['Every number comes from a scripted model.'] : [])],
  };
  return { ...body, digest: digestOf(body) };
}
export type RetrievalReport = Awaited<ReturnType<typeof runRetrieval>>;
/** Every model that was started, as the ledger must show it. */
export const paidRetrieval = (r: Pick<RetrievalReport, 'results'>): PaidRow[] => r.results.filter((x) => x.status !== 'refused').map((x) => ({ operation: 'bench.retrieval', model: x.modelId, evidence: digestOf([x.score, x.reason]), costMicros: x.costMicros }));
