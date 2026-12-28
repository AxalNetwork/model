import { AxalError, digestOf, type Sha256Digest } from '#shared';
import type { ChatRequest, ChatResult, Discovered, Message, OnText, ModelAdapter, RawUsage, RuntimeIdentity } from './contract.ts';
import type { ModelEntry } from './registry.ts';

export type SyntheticReply = string | { text: string; finishReason?: 'stop' | 'length'; usage?: Partial<RawUsage> } | { fail: string } | { hang: true; ignoreAbort?: boolean };
type Pinned = Pick<ModelEntry, 'weightsDigest' | 'templateDigest' | 'configDigest' | 'contextTokens' | 'embeddingDimensions' | 'locality' | 'runtime'>;
const words = (s: string): number => s.split(/\s+/).filter(Boolean).length;
const once = <T>(signal: AbortSignal): Promise<T> => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new AxalError('CANCELLED', 'cancelled')), { once: true }));

/** A scripted model for tests and dry runs. Its results say nothing about any real model. */
export class SyntheticModel implements ModelAdapter {
  readonly managed: boolean;
  readonly residence?: string;
  readonly streams = true;
  readonly #reply: (r: ChatRequest) => SyntheticReply;
  readonly #identity: Partial<RuntimeIdentity>;
  readonly #entry: Pinned;
  discover?: () => Promise<Discovered>;
  ping?: () => Promise<void>;
  calls = 0;
  closed = 0;
  constructor(entry: Pinned, reply: (r: ChatRequest) => SyntheticReply, options: { managed?: boolean; identity?: Partial<RuntimeIdentity>; discovered?: Discovered; ping?: () => Promise<void>; residence?: string } = {}) {
    if (options.residence) this.residence = options.residence;
    if (options.ping) this.ping = options.ping;
    if (options.discovered) this.discover = () => Promise.resolve(options.discovered!);
    this.#entry = entry; this.#reply = reply; this.managed = options.managed ?? true; this.#identity = options.identity ?? {};
  }
  describe(): Promise<RuntimeIdentity> {
    const e = this.#entry;
    return Promise.resolve({ runtime: e.runtime.name, runtimeVersion: e.runtime.version, weightsDigest: e.weightsDigest, templateDigest: e.templateDigest, contextTokens: e.contextTokens, locality: e.locality, ...(e.configDigest ? { configDigest: e.configDigest } : {}), ...this.#identity });
  }
  countTokens(messages: readonly Message[]): Promise<number> { return Promise.resolve(messages.reduce((n, m) => n + words(m.content), 0)); }
  async chat(r: ChatRequest, signal: AbortSignal, onText?: OnText): Promise<ChatResult> {
    this.calls += 1;
    const reply = this.#reply(r);
    if (typeof reply === 'object' && 'hang' in reply) return reply.ignoreAbort ? new Promise(() => {}) : once(signal);
    if (typeof reply === 'object' && 'fail' in reply) throw new AxalError(reply.fail, 'scripted failure', { retryable: true });
    const full = typeof reply === 'string' ? { text: reply } : reply;
    if (onText) for (const piece of full.text.match(/\S+\s*|\s+/g) ?? []) onText(piece);
    const usage = { inputTokens: await this.countTokens(r.messages), cachedInputTokens: 0, outputTokens: words(full.text), ...('usage' in full ? full.usage : {}) };
    return { text: full.text, finishReason: ('finishReason' in full ? full.finishReason : undefined) ?? 'stop', usage, timeToFirstTokenMs: 0, peakMemoryBytes: null };
  }
  embed(texts: readonly string[]): Promise<{ vectors: number[][]; usage: RawUsage }> {
    this.calls += 1;
    const n = this.#entry.embeddingDimensions ?? 4;
    const vector = (t: string): number[] => { const h = digestOf(t); return Array.from({ length: n }, (_, i) => (Number.parseInt(h.slice(7 + (i % 60), 9 + (i % 60)), 16) + 1) / 256); };
    return Promise.resolve({ vectors: texts.map(vector), usage: { inputTokens: texts.reduce((a, t) => a + words(t), 0), cachedInputTokens: 0, outputTokens: null } });
  }
  /** Counts shared words. */
  rerank(query: string, documents: readonly string[]): Promise<{ scores: number[]; usage: RawUsage }> {
    this.calls += 1;
    const wanted = new Set(query.toLowerCase().split(/\W+/).filter(Boolean));
    return Promise.resolve({ scores: documents.map((d) => d.toLowerCase().split(/\W+/).filter((w) => wanted.has(w)).length), usage: { inputTokens: documents.reduce((n, d) => n + words(d) + words(query), 0), cachedInputTokens: 0, outputTokens: null } });
  }
  close(): Promise<void> { this.closed += 1; return Promise.resolve(); }
}
export const syntheticDigest = (name: string): Sha256Digest => digestOf(['synthetic model', name]);
