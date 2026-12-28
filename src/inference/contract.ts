import type { Sha256Digest } from '#shared';

export const CAPABILITIES = ['generate', 'reason', 'tool_proposal', 'embed', 'rerank', 'image_input'] as const;
export type Capability = (typeof CAPABILITIES)[number];
export const TASK_CLASSES = ['triage', 'extraction', 'planning', 'code_change', 'code_review', 'embedding', 'reranking', 'ui_image'] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];
/** From least to most restricted. `restricted` never reaches a model through this gateway. */
export const SENSITIVITIES = ['public', 'internal', 'confidential', 'restricted'] as const;
export type Sensitivity = (typeof SENSITIVITIES)[number];
export type RuntimeName = 'mlx-lm' | 'llama.cpp' | 'ollama' | 'synthetic' | 'hosted';

export type Message = { role: 'system' | 'user' | 'assistant'; content: string };
/** An image that somebody already sanitized. The receipt digest says which run did it. */
export type SanitizedImage = { mediaType: 'image/png' | 'image/jpeg'; base64: string; digest: Sha256Digest; sanitizationReceipt: Sha256Digest };
export type ChatRequest = {
  requestId: string; messages: readonly Message[]; images: readonly SanitizedImage[]; maxOutputTokens: number; temperatureMilli: number; seed: number;
  reasoning: boolean;
  /** The runtime constrains output to this schema when it can. The gateway validates it either way. */
  jsonSchema: object | null;
};
/** Null means that the runtime did not report it. */
export type RawUsage = { inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null };
export type ChatResult = { text: string; finishReason: 'stop' | 'length'; usage: RawUsage; timeToFirstTokenMs: number | null; peakMemoryBytes: number | null };

/** What is actually loaded. A field that the runtime cannot prove is null, and the gateway refuses it. */
export type RuntimeIdentity = {
  runtime: RuntimeName; runtimeVersion: string; weightsDigest: Sha256Digest | null; templateDigest: Sha256Digest | null;
  contextTokens: number | null; locality: 'local' | 'synthetic' | 'hosted';
  /** Every other file that shapes the answer, such as the tokenizer. Absent when the runtime keeps all of it in the weight file. */ configDigest?: Sha256Digest | null;
};

/** What a runtime says about the loaded model. A capability that it does not mention is unknown, not absent. */
export type Discovered = Partial<Record<Capability, boolean>>;
/** Gets each new piece of the answer. The text is provisional until the call returns. */
export type OnText = (piece: string) => void;

/** A runtime that serves one model. An absent method is an unsupported capability. */
export interface ModelAdapter {
  /** True when `close` frees the memory of the model, so the gateway may evict it. */
  readonly managed: boolean;
  /** Names the runtime of an operator, the same in every process: two adapters with one name use the same memory. */
  readonly residence?: string;
  describe(signal: AbortSignal): Promise<RuntimeIdentity>;
  /** Exact prompt size with the chat template applied. */
  countTokens?(messages: readonly Message[], signal: AbortSignal): Promise<number>;
  /** True when `chat` calls `onText` while it generates. */
  readonly streams?: boolean;
  discover?(signal: AbortSignal): Promise<Discovered>;
  /** Resolves when the runtime answers. It loads nothing. */
  ping?(signal: AbortSignal): Promise<void>;
  chat?(request: ChatRequest, signal: AbortSignal, onText?: OnText): Promise<ChatResult>;
  embed?(texts: readonly string[], signal: AbortSignal): Promise<{ vectors: number[][]; usage: RawUsage }>;
  /** One score for each document, in the order of the documents. */
  rerank?(query: string, documents: readonly string[], signal: AbortSignal): Promise<{ scores: number[]; usage: RawUsage }>;
  /** Ends every open call, and with `managed` also frees the memory. The next call loads the model again, because an evicted model has to come back. */
  close(): Promise<void>;
}

export const GATEWAY_CODES = [
  'REQUEST_INVALID', 'NOT_AUTHORIZED', 'REVIEW_REQUIRED', 'NO_ELIGIBLE_MODEL', 'UNSUPPORTED_CAPABILITY', 'SENSITIVITY_REFUSED', 'HOSTED_DISABLED',
  'RIGHTS_MISSING', 'RIGHTS_EXPIRED', 'UNQUALIFIED', 'QUALIFICATION_STALE', 'QUALITY_TOO_LOW', 'CONTEXT_EXCEEDED', 'OUTPUT_LIMIT_EXCEEDED',
  'INSUFFICIENT_MEMORY', 'RATE_MISSING', 'ADAPTER_MISSING', 'EXCLUDED', 'MODEL_BUSY', 'MODEL_UNHEALTHY', 'MODEL_MISMATCH', 'EVIDENCE_REFUSED', 'OUTPUT_INVALID', 'OUTPUT_TRUNCATED',
  'MODEL_INVALID', 'MODEL_CONFLICT', 'QUALIFICATION_INVALID', 'CONTROL_TOKEN',
] as const;
export type GatewayCode = (typeof GATEWAY_CODES)[number];
