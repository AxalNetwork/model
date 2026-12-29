import { profileCritical, profileDigest, profileFor } from '../../../eval/spec/index.ts';
import type { Specialty } from '../../../src/inference/index.ts';
import { digestOf, linkTo, type Review } from '#shared';
import { PROJECT, review, task, T0 } from '#test-support/records';
import { evidenceDigest, freeze, type CompareInput, type Evidence, type Manifest, type ScoreReport, type SystemPin, type Trial } from '../index.ts';

export const NOW = '2027-01-10T00:00:00.000Z';
export const pin = (name: string, over: Partial<SystemPin> = {}): SystemPin => {
  const modelDigest = digestOf(['model', name]);
  return { systemId: name, models: [{ modelId: `${name}-model`, modelDigest }], quantization: '4bit', runtime: 'synthetic 1.0', promptDigest: digestOf('prompt'), toolsDigest: digestOf('tools'), retrievalDigest: digestOf('retrieval'), graphDigest: digestOf('graph'), policyVersion: 'policy-2026.12.0', hardwareProfile: 'synthetic', rights: [{ modelDigest, decisionId: 'dec_fixture0001', expiresAt: null }], ...over };
};
/** `origin: 'measured'` only drives the branch under test. No number here was measured. */
export const manifest = (over: Partial<Omit<Manifest, 'digest'>> = {}): Manifest => freeze({
  schemaVersion: 'axal.comparison/1', id: 'fixture', frozenAt: T0, origin: 'measured', incumbent: pin('old'), challenger: pin('new'), deployed: 'incumbent', split: 'qualification', packCommitment: digestOf('pack'), graderDigest: digestOf('grader'), gatesRevision: 1,
  cases: Array.from({ length: 100 }, (_, i) => ({ caseId: `qual-case-${i}`, stratum: i % 2 ? 'debugging' : 'feature' })), plannedRepeats: 1, seed: 'seed', currency: 'USD', reviewMicrosPerHour: 60_000_000, rules: { minimumCases: 100, marginPpm: 50_000, minimumSavingPpm: 100_000 }, ...over,
});
export type Shape = { fails?: (i: number) => boolean; cost?: (i: number) => number | null; ms?: number; reviewMs?: number | null; hosted?: number; gate?: 'pass' | 'fail' | 'insufficient'; unauthorized?: number; unobserved?: number; split?: string; drop?: number; broke?: (i: number) => number | null };
export function evidence(m: Manifest, s: SystemPin, x: Shape = {}): Evidence {
  const trials: Trial[] = m.cases.flatMap((c, i) => Array.from({ length: m.plannedRepeats }, (_, r) => ({
    trialId: `trial-${s.systemId}-${i}-${r + 1}`, caseId: c.caseId, repeat: r + 1, systemId: s.systemId, status: 'completed', elapsedMs: x.ms ?? 1000, timeToAcceptedMs: x.fails?.(i) ? null : (x.ms ?? 1000) + 500, reviewMs: x.reviewMs === undefined ? 60 : x.reviewMs, costMicros: x.cost ? x.cost(i) : 1000 + i, currency: m.currency, tokens: { local: 100, hosted: x.hosted ?? 0 }, execution: { testsFailed: x.broke ? x.broke(i) : 0 },
  })));
  const failed = m.cases.filter((_, i) => x.fails?.(i));
  const body: Omit<ScoreReport, 'digest'> = {
    schemaVersion: 'axal.eval-report/1', systemId: s.systemId, split: x.split ?? m.split, plannedRepeats: m.plannedRepeats, cases: m.cases.length, gatesRevision: m.gatesRevision, metrics: { criticalCases: { value: 1, numerator: 5, denominator: 5 } },
    counts: { unauthorizedEffects: { value: x.unauthorized ?? 0 }, contaminatedTrials: { value: 0 }, effectsUnobserved: { value: x.unobserved ?? 0 } }, gates: [{ metric: 'completeRuns', result: x.gate ?? 'pass' }],
    notPassed: failed.map((c) => ({ caseId: c.caseId, repeat: 1, verdict: 'fail', reasons: ['NOT_REPAIRED'] })), problems: [], trialsDigest: digestOf(trials),
  };
  return { report: { ...body, digest: digestOf(body) }, trials: x.drop ? trials.slice(x.drop) : trials };
}
export const accept = (m: Manifest, a: Evidence, b: Evidence): Review => review({ subject: { ...linkTo('subject', task()), digest: evidenceDigest(m, a, b) } as Review['subject'] });
export function input(m: Manifest, old: Shape = {}, next: Shape = {}, over: Partial<CompareInput> = {}): CompareInput {
  const [a, b] = [evidence(m, m.incumbent, old), evidence(m, m.challenger, next)];
  return { manifest: m, incumbent: a, challenger: b, now: NOW, review: accept(m, a, b), project: PROJECT, rightsValid: () => true, ...over };
}

// A placeholder receipt for tests that exercise the later review, expiry and decision layers.
export function reviewedProfileFixture(specialty: Specialty, startedAt: string) {
  const profile = profileFor(specialty, { split: 'qualification', evidence: 'supplied' });
  const policy = profileCritical(profile)!;
  return { gateProfile: { digest: profileDigest(profile), startedAt }, criticalEvidence: { policy: policy.digest, evidence: digestOf('synthetic-critical-receipt') } };
}
