import { digestOf, ManualClock, openDatabase, type Clock, type Database } from '#shared';
import { BudgetLedger, type RateCard } from '../../src/ledger/index.ts';
import { SyntheticModel, syntheticDigest, type ModelEntry } from '../../src/inference/index.ts';
import { openBenchBudget, PLAN_ALL } from './budget.ts';
import type { BenchOptions, BenchPlan, HostSample, Subject } from './harness.ts';
import { CASES } from './workload.ts';

/** Correct answers for the scripted model. */
export const ANSWERS: Readonly<Record<string, unknown>> = {
  'triage-type-error': { kind: 'type_error', file: 'src/leases.ts', line: 41 },
  'extract-hono-routes': { routes: ['GET /health', 'POST /webhooks/ci'] },
  'review-python-off-by-one': { line: 4, class: 'off_by_one' },
  'review-correct-code': { line: 0, class: 'none' },
  'write-typescript': { code: "export function chunk<T>(items: readonly T[], size: number): T[][] {\n  if (!Number.isInteger(size) || size < 1) throw new RangeError('size');\n  const out: T[][] = [];\n  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));\n  return out;\n}\n" },
  'plan-order': { order: ['diagnose', 'fixture', 'patch', 'test', 'review', 'deploy'] },
  'tool-choice': { calls: [{ name: 'search_text', arguments: { text: 'LEASE_TTL_MS', pathPrefix: 'src/' } }] },
  'needle-long-context': { value: 37 },
};
export const CARD: RateCard = {
  id: 'synthetic-machine', version: 1, currency: 'USD', validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-12-01T00:00:00.000Z', maxInputTokens: null, source: 'synthetic', evidenceDigest: digestOf('synthetic'),
  rates: { input_tokens: { micros: 0, per: 1 }, output_tokens: { micros: 0, per: 1 }, hardware_ms: { micros: 1, per: 1000 }, energy_mwh: { micros: 1, per: 1000 } },
};
export const syntheticEntry = (id: string, over: Partial<ModelEntry> = {}): ModelEntry => ({
  id, locality: 'synthetic', source: null, weightsDigest: syntheticDigest(id), quantization: 'none', templateDigest: null, runtime: { name: 'synthetic', version: '1' },
  license: { spdx: 'none', evidenceDigest: null, commercialUse: 'permitted', decisionId: 'dec_synthetic1', expiresAt: null }, capabilities: ['generate', 'reason', 'tool_proposal'],
  contextTokens: 32_768, maxOutputTokens: 4096, parallel: 2, memory: { peakBytes: 20e9, basis: 'projected' }, power: { milliwatts: 100_000, basis: 'rated_maximum' }, embeddingDimensions: null, rateCard: { id: CARD.id, version: 1 }, ...over,
});

/** A complete run without any model: one correct script, one that breaks its schema, and one that is too large. */
export function syntheticBench(over: Partial<Omit<BenchOptions, 'plan'>> & { plan?: Partial<BenchPlan>; db?: Database } = {}): BenchOptions & { retrieval: Subject[] } {
  const { plan, db, ...rest } = over;
  const clock: Clock = rest.clock ?? new ManualClock('2026-12-24T13:00:00.000Z');
  const ledger = new BudgetLedger(db ?? openDatabase(':memory:', { clock }), { project: 'studioos-engineering', policyVersion: 'policy-synthetic', clock, isAuthentic: () => true });
  ledger.addRateCard(CARD);
  const taskId = openBenchBudget(ledger, clock, { name: 'synthetic', maxCostMicros: 1_000_000_000, approver: 'human:synthetic', policyVersion: 'policy-synthetic', sourceSha: '0'.repeat(40) });
  const embedder = syntheticEntry('synthetic-embedder', { capabilities: ['embed'], embeddingDimensions: 16, memory: { peakBytes: 1e9, basis: 'projected' } }); const reranker = syntheticEntry('synthetic-reranker', { capabilities: ['rerank'], memory: { peakBytes: 1e9, basis: 'projected' } });
  const good = syntheticEntry('synthetic-good'); const broken = syntheticEntry('synthetic-broken'); const large = syntheticEntry('synthetic-too-large', { memory: { peakBytes: 60e9, basis: 'projected' } });
  const answer = (requestId: string): string => JSON.stringify(ANSWERS[requestId.split('/').at(-1)!]);
  let ms = 0;
  const reading: HostSample = { totalBytes: 68_719_476_736, availableBytes: 30e9, swapUsedBytes: 0, milliwatts: 60_000 };
  return {
    plan: { ...PLAN_ALL, seed: 'synthetic', caseIds: CASES.map((c) => c.id), callTimeoutMs: 60_000, ...plan },
    subjects: [{ entry: good, adapter: new SyntheticModel(good, (r) => answer(r.requestId)) }, { entry: broken, adapter: new SyntheticModel(broken, () => 'Sure! Here is the answer.') }, { entry: large, adapter: new SyntheticModel(large, (r) => answer(r.requestId)) }],
    retrieval: [{ entry: embedder, adapter: new SyntheticModel(embedder, () => '') }, { entry: reranker, adapter: new SyntheticModel(reranker, () => '') }],
    machine: { profile: 'synthetic-machine', origin: 'synthetic' }, authorization: 'synthetic', modelBytesAllowed: () => 50e9, mayRun: () => true, ledger, taskId,
    sample: () => reading, startBuild: () => async () => {}, clock, monotonicMs: () => (ms += 7), ...rest,
  };
}
