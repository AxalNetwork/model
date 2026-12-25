import { AxalError, sha256, type Sha256Digest } from '#shared';
import type { EvidenceSource, GatewayRequest, InferenceGateway } from './gateway.ts';
import type { Sensitivity } from './contract.ts';

/** The `Embedder` and `Reranker` that Session 02's retrieval (#9) accepts. */
export type LocalEmbedder = { readonly local: true; readonly model: string; readonly dims: number; embed(texts: string[]): Promise<Float32Array[]> };
export type LocalReranker = { readonly local: true; readonly model: string; score(query: string, texts: string[]): Promise<number[]> };

/** Supplies everything about one call except the capability and the input: ids, task, limits and proof. */
export type CallContext = () => Omit<GatewayRequest, 'capability' | 'taskClass' | 'sensitivity' | 'input' | 'allowHosted'>;
export type RetrievalModel = { id: string; digest: Sha256Digest; sensitivity: Sensitivity };

async function call(gateway: InferenceGateway, model: RetrievalModel, request: GatewayRequest) {
  const result = await gateway.run(request);
  if (result.status !== 'completed') throw new AxalError(result.code, result.message, { retryable: result.retryable });
  // Vectors of two models are not comparable, so a different route is an error and not a fallback.
  if (result.modelId !== model.id || result.modelDigest !== model.digest) throw new AxalError('MODEL_MISMATCH', 'the gateway chose another model than the index uses');
  return result.output;
}

/** The name includes the model digest, so new weights or settings never reuse old vectors. */
export function gatewayEmbedder(gateway: InferenceGateway, model: RetrievalModel & { dims: number }, context: CallContext): LocalEmbedder {
  return {
    local: true, model: `${model.id}@${model.digest}`, dims: model.dims,
    async embed(texts) {
      if (texts.length === 0) return [];
      const output = await call(gateway, model, { ...context(), capability: 'embed', taskClass: 'embedding', sensitivity: model.sensitivity, input: { kind: 'embed', texts } });
      if (output.kind !== 'embeddings') throw new AxalError('OUTPUT_INVALID', 'no embeddings came back');
      return output.vectors.map((v) => Float32Array.from(v));
    },
  };
}
export function gatewayReranker(gateway: InferenceGateway, model: RetrievalModel, context: CallContext): LocalReranker {
  return {
    local: true, model: `${model.id}@${model.digest}`,
    async score(query, texts) {
      if (texts.length === 0) return [];
      const output = await call(gateway, model, { ...context(), capability: 'rerank', taskClass: 'reranking', sensitivity: model.sensitivity, input: { kind: 'rerank', query, documents: texts } });
      if (output.kind !== 'ranking') throw new AxalError('OUTPUT_INVALID', 'no ranking came back');
      return output.scores;
    },
  };
}

/** One passage that Session 02's store returned after checking rights, revocation and content again. */
export type StoredPassage = { chunkId: string; text: string; digest: string };

/**
 * Reads passages from the store at the moment of use, so a revoked one is missing and the request is
 * refused. `read` is `(id) => store.recheck(id, filter())`.
 */
export function storeEvidence(o: { read: (chunkId: string, scope: { taskId: string }) => StoredPassage | null; sensitivityOf: (p: StoredPassage) => Sensitivity }): EvidenceSource {
  return {
    async fetch(ids, scope) {
      return ids.flatMap((id) => {
        const p = o.read(id, scope);
        if (!p) return [];
        if (p.chunkId !== id || p.digest.replace(/^sha256:/, '') !== sha256(p.text).slice(7)) throw new AxalError('EVIDENCE_REFUSED', `${id} does not match its digest`);
        return [{ id, text: p.text, contentDigest: sha256(p.text), rights: 'permitted' as const, evidenceState: 'observed', sensitivity: o.sensitivityOf(p) }];
      });
    },
  };
}
