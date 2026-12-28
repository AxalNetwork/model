import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AxalError } from '@axalnetwork/engineering-contracts';
import type { InferenceAdapter, InferenceRequest, InferenceResult, ModelIdentity } from './inference.ts';

const WORKER = fileURLToPath(new URL('../../python/inference_worker.py', import.meta.url));
const MAX_LINE_BYTES = 8 * 1024 * 1024;

export type PythonAdapterOptions = {
  /** Path of the interpreter, normally one inside an isolated virtual environment. */
  python?: string;
  /** `synthetic`, or the path of a backend file (see python/inference_worker.py). */
  backend?: string;
  timeoutMs?: number;
  /** How long a killed worker may take to end. After that, `close` fails and no new worker starts. */
  exitMs?: number;
  /** Changes how the worker is started, for example inside a confinement. It gets the whole command and returns another one. */
  launch?: (command: readonly string[]) => readonly string[];
  /** Extra variables for the backend. Nothing else is inherited except PATH, HOME and the locale. */
  env?: Readonly<Record<string, string>>;
};
type Pending = { id: string; onText: ((piece: string) => void) | undefined; heard: number; resolve: (value: unknown) => void; reject: (error: Error) => void };

/**
 * Runs a local Python worker. One request at a time. The parent environment is not inherited, so
 * credentials do not leak in, and the Hugging Face offline variables are always set. This is not a
 * sandbox: the backend file is trusted code. A timeout or a cancellation kills the process.
 */
export class PythonAdapter implements InferenceAdapter {
  readonly #options: PythonAdapterOptions;
  #child: ChildProcessWithoutNullStreams | null = null;
  #pending: Pending | null = null;
  #buffer = '';
  #sequence = 0;
  #closed = false;
  #queue: Promise<unknown> = Promise.resolve();
  /** Workers that were told to end and have not ended. Their memory is still in use. */
  readonly #ending = new Set<Promise<void>>();

  constructor(options: PythonAdapterOptions = {}) { this.#options = options; }

  async describe(signal?: AbortSignal): Promise<ModelIdentity> {
    const r = await this.#call('describe', null, signal) as ModelIdentity;
    if (typeof r?.adapterId !== 'string' || typeof r.modelId !== 'string' || typeof r.revision !== 'string' || (r.locality !== 'local' && r.locality !== 'synthetic')) throw new AxalError('ADAPTER_PROTOCOL', 'invalid model identity');
    return r;
  }

  /** With `onText`, the pieces arrive while the worker generates. Together they have to be exactly the text of the result. */
  async generate(request: InferenceRequest, signal?: AbortSignal, onText?: (piece: string) => void): Promise<InferenceResult> {
    let heard = '';
    const r = await (onText ? this.#call('generate', { ...request, stream: true }, signal, (piece) => { heard += piece; onText(piece); }) : this.#call('generate', request, signal)) as InferenceResult;
    const count = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0;
    if (r?.requestId !== request.requestId || typeof r.text !== 'string' || (r.finishReason !== 'stop' && r.finishReason !== 'length') || !count(r.usage?.inputTokens) || !count(r.usage.outputTokens)) throw new AxalError('ADAPTER_PROTOCOL', 'invalid inference result');
    if (onText && heard !== r.text) throw new AxalError('ADAPTER_PROTOCOL', 'the pieces are not the text of the result');
    return r;
  }

  /**
   * Final. The running call and every waiting one end with CANCELLED, and no worker starts again. It resolves when the
   * process has ended, not when it was told to. It fails when the process does not end, and can then be called again.
   */
  async close(): Promise<void> { this.#closed = true; this.#stop(new AxalError('CANCELLED', 'the adapter was closed')); await this.#ended(); }

  async #ended(): Promise<void> {
    if (this.#ending.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AxalError('ADAPTER_UNAVAILABLE', 'the inference worker did not end', { retryable: true })), this.#options.exitMs ?? 10_000); });
    try { await Promise.race([Promise.all(this.#ending), late]); } finally { clearTimeout(timer); }
  }

  #call(method: string, params: unknown, signal?: AbortSignal, onText?: (piece: string) => void): Promise<unknown> {
    const next = this.#queue.then(async () => {
      // Two workers would hold two copies of the model.
      if (!this.#closed && !signal?.aborted) await this.#ended();
      return this.#send(method, params, signal, onText);
    });
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #send(method: string, params: unknown, signal?: AbortSignal, onText?: (piece: string) => void): Promise<unknown> {
    if (this.#closed) return Promise.reject(new AxalError('CANCELLED', 'the adapter was closed'));
    if (signal?.aborted) return Promise.reject(new AxalError('CANCELLED', 'inference was cancelled'));
    const child = this.#start();
    const id = String(++this.#sequence);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => this.#stop(new AxalError('CANCELLED', 'inference was cancelled'));
      const timer = setTimeout(() => this.#stop(new AxalError('TIMEOUT', 'the inference worker timed out', { retryable: true })), this.#options.timeoutMs ?? 120_000);
      const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); this.#pending = null; };
      this.#pending = { id, onText, heard: 0, resolve: (v) => { done(); resolve(v); }, reject: (e) => { done(); reject(e); } };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdin.write(`${JSON.stringify({ v: 1, id, method, params })}\n`);
    });
  }

  #start(): ChildProcessWithoutNullStreams {
    if (this.#child) return this.#child;
    const env: Record<string, string> = { ...this.#options.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1' };
    for (const name of ['PATH', 'HOME', 'LANG', 'LC_ALL']) { const value = process.env[name]; if (value !== undefined) env[name] = value; }
    const plain = [this.#options.python ?? 'python3', '-I', '-B', WORKER, '--backend', this.#options.backend ?? 'synthetic'], [program, ...args] = this.#options.launch?.(plain) ?? plain;
    const child = spawn(program!, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child = child;
    this.#buffer = '';
    // A replaced child can still emit; only the current one may settle a request.
    const lost = (message: string): void => { if (this.#child === child) this.#stop(new AxalError('ADAPTER_UNAVAILABLE', message, { retryable: true })); };
    child.on('error', () => lost('the inference worker could not start'));
    child.on('exit', () => lost('the inference worker exited'));
    child.stdin.on('error', () => lost('the inference worker closed its input'));
    child.stderr.resume();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { if (this.#child === child) this.#receive(chunk); });
    return child;
  }

  #receive(chunk: string): void {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_LINE_BYTES) return this.#stop(new AxalError('ADAPTER_PROTOCOL', 'the worker sent too much output'));
    for (let end = this.#buffer.indexOf('\n'); end >= 0; end = this.#buffer.indexOf('\n')) {
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 1);
      let message: { v?: unknown; id?: unknown; ok?: unknown; piece?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
      try { message = JSON.parse(line) as typeof message; } catch { return this.#stop(new AxalError('ADAPTER_PROTOCOL', 'the worker sent invalid JSON')); }
      const pending = this.#pending;
      if (!pending || message?.v !== 1 || message.id !== pending.id) return this.#stop(new AxalError('ADAPTER_PROTOCOL', 'the worker sent an unexpected message'));
      if (message.piece !== undefined) {
        if (typeof message.piece !== 'string' || !pending.onText) return this.#stop(new AxalError('ADAPTER_PROTOCOL', 'the worker sent an unexpected message'));
        if ((pending.heard += message.piece.length) > MAX_LINE_BYTES) return this.#stop(new AxalError('ADAPTER_PROTOCOL', 'the worker sent too much output'));
        // A reader that fails must not leave a model running for a call that nobody can finish.
        try { pending.onText(message.piece); } catch (e) { return this.#stop(e instanceof Error ? e : new Error('the reader failed')); }
        continue;
      }
      if (message.ok === true) pending.resolve(message.result);
      else pending.reject(new AxalError(typeof message.error?.code === 'string' ? message.error.code : 'ADAPTER_PROTOCOL', typeof message.error?.message === 'string' ? message.error.message : 'the worker failed'));
    }
  }

  #stop(error: Error): void {
    const child = this.#child;
    this.#child = null;
    this.#buffer = '';
    this.#pending?.reject(error);
    // Without a number, it never started.
    if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    const end = new Promise<void>((resolve) => { /* Not `exit`: with `launch`, the first process can end before the one that holds the model. */ child.once('close', () => resolve()); }).then(() => { this.#ending.delete(end); });
    this.#ending.add(end);
    child.kill('SIGKILL');
  }
}
