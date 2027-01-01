import { RetrievalError } from './error.ts';
import { tokens } from './text.ts';

/** `local` is a literal type, so a hosted embedder does not fit this interface. */
export interface Embedder { readonly local: true; readonly model: string; readonly dims: number; embed(texts: string[]): Promise<Float32Array[]> }
/** Sees authorized candidates only, and can only reorder them. */
export interface Reranker { readonly local: true; readonly model: string; /** `signal` says that nobody waits for the result any more. */ score(query: string, texts: string[], signal?: AbortSignal): Promise<number[]> }

/**
 * Says how likely each passage is to answer the question, between 0 and 1. This is what a local model that understands meaning would do, and none is
 * approved today. It sees passages this reader may read, after the checks on names, drafts and age. It adds no text and lifts no refusal but `weak_evidence`.
 */
export interface Judge { readonly local: true; readonly model: string; /** The lowest value that may count as an answer. It comes from the measurement that qualified the model. */ readonly minSupport: number; support(question: string, passages: string[]): Promise<number[]> }

export class MalformedEmbedding extends RetrievalError {
  constructor() { super('embedder returned malformed vectors'); }
}

export function checkedEmbeddings(vectors: unknown, count: number, dims: number): Float32Array[] {
  if (!Number.isSafeInteger(dims) || dims < 1 || !Array.isArray(vectors) || vectors.length !== count) throw new MalformedEmbedding();
  for (const v of vectors) {
    if (!(v instanceof Float32Array) || v.length !== dims || v.some((x) => !Number.isFinite(x))) throw new MalformedEmbedding();
  }
  return vectors;
}

export async function embedQuery(embedder: Embedder, question: string): Promise<Float32Array> {
  if (embedder.local !== true) throw new RetrievalError('only a local embedder may see a question');
  return checkedEmbeddings(await embedder.embed([question]), 1, embedder.dims)[0]!;
}

/** Hashed character trigrams. Deterministic and offline: it catches spelling variants, not meaning. */
export class TrigramEmbedder implements Embedder {
  readonly local = true; readonly dims = 512; readonly model = 'trigram-hash/1';
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const v = new Float32Array(this.dims);
      for (const t of tokens(text)) for (let i = 0, s = `^${t}$`; i + 3 <= s.length; i++) {
        let h = 2166136261;
        for (let k = i; k < i + 3; k++) h = Math.imul(h ^ s.charCodeAt(k), 16777619) >>> 0;
        v[h % this.dims]! += h & 0x10000 ? 1 : -1;
      }
      return unit(v);
    });
  }
}
export function unit(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) { if (!Number.isFinite(x)) throw new RetrievalError('embedding holds a non-finite number'); n += x * x; }
  return n ? v.map((x) => x / Math.sqrt(n)) : v;
}
export const dot = (a: Float32Array, b: Float32Array): number => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!; return s; };

/** Share of the question's words that a passage holds. A stand-in that exercises the reranker path. It understands nothing. */
export class OverlapReranker implements Reranker {
  readonly local = true; readonly model = 'word-overlap/1';
  async score(query: string, texts: string[]): Promise<number[]> { const q = [...new Set(tokens(query))]; return texts.map((t) => { const have = new Set(tokens(t)); return q.filter((w) => have.has(w)).length / (q.length || 1); }); }
}
