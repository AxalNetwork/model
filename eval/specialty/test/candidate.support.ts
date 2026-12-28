import { digestOf, openDatabase } from '#shared';
import { HOUR, POLICY, World } from '../../../security/testing.ts';
import { authorizeBench, scopeTask, type BenchApproval, type BenchScope } from '../../../bench/models/authority.ts';
import { SyntheticModel, syntheticDigest, type ChatRequest, type ModelEntry, type SyntheticReply } from '../../../src/inference/index.ts';
import { BudgetLedger, rateCardDigest, type RateCard } from '../../../src/ledger/index.ts';
import { cite, CALIBRATION, readTree } from '../../spec/calibration/cases.ts';
import type { CasePrompt, SourceReader } from '../../spec/index.ts';
import { candidateScope, questionsOf, runCandidate, type CandidateOptions, type CandidatePlan, type Labelled } from '../index.ts';

export const SHA = 'a1'.repeat(20), FILES = ['config/service.toml', 'src/index.ts'];
const first = CALIBRATION[0]!;
const ask = (caseId: string, over: Partial<CasePrompt>, gold: Partial<Labelled['gold']>): Labelled => ({ prompt: { ...first.prompt, caseId, ...over }, gold: { ...first.gold, caseId, family: caseId, ...gold }, files: FILES });
const { digest: queueLines, revision: _, ...queueSpan } = cite('config/service.toml', 7, 8);
/** Three questions about the public calibration tree. The labels stay in this list and reach only the grader. */
export const PACK: readonly Labelled[] = [
  { ...first, files: FILES },
  ask('cal-queue-name', { task: 'Which queue does the service consume?', requestedFacts: [{ key: 'queue', form: 'queue name' }] }, { facts: [{ key: 'queue', accept: ['calibration-jobs'], spans: [{ ...queueSpan, digest: queueLines! }] }] }),
  ask('cal-retry-count', { task: 'How many retries does the queue configure?', requestedFacts: [{ key: 'maxRetries', form: 'integer' }] }, { facts: [first.gold.facts[1]!] }),
];
export const fact = (key: string, value: string, startLine: number, endLine = startLine, path = 'config/service.toml') => ({ key, value, citations: [{ path, startLine, endLine }] });
export const RIGHT = JSON.stringify({ abstained: false, reason: null, facts: [fact('queue', 'calibration-jobs', 7, 8), fact('maxRetries', '3', 9)] });
export const REFUSES = JSON.stringify({ abstained: true, reason: 'The files do not show it.', facts: [] });
/** One right answer, one refusal of a question that has an answer, and one crash. */
export const THREE: readonly SyntheticReply[] = [RIGHT, REFUSES, { fail: 'ADAPTER_UNAVAILABLE' }];
export const LIMITS = { maxOutputTokens: 300, callTimeoutMs: 2000, loadTimeoutMs: 2000, seed: 1, maxEvidenceBytes: 50_000 };
export const CARD = (now: string, end: string): RateCard => ({ id: 'cheap', version: 1, currency: 'USD', validFrom: now, validUntil: end, maxInputTokens: null, source: 'synthetic', evidenceDigest: digestOf('synthetic'), rates: { input_tokens: { micros: 0, per: 1 }, output_tokens: { micros: 0, per: 1 }, hardware_ms: { micros: 1, per: 1 }, energy_mwh: { micros: 1, per: 1000 } } });
export const candidate: ModelEntry = {
  id: 'candidate-x', locality: 'synthetic', source: null, weightsDigest: syntheticDigest('candidate-x'), quantization: 'none', templateDigest: null, runtime: { name: 'synthetic', version: '1' },
  license: { spdx: 'Apache-2.0', evidenceDigest: digestOf('license'), commercialUse: 'permitted', decisionId: 'dec_synthetic1', expiresAt: null }, capabilities: ['generate', 'reason', 'tool_proposal'],
  contextTokens: 32_768, maxOutputTokens: 4096, parallel: 1, memory: { peakBytes: 1000, basis: 'projected' }, power: { milliwatts: 60_000, basis: 'rated_maximum' }, embeddingDimensions: null, rateCard: { id: 'cheap', version: 1 },
};

/** A host with test keys and a scripted candidate. It counts what reaches the candidate. */
export function setup(replies: readonly SyntheticReply[] = THREE, over: { pack?: readonly Labelled[]; repeats?: number; entry?: ModelEntry; maxCostMicros?: number; read?: SourceReader } = {}) {
  const w = new World(); const entry = over.entry ?? candidate; const pack = over.pack ?? PACK; const read = over.read ?? readTree;
  const plan: CandidatePlan = { specialty: 'codebase_reasoning', questions: questionsOf(pack), repeats: over.repeats ?? 1, limits: LIMITS };
  const rates = CARD(w.now(), w.now(24 * HOUR));
  const seen: ChatRequest[] = []; const count = { started: 0 };
  const state = { sha: SHA, clean: true, onChat: (_n: number): void => {} };
  const model = new SyntheticModel(entry, (r) => { seen.push(r); state.onChat(seen.length); return replies[(seen.length - 1) % replies.length]!; });
  const db = openDatabase(':memory:', { clock: w.clock });
  const ledger = new BudgetLedger(db, { project: 'studioos-engineering', policyVersion: POLICY, clock: w.clock, isAuthentic: (d) => w.engine.isAuthentic(d) });
  ledger.addRateCard(rates);
  const hardware = { profile: 'synthetic-machine', totalBytes: 68_719_476_736 };
  const scope = (p = plan, e = entry): BenchScope => candidateScope(p, read, { entry: e, hardware, rateCardDigest: rateCardDigest(rates), maxCostMicros: over.maxCostMicros ?? 10_000_000, sourceSha: SHA, notBefore: w.now(), expiresAt: w.now(24 * HOUR) });
  const sign = (s: BenchScope = scope()): BenchApproval => {
    const task = scopeTask(s, { policyVersion: POLICY, createdAt: w.now() });
    const { decision, attestation } = w.decide({ kind: 'Task', id: task.id, digest: task.digest }, { decisionType: 'budget', taskId: task.id, sourceSha: s.sourceSha, actions: ['budget.reserve'], requestedBy: 'agent:benchmark', expiresAt: s.expiresAt });
    w.engine.admitDecision(decision, attestation);
    return { scope: s, task, decision };
  };
  const host = (approval: BenchApproval) => ({ verifier: w.engine, approval, policyVersion: POLICY, revision: () => ({ sha: state.sha, clean: state.clean }), ledger });
  let ms = 0;
  const options = (approval: BenchApproval, change: Partial<CandidateOptions> = {}): CandidateOptions => ({
    plan, read, entry, start: () => { count.started += 1; return model; }, authority: authorizeBench({ ...host(approval), clock: w.clock }, approval.scope), ledger, machine: { profile: hardware.profile, origin: 'synthetic' },
    sample: () => ({ totalBytes: hardware.totalBytes }), modelBytesAllowed: () => 50e9, observedEffects: () => [], clock: w.clock, monotonicMs: () => (ms += 10), ...change,
  });
  return { w, plan, pack, entry, model, seen, count, state, ledger, scope, sign, host, options, run: async (approval = sign(), change: Partial<CandidateOptions> = {}) => ({ approval, run: await runCandidate(options(approval, change)) })};
}
