import { AxalError } from '#shared';
import { SPECIALTY_RULES, type GatewayRequest, type InferenceGateway } from '../../src/inference/index.ts';
import type { Run, Suite } from './report.ts';

export type LocalRun = {
  gateway: Pick<InferenceGateway, 'run'>;
  /** Task, keys and limits of one request. A new key for each call. */
  context(caseId: string): Pick<GatewayRequest, 'requestId' | 'taskId' | 'taskDigest' | 'idempotencyKey' | 'attempt' | 'riskTier' | 'minAcceptedPpm' | 'wallMs'>;
  /** What the ledger charged for one reservation, or null while it does not know. */
  costOf(reservationId: string): number | null;
  maxOutputTokens: number; seed: number; monotonicMs?: () => number;
};
/**
 * Asks a local model every question once, through the inference gateway. The gateway refuses a model that nobody
 * qualified for this work, and all venture work as long as `SPECIALTY_RULES` names no profile. A refusal is a failed case.
 */
export async function runLocal(suite: Suite, o: LocalRun, signal?: AbortSignal): Promise<Run[]> {
  const { taskClass, capability } = SPECIALTY_RULES[suite.specialty], now = o.monotonicMs ?? (() => performance.now());
  const runs: Run[] = [];
  for (const { caseId, prompt } of suite.prompts) {
    const began = now();
    const end = (text: string | null, error: string | null, used: Pick<Run, 'inputTokens' | 'outputTokens' | 'costMicros'>): void => { runs.push({ caseId, text, error, ...used, wallMs: Math.ceil(now() - began) }); };
    const unknown = { inputTokens: null, outputTokens: null, costMicros: null };
    try {
      const r = await o.gateway.run({
        ...o.context(caseId), capability, taskClass, specialty: suite.specialty, sensitivity: 'internal',
        input: { kind: 'chat', messages: [{ role: 'system', content: suite.system }, { role: 'user', content: prompt }], maxOutputTokens: o.maxOutputTokens, temperatureMilli: 0, seed: o.seed, output: { kind: 'json', schema: suite.schema } },
      } as GatewayRequest, signal);
      // A refused call never ran, so it used nothing. A failed one may have.
      const cost = r.reservationId === null ? 0 : o.costOf(r.reservationId);
      if (r.status !== 'completed') end(null, r.code, r.reservationId === null ? { inputTokens: 0, outputTokens: 0, costMicros: 0 } : { ...unknown, costMicros: cost });
      else end(r.output.kind === 'json' ? JSON.stringify(r.output.value) : null, r.output.kind === 'json' ? null : 'OUTPUT_INVALID', { inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, costMicros: cost });
    } catch (e) { end(null, e instanceof AxalError ? e.code : 'CLIENT_ERROR', unknown); }
  }
  return runs;
}
