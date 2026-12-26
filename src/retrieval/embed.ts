import { RetrievalError } from './error.ts';
import { tokens } from './text.ts';

/** `local` is a literal type, so a hosted embedder does not fit this interface. */
export interface Embedder { readonly local: true; readonly model: string; readonly dims: number; embed(texts: string[]): Promise<Float32Array[]> }
/** Sees authorized candidates only, and can only reorder them. */
export interface Reranker { readonly local: true; readonly model: string; score(query: string, texts: string[]): Promise<number[]> }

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
