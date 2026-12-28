import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
import { AxalError, PythonAdapter, type InferenceRequest, type InferenceResult } from '#shared';
import type { ChatRequest, ChatResult, Message, ModelAdapter, OnText, RuntimeIdentity } from '../../src/inference/contract.ts';
import { count } from './http.ts';
import { configDigestIn, hashWeights, safetensorsIn, templateDigestIn } from './weights.ts';

const BACKEND = fileURLToPath(new URL('./mlx_backend.py', import.meta.url));
export type MlxOptions = {
  /** A directory with weights that are already on this machine. A repository name is refused. */
  modelDirectory: string; contextTokens: number;
  /** The interpreter of a virtual environment with the pinned mlx-lm. */
  python?: string; backend?: string;
};
type Extra = { requestId: string; countOnly?: boolean; reasoning?: boolean };
type MlxResult = InferenceResult & { axal?: { afterFirstTokenMs?: unknown; peakMemoryBytes?: unknown; runtimeVersion?: unknown } };

/**
 * MLX-LM in its own process, one request at a time. Closing it frees the memory of the model. MLX-LM
 * does not constrain output to a schema, so the gateway's validation is the only check. It offers text
 * only: no embeddings, reranking or images.
 */
export class MlxAdapter implements ModelAdapter {
  readonly managed = true;
  readonly streams = true;
  readonly #o: MlxOptions;
  #worker: PythonAdapter;
  constructor(options: MlxOptions) {
    if (!isAbsolute(options.modelDirectory)) throw new AxalError('ADAPTER_UNAVAILABLE', 'give the absolute path of a local model directory. Nothing is downloaded');
    this.#o = options;
    this.#worker = this.#fresh();
  }
  #fresh(): PythonAdapter {
    const options = this.#o;
    // The gateway owns the time limit. This one only catches a worker that nobody waits for.
    return new PythonAdapter({ backend: options.backend ?? BACKEND, timeoutMs: 3_600_000, ...(options.python ? { python: options.python } : {}), env: { AXAL_MLX_MODEL: options.modelDirectory, AXAL_MLX_CONTEXT: String(options.contextTokens) } });
  }
  async describe(signal: AbortSignal): Promise<RuntimeIdentity> {
    // Closed while the files are read: then this call ends too, and no model starts for it.
    const dir = this.#o.modelDirectory, worker = this.#worker;
    let files: string[];
    try { files = safetensorsIn(dir); } catch { throw new AxalError('ADAPTER_UNAVAILABLE', 'the model directory is missing. Nothing is downloaded'); }
    // Hash first: weights that do not match must not be loaded and run.
    const weightsDigest = await hashWeights(files, signal);
    const configDigest = await configDigestIn(dir, signal);
    const id = await worker.describe(signal);
    return { runtime: 'mlx-lm', runtimeVersion: id.revision, weightsDigest, templateDigest: templateDigestIn(dir), contextTokens: this.#o.contextTokens, locality: 'local', configDigest };
  }
  async countTokens(messages: readonly Message[], signal: AbortSignal): Promise<number> {
    const r = await this.#call({ requestId: 'count', countOnly: true }, messages, 1, 0, 0, signal);
    return r.usage.inputTokens;
  }
  async chat(r: ChatRequest, signal: AbortSignal, onText?: OnText): Promise<ChatResult> {
    if (r.images.length) throw new AxalError('UNSUPPORTED_CAPABILITY', 'this runtime does not read images');
    const began = performance.now();
    const x = await this.#call({ requestId: r.requestId, reasoning: r.reasoning }, r.messages, r.maxOutputTokens, r.temperatureMilli, r.seed, signal, onText);
    const totalMs = Math.round(performance.now() - began);
    // The worker answers one call at a time and sees only its own work. The caller also waits for the call before.
    const after = count(x.axal?.afterFirstTokenMs);
    const known = x.usage.measured === true;
    return { text: x.text, finishReason: x.finishReason, usage: { inputTokens: known ? x.usage.inputTokens : null, cachedInputTokens: known ? 0 : null, outputTokens: known ? x.usage.outputTokens : null }, timeToFirstTokenMs: after === null || after > totalMs ? null : totalMs - after, peakMemoryBytes: count(x.axal?.peakMemoryBytes) };
  }
  /** Ends the worker, its running call and all waiting ones. A later call loads the model again. */
  close(): Promise<void> { const ended = this.#worker; this.#worker = this.#fresh(); return ended.close(); }
  #call(extra: Extra, messages: readonly Message[], maxOutputTokens: number, temperatureMilli: number, seed: number, signal: AbortSignal, onText?: OnText): Promise<MlxResult> {
    // The shared protocol passes unknown request fields through to the backend.
    const request: InferenceRequest & Extra = { ...extra, messages, maxOutputTokens, temperatureMilli, seed };
    return this.#worker.generate(request, signal, onText);
  }
}
