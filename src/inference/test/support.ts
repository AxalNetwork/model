import { deriveId, digestOf, linkTo, ManualClock, openDatabase, type Sha256Digest } from '#shared';
import { decision, POLICY, PROJECT, T1, task } from '#test-support/records';
import { BudgetLedger, type RateCard } from '../../ledger/index.ts';
import { InferenceGateway, ModelRegistry, SyntheticModel, syntheticDigest, type Authorizer, type ChatRequest, type GatewayOptions, type GatewayRequest, type ModelAdapter, type ModelEntry, type Qualification, type SyntheticReply } from '../index.ts';

export const MACHINE = 'synthetic-machine';
export const LATER = '2027-01-15T00:00:00.000Z';
export const card = (id: string, micros: number): RateCard => ({
  id, version: 1, currency: 'USD', validFrom: '2026-12-01T00:00:00.000Z', validUntil: LATER, maxInputTokens: null, source: 'synthetic fixture', evidenceDigest: digestOf('synthetic'),
  rates: { input_tokens: { micros, per: 1000 }, cached_input_tokens: { micros, per: 10_000 }, output_tokens: { micros, per: 1000 }, hardware_ms: { micros, per: 1000 }, energy_mwh: { micros, per: 1000 } },
});
export const entry = (id: string, over: Partial<ModelEntry> = {}): ModelEntry => ({
  id, locality: 'synthetic', source: null, weightsDigest: syntheticDigest(id), quantization: 'none', templateDigest: null, runtime: { name: 'synthetic', version: '1' },
  license: { spdx: 'Apache-2.0', evidenceDigest: digestOf('license'), commercialUse: 'permitted', decisionId: 'dec_synthetic1', expiresAt: null },
  capabilities: ['generate', 'reason', 'tool_proposal'], contextTokens: 1000, maxOutputTokens: 500, parallel: 1, memory: { peakBytes: 10, basis: 'projected' }, power: { milliwatts: 60_000, basis: 'rated_maximum' },
  embeddingDimensions: null, rateCard: { id: 'cheap', version: 1 }, ...over,
});
export const qualification = (e: ModelEntry, over: Partial<Qualification> = {}): Qualification => ({
  id: `q-${e.id}-${over.taskClass ?? 'planning'}`, modelId: e.id, modelDigest: digestOf(e), taskClass: 'planning', hardwareProfile: MACHINE, origin: e.locality === 'synthetic' ? 'synthetic' : 'measured', verdict: 'qualified',
  suiteDigest: digestOf('suite'), reportDigest: digestOf('report'), reviewId: 'rev_synthetic1', sampleSize: 10, acceptedPpm: 800_000, latencyP95Ms: 1000, measuredAt: '2026-12-20T00:00:00.000Z', expiresAt: LATER, ...over,
});
export type Setup = {
  models: { entry: ModelEntry; reply?: (r: ChatRequest) => SyntheticReply; adapter?: ModelAdapter | null; qualify?: Partial<Qualification> | null }[];
  authorizer?: Partial<Authorizer>; options?: Partial<GatewayOptions>; maxCostMicros?: number; taskId?: `task_${string}`;
};
export function gateway(setup: Setup) {
  const clock = new ManualClock(T1);
  const db = openDatabase(':memory:', { clock });
  const ledger = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true });
  ledger.addRateCard(card('cheap', 1));
  ledger.addRateCard(card('dear', 5));
  const t = task({ taskId: setup.taskId ?? deriveId('task', 'gateway'), budget: { currency: 'USD', maxCostMicros: setup.maxCostMicros ?? 1_000_000, maxInputTokens: 1_000_000, maxOutputTokens: 100_000, maxWallMs: 10_000_000, maxAttempts: 3 } });
  ledger.open({ task: t, maxCalls: 100, decision: decision({ taskId: t.id, id: deriveId('dec', 'gateway'), decisionType: 'budget', subject: linkTo('subject', t), actions: ['budget.reserve'] }) });
  const registry = new ModelRegistry();
  const adapters = new Map<string, ModelAdapter>();
  for (const m of setup.models) {
    registry.register(m.entry);
    if (m.qualify !== null) registry.qualify(qualification(m.entry, m.qualify));
    if (m.adapter !== null) adapters.set(m.entry.id, m.adapter ?? new SyntheticModel(m.entry, m.reply ?? (() => 'synthetic answer')));
  }
  const authorizer: Authorizer = { authorize: () => ({ allowed: true, reason: 'fixture', humanReviewed: false }), rightsValid: () => true, ...setup.authorizer };
  const gw = new InferenceGateway({ policyVersion: POLICY, clock, registry, ledger, authorizer, adapters, hardwareProfile: MACHINE, capacityBytes: 100, ...setup.options });
  let n = 0;
  const request = (over: Partial<GatewayRequest> = {}): GatewayRequest => ({
    requestId: `req-${n += 1}`, taskId: t.id, taskDigest: t.digest as Sha256Digest, idempotencyKey: `gateway:request:${String(n).padStart(4, '0')}`, attempt: 1, capability: 'generate', taskClass: 'planning', sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 500_000, wallMs: 5000,
    input: { kind: 'chat', messages: [{ role: 'user', content: 'plan the synthetic change' }], output: { kind: 'text' }, maxOutputTokens: 100, temperatureMilli: 0, seed: 1 }, ...over,
  });
  const chat = (over: object = {}): GatewayRequest['input'] => ({ ...(request().input as Extract<GatewayRequest['input'], { kind: 'chat' }>), ...over });
  return { gw, ledger, registry, adapters, clock, task: t, request, chat, model: (id: string) => adapters.get(id) as SyntheticModel };
}
