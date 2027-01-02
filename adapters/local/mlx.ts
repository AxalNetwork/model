import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { AxalError, PythonAdapter, type InferenceRequest, type InferenceResult } from '#shared';
import type { ChatRequest, ChatResult, Message, ModelAdapter, OnText, RuntimeIdentity } from '../../src/inference/contract.ts';
import { assertConfinement, confined, installationOf } from './confine.ts';
import { count } from './http.ts';
import { configDigestIn, hashWeights, safetensorsIn, templateDigestIn } from './weights.ts';

const BACKEND = fileURLToPath(new URL('./mlx_backend.py', import.meta.url));
export type MlxOptions = {
  /** A directory with weights that are already on this machine. A repository name is refused. */
  modelDirectory: string; contextTokens: number;
  /** The interpreter of a virtual environment with the pinned mlx-lm. */
  python?: string; backend?: string;
  /** How long the process may take to end. */ exitMs?: number;
  /** The process reaches no network and only its own files. Needs `python`. The first use tries to break out, and nothing starts if that works. */ confined?: boolean;
};
type Extra = { requestId: string; countOnly?: boolean; reasoning?: boolean };
type MlxResult = InferenceResult & { axal?: { afterFirstTokenMs?: unknown; peakMemoryBytes?: unknown; runtimeVersion?: unknown } };

/** The model, the interpreter with its packages, and the two files of this repository. Nothing can be written. */
const confine = (o: MlxOptions) => (command: readonly string[]): string[] => {
  const python = command[0]!, venv = dirname(dirname(python));
  return confined({ read: [o.modelDirectory, command[3]!, command[5]!, ...(existsSync(join(venv, 'pyvenv.cfg')) ? [venv] : []), ...installationOf(python)] }, command);
};

/**
 * MLX-LM in its own process, one request at a time. Closing it ends the process, and with it the memory of the
 * model. The next call after that loads the model again, but never beside a process that has not ended. MLX-LM
 * does not constrain output to a schema, so the gateway's validation is the only check. It offers text
 * only: no embeddings, reranking or images.
 */
export class MlxAdapter implements ModelAdapter {
  readonly managed = true;
  readonly streams = true;
  readonly #o: MlxOptions;
  #worker: PythonAdapter;
  #verified: Pick<RuntimeIdentity, 'weightsDigest' | 'configDigest' | 'templateDigest'> | null = null;
  /** Set while a process ends, and after one that did not end. */
  #ending: Promise<void> | null = null; #stuck = false;
  constructor(options: MlxOptions) {
    if (!isAbsolute(options.modelDirectory)) throw new AxalError('ADAPTER_UNAVAILABLE', 'give the absolute path of a local model directory. Nothing is downloaded');
    if (options.confined && !isAbsolute(options.python ?? '')) throw new AxalError('CONFINEMENT_INVALID', 'give the absolute path of the interpreter');
    this.#o = options;
    this.#worker = this.#fresh();
  }
  // The gateway owns the time limit. This one only catches a worker that nobody waits for.
  #fresh(): PythonAdapter { const o = this.#o; return new PythonAdapter({ backend: o.backend ?? BACKEND, timeoutMs: 3_600_000, ...(o.python ? { python: o.python } : {}), ...(o.exitMs ? { exitMs: o.exitMs } : {}), ...(o.confined ? { launch: confine(o) } : {}), env: { AXAL_MLX_MODEL: o.modelDirectory, AXAL_MLX_CONTEXT: String(o.contextTokens) } }); }
  async describe(signal: AbortSignal): Promise<RuntimeIdentity> {
    // Closed while the files are read: then this call ends too, and no model starts for it.
    const worker = this.#ready();
    worker.catch(() => undefined);
    // Hash first: weights that do not match must not be loaded and run.
    const initial = await this.#files(signal);
    const id = await (await worker).describe(signal);
    this.#verified = initial;
    return { runtime: 'mlx-lm', runtimeVersion: id.revision, contextTokens: this.#o.contextTokens, locality: 'local', ...initial };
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
  /** Ends the worker, its running call and all waiting ones, and resolves when the process is gone. A later call loads the model again. */
  close(): Promise<void> {
    if (this.#ending && !this.#stuck) return this.#ending;
    this.#stuck = false;
    this.#ending = this.#worker.close().then(() => { this.#worker = this.#fresh(); this.#ending = null; }, (error: unknown) => { this.#stuck = true; throw error; });
    return this.#ending;
  }
  /** The worker for a call that comes now. After a process that did not end, every call fails until another `close` succeeds. */
  #ready(): Promise<PythonAdapter> {
    const worker = this.#ending ? this.#ending.then(() => this.#worker) : Promise.resolve(this.#worker);
    if (!this.#o.confined) return worker;
    worker.catch(() => undefined);
    return assertConfinement().then(() => worker);
  }
  async #files(signal: AbortSignal) {
    const dir = this.#o.modelDirectory, configDigest = await configDigestIn(dir, signal);
    const weightsDigest = await hashWeights(safetensorsIn(dir), signal);
    return { weightsDigest, configDigest, templateDigest: templateDigestIn(dir) };
  }
  async #call(extra: Extra, messages: readonly Message[], maxOutputTokens: number, temperatureMilli: number, seed: number, signal: AbortSignal, onText?: OnText): Promise<MlxResult> {
    // The shared protocol passes unknown request fields through to the backend.
    const request: InferenceRequest & Extra = { ...extra, messages, maxOutputTokens, temperatureMilli, seed };
    const worker = await this.#ready(), pinned = this.#verified;
    if (pinned) {
      const current = await this.#files(signal);
      if (current.weightsDigest !== pinned.weightsDigest || current.configDigest !== pinned.configDigest || current.templateDigest !== pinned.templateDigest) throw new AxalError('MODEL_MISMATCH', 'model files changed after runtime verification');
    }
    signal.throwIfAborted();
    return worker.generate(request, signal, onText);
  }
}
