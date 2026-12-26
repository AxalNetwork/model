import { sha256, type Sha256Digest } from './canonical.ts';
import { AxalError } from './errors.ts';

/** What produced an answer. A model id is never an identity and never carries authority. */
export type ModelIdentity = {
  adapterId: string;
  modelId: string;
  revision: string;
  weightsDigest: Sha256Digest | null;
  quantization: string | null;
  locality: 'local' | 'synthetic';
};
export type InferenceMessage = { role: 'system' | 'user' | 'assistant'; content: string };
export type InferenceRequest = {
  requestId: string;
  messages: readonly InferenceMessage[];
  maxOutputTokens: number;
  /** Thousandths, so the request has an exact digest. */
  temperatureMilli: number;
  seed: number;
};
export type InferenceResult = {
  requestId: string;
  text: string;
  finishReason: 'stop' | 'length';
  /** `measured` is false when a count is an estimate. */
  usage: { inputTokens: number; outputTokens: number; measured: boolean };
};

/**
 * Local inference. There is deliberately no hosted locality: a hosted comparator needs an approved
 * payload, destination and spend, and belongs to the gateway (issue #11), not to an adapter.
 */
export interface InferenceAdapter {
  describe(signal?: AbortSignal): Promise<ModelIdentity>;
  generate(request: InferenceRequest, signal?: AbortSignal): Promise<InferenceResult>;
  close(): Promise<void>;
}

/** Fixed answers keyed by the last message, for offline tests. An unscripted prompt is refused, never invented. */
export class SyntheticAdapter implements InferenceAdapter {
  readonly #answers: ReadonlyMap<string, string>;
  constructor(answers: Readonly<Record<string, string>>) { this.#answers = new Map(Object.entries(answers)); }
  describe(): Promise<ModelIdentity> {
    const weightsDigest = sha256(JSON.stringify([...this.#answers].sort()));
    return Promise.resolve({ adapterId: 'synthetic', modelId: 'synthetic-table', revision: '1', weightsDigest, quantization: null, locality: 'synthetic' });
  }
  // async, so a refusal is a rejection.
  async generate(request: InferenceRequest, signal?: AbortSignal): Promise<InferenceResult> {
    if (signal?.aborted) throw new AxalError('CANCELLED', 'inference was cancelled');
    const text = this.#answers.get(request.messages.at(-1)?.content ?? '');
    if (text === undefined) throw new AxalError('ADAPTER_UNAVAILABLE', 'no synthetic answer for this prompt');
    const words = (s: string): string[] => s.split(/\s+/).filter(Boolean);
    const output = words(text);
    const cut = output.length > request.maxOutputTokens;
    return {
      requestId: request.requestId,
      text: cut ? output.slice(0, request.maxOutputTokens).join(' ') : text,
      finishReason: cut ? 'length' : 'stop',
      usage: { inputTokens: request.messages.reduce((n, m) => n + words(m.content).length, 0), outputTokens: Math.min(output.length, request.maxOutputTokens), measured: false },
    };
  }
  close(): Promise<void> { return Promise.resolve(); }
}
