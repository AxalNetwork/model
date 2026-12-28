import { AxalError } from '#shared';
import type { OnText } from './contract.ts';
import type { GatewayRequest, GatewayResult, InferenceGateway } from './gateway.ts';

/** The runtime or the machine failed, so the same question may do well elsewhere. A refusal or a bad answer is not here. */
export const FALLBACK_CODES: readonly string[] = ['ADAPTER_UNAVAILABLE', 'ADAPTER_PROTOCOL', 'MODEL_UNHEALTHY', 'MODEL_MISMATCH', 'MODEL_BUSY', 'INSUFFICIENT_MEMORY', 'TIMEOUT'];
export type FallbackOptions = {
  /** Models to try in all, the first one included. */
  models: number;
  /** A new signed permission for each further try. One permission covers one use. Without this, the first one is sent again and a real policy refuses it. */
  authorize?: (excluded: readonly string[], wallMs: number) => unknown;
  /** Time for all tries together. Without it, they share the `wallMs` of the request, so after a timeout nothing is left. */
  totalMs?: number;
  signal?: AbortSignal; onText?: OnText;
};
export type FallbackResult = { result: GatewayResult; /** Each model that failed before the result, in order. */ tried: { modelId: string; code: string; reservationId: string | null }[] };

/**
 * Asks the next eligible local model when a runtime fails. The caller opts in for one request. The bar stays the
 * same: every model needs its own permission, qualification, memory and reservation, and a hosted model is never
 * asked. When nothing else is eligible, the caller gets the first failure and not "no eligible model".
 */
export async function runWithFallback(gateway: InferenceGateway, request: GatewayRequest, o: FallbackOptions): Promise<FallbackResult> {
  if (!Number.isSafeInteger(o.models) || o.models < 1 || o.models > 5) throw new AxalError('REQUEST_INVALID', 'try between one and five models');
  // Vectors and scores of two models cannot be compared, so an index must not quietly change its model.
  const totalMs = o.totalMs ?? request.wallMs;
  if (!Number.isSafeInteger(totalMs) || totalMs < request.wallMs) throw new AxalError('REQUEST_INVALID', 'all tries together need at least the time of one');
  const began = gateway.elapsedMs();
  if (request.input.kind !== 'chat') throw new AxalError('REQUEST_INVALID', 'embeddings and rankings stay with one model');
  const signal = o.signal ?? new AbortController().signal;
  const tried: FallbackResult['tried'] = [];
  let first: GatewayResult | null = null;
  let shown = false;
  const onText: OnText | undefined = o.onText && ((piece) => { shown = true; o.onText!(piece); });
  for (let n = 0; ; n += 1) {
    const wallMs = Math.min(request.wallMs, Math.floor(totalMs - (gateway.elapsedMs() - began)));
    if (first && wallMs < 1) return { result: first, tried };
    const exclude = [...(request.exclude ?? []), ...tried.map((t) => t.modelId)];
    const result = await gateway.run({
      ...request, allowHosted: false, exclude, ...(n === 0 ? {} : { wallMs }),
      ...(n === 0 ? {} : { requestId: `${request.requestId}:fallback-${n}`, idempotencyKey: `${request.idempotencyKey}:a${request.attempt}f${n}`, attempt: 1, ...(o.authorize ? { authorization: o.authorize(exclude, wallMs) } : {}) }),
    }, signal, onText);
    if (result.status === 'completed') return { result, tried };
    first ??= result;
    const modelId = result.route?.modelId ?? null;
    if (modelId === null || !FALLBACK_CODES.includes(result.code)) return { result: result.code === 'NO_ELIGIBLE_MODEL' ? first : result, tried };
    tried.push({ modelId, code: result.code, reservationId: result.reservationId });
    // Somebody already read half an answer. A second one would continue it with other words.
    if (shown || signal.aborted || tried.length >= o.models) return { result: first, tried };
  }
}
