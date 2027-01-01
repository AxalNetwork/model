import { gatewayEmbedder, gatewayReranker, type CallContext, type InferenceGateway, type Sensitivity } from '../inference/index.ts';
import { sha256, utcMs } from '../intake/index.ts';
import type { Embedder, Judge, Reranker } from './embed.ts';
import { RetrievalError } from './error.ts';

/**
 * Which local models may rank passages. The list is data that the host keeps and approves. It names a driver that is
 * part of this program, a model and its digest. It holds no path, no address and no code, so a caller can choose
 * among approved models and can never bring one along.
 */
export type AdapterEntry = {
  name: string; kind: 'embedder' | 'reranker' | 'judge'; driver: string; model: string; digest: `sha256:${string}`; /** Only for an embedder. */ dims?: number;
  /** Only for a judge: the lowest value that counts as an answer, and the digest of the report that measured it on questions the model had not seen. */ minSupport?: number; qualification?: `sha256:${string}`;
  approvedBy: string; approvedAt: string; expiresAt: string;
};
export type AdapterRegistry = { schemaVersion: 'retrieval-adapters/1'; adapters: AdapterEntry[] };
export type Adapters = { embedder?: Embedder; reranker?: Reranker; judge?: Judge };
/** Turns an approved entry into a running adapter, and says which weights are really behind it. */
export type Driver = (e: Readonly<AdapterEntry>) => { adapter: Embedder | Reranker | Judge; digest: string };

const DIGEST = /^sha256:[0-9a-f]{64}$/, NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FIELDS = ['name', 'kind', 'driver', 'model', 'digest', 'dims', 'minSupport', 'qualification', 'approvedBy', 'approvedAt', 'expiresAt'];
const refuse = (why: string): never => { throw new RetrievalError(`adapter registry: ${why}`); };

/** `pin` is the digest of the whole list. The host sets it apart from the file, so an edited file is refused. */
export function readRegistry(bytes: Uint8Array, pin: string): AdapterRegistry {
  if (!DIGEST.test(pin)) refuse('the host has not pinned a digest');
  if (sha256(bytes) !== pin) refuse('the file is not the one the host approved');
  let r: AdapterRegistry;
  try { r = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return refuse('not valid JSON'); }
  if (r?.schemaVersion !== 'retrieval-adapters/1' || !Array.isArray(r.adapters)) refuse('unknown version');
  const names = new Set<string>();
  for (const e of r.adapters) {
    if (!e || typeof e !== 'object' || Object.keys(e).some((k) => !FIELDS.includes(k))) refuse('an entry has an unknown field');
    if (!NAME.test(e.name ?? '') || !NAME.test(e.driver ?? '') || names.has(e.name)) refuse('a name is missing, repeated or not a plain word');
    if (!['embedder', 'reranker', 'judge'].includes(e.kind) || typeof e.model !== 'string' || !e.model || !DIGEST.test(e.digest ?? '')) refuse('an entry names no kind, model or digest');
    if (e.kind === 'embedder' && !(Number.isInteger(e.dims) && e.dims! > 0)) refuse('an embedder states no vector size');
    // A judge can turn a refusal into an answer, so it needs a measured limit and the report behind it.
    if (e.kind === 'judge' ? !(typeof e.minSupport === 'number' && e.minSupport > 0.5 && e.minSupport <= 1 && DIGEST.test(e.qualification ?? '')) : e.minSupport !== undefined || e.qualification !== undefined) refuse('only a judge has a measured limit, and it must have one');
    if (typeof e.approvedBy !== 'string' || !e.approvedBy.trim()) refuse('nobody approved an entry');
    try { if (utcMs(e.expiresAt) <= utcMs(e.approvedAt)) refuse('an approval ends before it starts'); } catch { refuse('an approval has no valid time'); }
    names.add(e.name);
  }
  return r;
}

/**
 * Opens the named adapters, at most one of each kind. Anything that is not exactly as approved is refused before use. The
 * approval is checked again before and after every call, so an adapter that was handed out stops when its approval ends.
 */
export function openAdapters(registry: AdapterRegistry, names: readonly string[], drivers: Readonly<Record<string, Driver>>, now: () => string): Adapters {
  const out: Adapters = {};
  for (const name of names) {
    const e = registry.adapters.find((x) => x.name === name);
    if (!e) return refuse('no approved adapter has this name');
    const from = utcMs(e.approvedAt), until = utcMs(e.expiresAt);
    const inForce = () => { const t = utcMs(now()); if (!(t >= from && t < until)) refuse('the approval is not in force'); };
    const guarded = async <T>(call: () => Promise<T>): Promise<T> => { inForce(); const r = await call(); inForce(); return r; };
    /** Vectors and kept answers are filed under this name, so other weights behind the same name must not meet them. */
    const named = (model: string) => (model.includes(e.digest) ? model : `${model}@${e.digest}`);
    inForce();
    if (!Object.hasOwn(drivers, e.driver)) refuse('this program has no such driver');
    if (out[e.kind]) refuse('two adapters of one kind were asked for');
    const { adapter, digest } = drivers[e.driver]!(Object.freeze({ ...e }));
    if (adapter.local !== true) refuse('the adapter is not local');
    if (digest !== e.digest) refuse('the model has another digest than the approved one');
    if (e.kind === 'embedder') { const a = adapter as Embedder; if (typeof a.embed !== 'function' || a.dims !== e.dims) refuse('the adapter is not the approved embedder'); out.embedder = { local: true, model: `${named(a.model)}@${a.dims}d`, dims: a.dims, embed: (texts) => guarded(() => a.embed(texts)) }; }
    else if (e.kind === 'judge') { const a = adapter as Judge; if (typeof a.support !== 'function') refuse('the adapter is not a judge'); out.judge = { local: true, model: named(a.model), minSupport: e.minSupport!, support: (question, passages) => guarded(() => a.support(question, passages)) }; }
    else { const a = adapter as Reranker; if (typeof a.score !== 'function') refuse('the adapter is not a reranker'); out.reranker = { local: true, model: named(a.model), score: (query, texts, signal) => guarded(() => a.score(query, texts, signal)) }; }
  }
  return out;
}

/**
 * The driver for models that run behind Session 06's gateway. The gateway checks the weights when it loads them, and
 * both adapters refuse a result whose model or digest differs, so the approved digest holds for every single call.
 */
export const gatewayDriver = (gateway: InferenceGateway, sensitivity: Sensitivity, context: CallContext): Driver => (e) => {
  if (e.kind === 'judge') return refuse('the gateway offers no judge');
  const model = { id: e.model, digest: e.digest, sensitivity };
  return { adapter: e.kind === 'embedder' ? gatewayEmbedder(gateway, { ...model, dims: e.dims! }, context) : gatewayReranker(gateway, model, context), digest: e.digest };
};

/** What `LocalModels` of `src/inference` (pull request 77) offers. It enforces its own approval at each call and can withdraw a model. */
export type ModelShelf = { embedder(ref: string): Embedder; reranker(ref: string): Reranker };
/** The driver for that shelf. A model has to be approved in both lists, under the same digest. */
export const localModelsDriver = (models: ModelShelf): Driver => (e) => {
  if (e.kind === 'judge') return refuse('the shelf offers no judge');
  const ref = `${e.model}@${e.digest}`;
  return { adapter: e.kind === 'embedder' ? models.embedder(ref) : models.reranker(ref), digest: e.digest };
};
