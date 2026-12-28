import { AxalError, sha256 } from '#shared';
import type { ChatRequest, ChatResult, Discovered, ModelAdapter, OnText, RawUsage, RuntimeIdentity } from '../../src/inference/contract.ts';
import { count, json, stream, type Transport } from './http.ts';

export type OllamaOptions = { transport: Transport; model: string; contextTokens: number; mode: 'chat' | 'embedding'; monotonicMs?: () => number; /** See `ModelAdapter.residence`. */ residence?: string };

/** Ollama reads control tokens inside a message, and it has no tokenizer to ask. These are the forms that chat models use. */
const CONTROL = /<[|｜][^<>\s]{1,60}[|｜]>|<\/?s>|\[\/?INST\]|<(?:start|end)_of_turn>|<\/?(?:bos|eos)>/;

/**
 * For a local Ollama server. Ollama can forward some models to its cloud, so a model with a remote host
 * is refused before and after each call. Ollama has no rerank API and no token counter. Its identity is
 * the manifest digest, which covers weights, template and parameters.
 */
export class OllamaAdapter implements ModelAdapter {
  readonly managed = false;
  readonly residence?: string;
  readonly streams = true;
  readonly #o: OllamaOptions;
  readonly #now: () => number;
  constructor(options: OllamaOptions) {
    this.#o = options;
    if (options.residence) this.residence = options.residence;
    this.#now = options.monotonicMs ?? (() => performance.now());
    if (options.mode === 'chat') delete this.embed; else delete this.chat;
  }
  async describe(signal: AbortSignal): Promise<RuntimeIdentity> {
    const { transport, model, contextTokens } = this.#o;
    const { version } = await json(transport, { method: 'GET', path: '/api/version', signal });
    const { models } = await json(transport, { method: 'GET', path: '/api/tags', signal });
    const found = (Array.isArray(models) ? models as any[] : []).find((m) => m.name === model);
    if (!found) throw new AxalError('ADAPTER_UNAVAILABLE', 'the model is not installed. Nothing is downloaded');
    const info = await json(transport, { method: 'POST', path: '/api/show', body: { model }, signal });
    this.#refuseRemote(found); this.#refuseRemote(info);
    if (/[:-]cloud$/.test(model)) throw new AxalError('NETWORK_DISABLED', 'the model runs on a remote host');
    const digest = String(found.digest ?? '').replace(/^sha256:/, '');
    return { runtime: 'ollama', runtimeVersion: String(version ?? ''), weightsDigest: /^[0-9a-f]{64}$/.test(digest) ? `sha256:${digest}` : null, templateDigest: typeof info.template === 'string' && info.template ? sha256(info.template) : null, contextTokens, locality: 'local' };
  }
  /** Older servers do not list capabilities. Then all of them are unknown. */
  async discover(signal: AbortSignal): Promise<Discovered> {
    const info = await json(this.#o.transport, { method: 'POST', path: '/api/show', body: { model: this.#o.model }, signal });
    this.#refuseRemote(info);
    if (!Array.isArray(info?.capabilities)) return {};
    const has = (name: string): boolean => (info.capabilities as unknown[]).includes(name);
    // Tool proposals are plain text that must match a schema here, so they do not need `tools`.
    return { generate: has('completion'), tool_proposal: has('completion'), reason: has('completion') && has('thinking'), image_input: has('vision'), embed: has('embedding'), rerank: false };
  }
  async ping(signal: AbortSignal): Promise<void> { await json(this.#o.transport, { method: 'GET', path: '/api/version', signal }); }
  chat? = async (r: ChatRequest, signal: AbortSignal, onText?: OnText): Promise<ChatResult> => {
    if (r.messages.some((m) => CONTROL.test(m.content))) throw new AxalError('CONTROL_TOKEN', 'a message holds a control token of a chat model');
    const last = r.messages.length - 1;
    const body = {
      model: this.#o.model, messages: r.messages.map((m, i) => (i === last && r.images.length ? { ...m, images: r.images.map((x) => x.base64) } : m)), stream: true, think: r.reasoning,
      // Without these a long prompt loses its middle or its rules, and the answer looks normal.
      truncate: false, shift: false,
      options: { num_ctx: this.#o.contextTokens, num_predict: r.maxOutputTokens, temperature: r.temperatureMilli / 1000, seed: r.seed }, ...(r.jsonSchema ? { format: r.jsonSchema } : {}),
    };
    const began = this.#now();
    let text = ''; let first: number | null = null; let end: any = null;
    for await (const event of stream(this.#o.transport, { method: 'POST', path: '/api/chat', body, signal })) {
      this.#refuseRemote(event);
      if (event.error) throw new AxalError('ADAPTER_PROTOCOL', 'the runtime reported an error during generation');
      if (first === null && (event.message?.content || event.message?.thinking)) first = Math.ceil(this.#now() - began);
      if (typeof event.message?.content === 'string' && event.message.content) { text += event.message.content; onText?.(event.message.content); }
      if (event.done === true) end = event;
    }
    if (end === null || (end.done_reason !== 'stop' && end.done_reason !== 'length')) throw new AxalError('ADAPTER_PROTOCOL', 'the generation ended early');
    // Ollama does not say how many prompt tokens came from its cache.
    return { text, finishReason: end.done_reason, usage: { inputTokens: count(end.prompt_eval_count), cachedInputTokens: null, outputTokens: count(end.eval_count) }, timeToFirstTokenMs: first, peakMemoryBytes: null };
  };
  embed? = async (texts: readonly string[], signal: AbortSignal): Promise<{ vectors: number[][]; usage: RawUsage }> => {
    // truncate: false makes an oversized text an error instead of a silent cut.
    const r = await json(this.#o.transport, { method: 'POST', path: '/api/embed', body: { model: this.#o.model, input: texts, truncate: false, options: { num_ctx: this.#o.contextTokens } }, signal });
    this.#refuseRemote(r);
    if (!Array.isArray(r.embeddings) || !(r.embeddings as unknown[]).every(Array.isArray)) throw new AxalError('ADAPTER_PROTOCOL', 'invalid embeddings');
    return { vectors: r.embeddings, usage: { inputTokens: count(r.prompt_eval_count), cachedInputTokens: null, outputTokens: null } };
  };
  close(): Promise<void> { return Promise.resolve(); }
  #refuseRemote(value: any): void { if (value?.remote_host || value?.remote_model) throw new AxalError('NETWORK_DISABLED', 'the model runs on a remote host'); }
}
