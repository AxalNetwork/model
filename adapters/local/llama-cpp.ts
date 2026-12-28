import { AxalError, sha256 } from '#shared';
import type { ChatRequest, ChatResult, Discovered, Message, OnText, ModelAdapter, RawUsage, RuntimeIdentity } from '../../src/inference/contract.ts';
import { count, json, stream, type Transport } from './http.ts';
import { hashWeights } from './weights.ts';

export type LlamaCppOptions = {
  transport: Transport;
  /** The GGUF file the server was started with. It is hashed here, because the server reports only its path. */
  weightFiles: readonly string[];
  mode: 'chat' | 'embedding' | 'reranking';
  monotonicMs?: () => number;
  /** See `ModelAdapter.residence`. */ residence?: string;
};

/** For a `llama-server` that somebody else started, for example with `--offline --host /run/axal/coder.sock`. */
export class LlamaCppAdapter implements ModelAdapter {
  readonly managed = false;
  readonly residence?: string;
  readonly streams = true;
  readonly #o: LlamaCppOptions;
  readonly #now: () => number;
  constructor(options: LlamaCppOptions) {
    this.#o = options;
    if (options.residence) this.residence = options.residence;
    this.#now = options.monotonicMs ?? (() => performance.now());
    // The gateway reads an absent method as an unsupported capability.
    if (options.mode !== 'chat') { delete this.chat; delete this.countTokens; }
    if (options.mode !== 'embedding') delete this.embed;
    if (options.mode !== 'reranking') delete this.rerank;
  }

  async describe(signal: AbortSignal): Promise<RuntimeIdentity> {
    const p = await json(this.#o.transport, { method: 'GET', path: '/props', signal });
    const first = this.#o.weightFiles[0] ?? '';
    // The server can load a different file with the same name. An operator must start it from this path.
    if (p?.model_path !== first) throw new AxalError('MODEL_MISMATCH', 'the server loaded another file');
    return {
      runtime: 'llama.cpp', runtimeVersion: String(p.build_info ?? ''), weightsDigest: await hashWeights(this.#o.weightFiles, signal),
      templateDigest: typeof p.chat_template === 'string' && p.chat_template ? sha256(p.chat_template) : null, contextTokens: count(p.default_generation_settings?.n_ctx), locality: 'local',
    };
  }

  /** The server reports only what it can read. The rest stays unknown. */
  async discover(signal: AbortSignal): Promise<Discovered> {
    const p = await json(this.#o.transport, { method: 'GET', path: '/props', signal });
    return typeof p?.modalities?.vision === 'boolean' ? { image_input: p.modalities.vision } : {};
  }
  /** The server answers 503 while it loads. */
  async ping(signal: AbortSignal): Promise<void> {
    const h = await json(this.#o.transport, { method: 'GET', path: '/health', signal });
    if (h?.status !== 'ok') throw new AxalError('ADAPTER_UNAVAILABLE', 'the server is not ready', { retryable: true });
  }

  countTokens? = async (messages: readonly Message[], signal: AbortSignal): Promise<number> => {
    const { prompt } = await json(this.#o.transport, { method: 'POST', path: '/apply-template', body: { messages }, signal });
    const { tokens } = await json(this.#o.transport, { method: 'POST', path: '/tokenize', body: { content: prompt, add_special: true, parse_special: true }, signal });
    if (!Array.isArray(tokens)) throw new AxalError('ADAPTER_PROTOCOL', 'invalid token list');
    return tokens.length;
  };

  chat? = async (r: ChatRequest, signal: AbortSignal, onText?: OnText): Promise<ChatResult> => {
    const last = r.messages.length - 1;
    const messages = r.messages.map((m, i) => (i === last && r.images.length ? { role: m.role, content: [{ type: 'text', text: m.content }, ...r.images.map((x) => ({ type: 'image_url', image_url: { url: `data:${x.mediaType};base64,${x.base64}` } }))] } : m));
    const body = {
      messages, max_tokens: r.maxOutputTokens, temperature: r.temperatureMilli / 1000, seed: r.seed, stream: true, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: r.reasoning },
      ...(r.jsonSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema: r.jsonSchema } } } : {}),
    };
    const began = this.#now();
    let text = ''; let finish: unknown = null; let usage: RawUsage = { inputTokens: null, cachedInputTokens: null, outputTokens: null }; let first: number | null = null;
    for await (const event of stream(this.#o.transport, { method: 'POST', path: '/v1/chat/completions', body, signal })) {
      if (event.error) throw new AxalError('ADAPTER_PROTOCOL', 'the runtime reported an error during generation');
      const choice = event.choices?.[0];
      const delta = choice?.delta;
      if (first === null && (delta?.content || delta?.reasoning_content)) first = Math.ceil(this.#now() - began);
      if (typeof delta?.content === 'string' && delta.content) { text += delta.content; onText?.(delta.content); }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (event.usage) usage = { inputTokens: count(event.usage.prompt_tokens), cachedInputTokens: count(event.usage.prompt_tokens_details?.cached_tokens), outputTokens: count(event.usage.completion_tokens) };
    }
    // A stream that ends without a reason was cut off.
    if (finish !== 'stop' && finish !== 'length') throw new AxalError('ADAPTER_PROTOCOL', 'the generation ended early');
    return { text, finishReason: finish, usage, timeToFirstTokenMs: first, peakMemoryBytes: null };
  };

  embed? = async (texts: readonly string[], signal: AbortSignal): Promise<{ vectors: number[][]; usage: RawUsage }> => {
    const r = await json(this.#o.transport, { method: 'POST', path: '/v1/embeddings', body: { input: texts, encoding_format: 'float' }, signal });
    const vectors = inOrder<number[]>(r?.data, texts.length, (d) => (Array.isArray(d.embedding) ? d.embedding : undefined));
    return { vectors, usage: { inputTokens: count(r.usage?.prompt_tokens), cachedInputTokens: null, outputTokens: null } };
  };

  rerank? = async (query: string, documents: readonly string[], signal: AbortSignal): Promise<{ scores: number[]; usage: RawUsage }> => {
    const r = await json(this.#o.transport, { method: 'POST', path: '/v1/rerank', body: { query, documents, top_n: documents.length }, signal });
    const scores = inOrder<number>(r?.results, documents.length, (d) => (typeof d.relevance_score === 'number' ? d.relevance_score : undefined));
    return { scores, usage: { inputTokens: count(r.usage?.prompt_tokens), cachedInputTokens: null, outputTokens: null } };
  };

  close(): Promise<void> { return Promise.resolve(); }
}

/** Puts `{ index, ... }` items back in input order. Each index must appear exactly once. */
export function inOrder<T>(items: unknown, length: number, read: (item: any) => T | undefined): T[] {
  const out = new Map<number, T>();
  for (const item of Array.isArray(items) ? items as any[] : []) {
    const value = read(item);
    if (value === undefined || !Number.isInteger(item.index) || item.index < 0 || item.index >= length || out.has(item.index)) throw new AxalError('ADAPTER_PROTOCOL', 'the runtime sent an unexpected item');
    out.set(item.index, value);
  }
  if (out.size !== length) throw new AxalError('ADAPTER_PROTOCOL', 'the runtime skipped an item');
  return Array.from({ length }, (_, i) => out.get(i)!);
}
