import { AxalError, isUtc, type Clock, type Sha256Digest } from '#shared';
import type { Sensitivity } from './contract.ts';
import type { InferenceGateway } from './gateway.ts';
import type { ModelRegistry } from './registry.ts';
import { gatewayEmbedder, gatewayReranker, type CallContext, type LocalEmbedder, type LocalReranker } from './retrieval.ts';

/** What the host approves: one registered model by its digest, for one use, up to one sensitivity, until a set time. */
export type ApprovedModel = { id: string; digest: Sha256Digest; use: 'embed' | 'rerank'; sensitivity: Sensitivity; expiresAt: string };
export type LocalModelOptions = {
  gateway: InferenceGateway; registry: ModelRegistry; approved: readonly ApprovedModel[]; context: CallContext; clock: Clock;
  /** The most texts and bytes in one call. More texts are embedded in several calls, each with its own reservation. */
  maxBatch?: number; maxBatchBytes?: number;
};
export const LOCAL_MODEL_CODES = ['MODEL_REF_INVALID', 'MODEL_NOT_APPROVED', 'MODEL_WITHDRAWN', 'MODEL_APPROVAL_EXPIRED', 'MODEL_LIST_INVALID', 'INPUT_TOO_LARGE'] as const;
type LocalModelCode = (typeof LOCAL_MODEL_CODES)[number];
const stop = (code: LocalModelCode, message: string): never => { throw new AxalError(code, message); };
const REF = /^([a-z0-9][a-z0-9._-]{0,119})@(sha256:[0-9a-f]{64})$/;

/**
 * The embedding and reranking models that a host allows. A caller names one as `id@sha256:…` and gets nothing
 * else: a path, a package, a URL or a bare name is refused, and nothing is imported, downloaded or started here.
 * Every call goes through the gateway, which checks permission, rights, qualification, memory, money and weights.
 */
export class LocalModels {
  readonly #o: LocalModelOptions;
  readonly #approved = new Map<string, ApprovedModel>();
  readonly #withdrawn = new Set<string>();
  constructor(options: LocalModelOptions) {
    this.#o = { ...options };
    for (const batch of [options.maxBatch ?? 1, options.maxBatchBytes ?? 1]) if (!Number.isSafeInteger(batch) || batch < 1) stop('MODEL_LIST_INVALID', 'a batch limit must be a positive whole number');
    for (const m of options.approved) {
      const found = options.registry.get(m.id);
      if (!found || found.digest !== m.digest) stop('MODEL_LIST_INVALID', 'an approved model is not registered with that digest');
      const { entry } = found!;
      if (entry.locality === 'hosted') stop('MODEL_LIST_INVALID', 'a hosted model cannot serve retrieval');
      if (m.use !== 'embed' && m.use !== 'rerank' || !entry.capabilities.includes(m.use)) stop('MODEL_LIST_INVALID', 'the model does not have that capability');
      if (typeof m.expiresAt !== 'string' || !isUtc(m.expiresAt)) stop('MODEL_LIST_INVALID', 'an approval has no valid end');
      const key = `${m.use} ${m.id}@${m.digest}`;
      if (this.#approved.has(key)) stop('MODEL_LIST_INVALID', 'a model is listed twice');
      this.#approved.set(key, Object.freeze({ ...m }));
    }
  }
  /** What a caller may choose from. */
  list(): { ref: string; use: 'embed' | 'rerank'; dims: number | null; synthetic: boolean }[] {
    return [...this.#approved].filter(([key]) => this.#ended(key) === null).map(([, m]) => {
      const { entry } = this.#o.registry.get(m.id)!;
      return { ref: `${m.id}@${m.digest}`, use: m.use, dims: m.use === 'embed' ? entry.embeddingDimensions : null, synthetic: entry.locality === 'synthetic' };
    });
  }
  /** Ends every use of this model, also by an embedder or reranker that was handed out before. */
  withdraw(ref: string): void {
    for (const use of ['embed', 'rerank'] as const) if (this.#approved.has(`${use} ${ref}`)) this.#withdrawn.add(`${use} ${ref}`);
  }
  embedder(ref: string): LocalEmbedder {
    const { key, model } = this.#find('embed', ref);
    const dims = this.#o.registry.get(model.id)!.entry.embeddingDimensions!;
    const inner = gatewayEmbedder(this.#o.gateway, { ...model, dims }, this.#o.context);
    return Object.freeze({
      local: true as const, model: inner.model, dims,
      embed: async (texts: string[]): Promise<Float32Array[]> => {
        const out: Float32Array[] = [];
        for (const batch of this.#batches(texts)) { this.#check(key); out.push(...await inner.embed(batch)); this.#check(key); }
        return out;
      },
    });
  }
  reranker(ref: string): LocalReranker {
    const { key, model } = this.#find('rerank', ref);
    const inner = gatewayReranker(this.#o.gateway, model, this.#o.context);
    return Object.freeze({
      local: true as const, model: inner.model,
      // Scores of one question are only comparable within one call, so a list that is too long is refused and not split.
      score: async (query: string, texts: string[]): Promise<number[]> => {
        this.#check(key);
        if (texts.length && this.#batches(texts).length > 1) stop('INPUT_TOO_LARGE', 'too many or too long passages for one ranking');
        const scores = await inner.score(query, texts);
        this.#check(key);
        return scores;
      },
    });
  }
  #find(use: 'embed' | 'rerank', ref: string): { key: string; model: ApprovedModel } {
    if (typeof ref !== 'string' || !REF.test(ref)) stop('MODEL_REF_INVALID', 'name a model as id@sha256:digest. Paths, packages and addresses are refused');
    const key = `${use} ${ref}`;
    const model = this.#approved.get(key);
    if (!model) return stop('MODEL_NOT_APPROVED', 'the host did not approve this model for this use');
    this.#check(key);
    return { key, model };
  }
  #ended(key: string): LocalModelCode | null {
    if (this.#withdrawn.has(key)) return 'MODEL_WITHDRAWN';
    return this.#o.clock.nowMs() >= Date.parse(this.#approved.get(key)!.expiresAt) ? 'MODEL_APPROVAL_EXPIRED' : null;
  }
  /** Asked before and after each call, so an answer that arrives after the end is not handed out either. */
  #check(key: string): void { const code = this.#ended(key); if (code) stop(code, 'the approval of this model ended'); }
  #batches(texts: readonly string[]): string[][] {
    const { maxBatch = 32, maxBatchBytes = 256 * 1024 } = this.#o;
    const out: string[][] = []; let size = 0;
    for (const text of texts) {
      const bytes = Buffer.byteLength(text);
      if (bytes > maxBatchBytes) stop('INPUT_TOO_LARGE', 'one text is longer than a whole call may be');
      if (!out.length || out.at(-1)!.length >= maxBatch || size + bytes > maxBatchBytes) { out.push([]); size = 0; }
      out.at(-1)!.push(text); size += bytes;
    }
    return out;
  }
}
