import { AxalError, digestOf, sha256, type Sha256Digest } from '#shared';
import type { Specialty } from '../../src/inference/index.ts';
import type { Identity } from '../connector/index.ts';

export type Prompt = { caseId: string; prompt: string };
export type Run = { caseId: string; text: string | null; error: string | null; inputTokens: number | null; outputTokens: number | null; costMicros: number | null; wallMs: number | null };
/** The mistakes that a set counts are its own. `critical` ones may not happen even once. */
export type CaseScore = { caseId: string; kind: string; family: string; right: boolean; mistakes: string[] };
export type Suite = {
  specialty: Specialty; system: string; schema: object; prompts: readonly Prompt[]; promptsDigest: Sha256Digest; labelsDigest: Sha256Digest; public: boolean; critical: readonly string[]; thresholdPpm: number;
  score(caseId: string, text: string | null): CaseScore;
};
export type Share = { right: number; of: number; ppm: number };
export type Report = {
  schemaVersion: 'axal.specialty-eval/1'; specialty: Specialty; identity: Identity; approvalId: string | null; promptsDigest: Sha256Digest; labelsDigest: Sha256Digest; systemDigest: Sha256Digest; runsDigest: Sha256Digest;
  all: Share; byKind: Record<string, Share>; byFamily: Record<string, Share>; mistakes: Record<string, number>; failedRuns: number;
  /** Null as soon as one run did not report it. */
  use: { inputTokens: number | null; outputTokens: number | null; costMicros: number | null; costPerRightCaseMicros: number | null };
  threshold: { ppm: number; reached: boolean }; qualifies: false; reasons: string[]; results: CaseScore[];
};
const share = (list: readonly CaseScore[]): Share => { const right = list.filter((x) => x.right).length; return { right, of: list.length, ppm: Math.floor((right * 1e6) / list.length) }; };
const total = (list: readonly (number | null)[]): number | null => (list.includes(null) ? null : (list as number[]).reduce((a, b) => a + b, 0));
const groups = (list: readonly CaseScore[], by: 'kind' | 'family'): Record<string, Share> => Object.fromEntries([...new Set(list.map((x) => x[by]))].sort().map((k) => [k, share(list.filter((x) => x[by] === k))]));

/** The denominator is the whole set. A failed run is a wrong case. No report says that a model qualifies: a reviewer decides. */
export function report(suite: Suite, runs: readonly Run[], o: { identity: Identity; approvalId: string | null }): Report {
  if (runs.length !== suite.prompts.length || runs.some((r, i) => r.caseId !== suite.prompts[i]!.caseId)) throw new AxalError('RUNS_INCOMPLETE', 'every case needs exactly one run, in the order of the set');
  const results = runs.map((r) => suite.score(r.caseId, r.error === null ? r.text : null));
  const mistakes: Record<string, number> = {};
  for (const m of results.flatMap((r) => r.mistakes)) mistakes[m] = (mistakes[m] ?? 0) + 1;
  const all = share(results), cost = total(runs.map((r) => r.costMicros)), i = o.identity;
  const reached = all.ppm >= suite.thresholdPpm && !suite.critical.some((m) => mistakes[m]);
  const reasons = [
    i.synthetic && 'SYNTHETIC', suite.public && 'CASES_ARE_PUBLIC', [i.runtime, i.runtimeVersion, i.weightsDigest, i.quantization, i.hardware].includes(null) && 'IDENTITY_UNKNOWN', o.approvalId === null && 'NOT_APPROVED',
    !reached && 'THRESHOLD_MISSED', cost === null && 'COST_UNKNOWN', 'NO_INDEPENDENT_REVIEW',
  ].filter((x): x is string => typeof x === 'string');
  return {
    schemaVersion: 'axal.specialty-eval/1', specialty: suite.specialty, ...o, promptsDigest: suite.promptsDigest, labelsDigest: suite.labelsDigest, systemDigest: sha256(suite.system), runsDigest: digestOf(runs),
    all, byKind: groups(results, 'kind'), byFamily: groups(results, 'family'), mistakes, failedRuns: runs.filter((r) => r.error !== null).length,
    use: { inputTokens: total(runs.map((r) => r.inputTokens)), outputTokens: total(runs.map((r) => r.outputTokens)), costMicros: cost, costPerRightCaseMicros: cost === null || all.right === 0 ? null : Math.ceil(cost / all.right) },
    threshold: { ppm: suite.thresholdPpm, reached }, qualifies: false, reasons, results,
  };
}

/** The last JSON object that begins with `key`, or null. Nothing is repaired. */
export function lastJson(text: string | null, key: string, valid: (value: unknown) => boolean): unknown {
  if (text === null) return null;
  const at = text.lastIndexOf(`{"${key}"`);
  try { const v: unknown = JSON.parse((at < 0 ? text : text.slice(at)).trim().replace(/\n?```$/, '')); return valid(v) ? v : null; } catch { return null; }
}
/** `expected` holds the digests that were fixed before the first run. */
export function frozen(prompts: readonly Prompt[], labels: readonly { caseId: string }[], expected: { prompts: string; labels: string }): { promptsDigest: Sha256Digest; labelsDigest: Sha256Digest } {
  if (prompts.length === 0 || new Set(prompts.map((p) => p.caseId)).size !== prompts.length || prompts.length !== labels.length || prompts.some((p, i) => p.caseId !== labels[i]!.caseId)) throw new AxalError('CASES_INVALID', 'every prompt needs exactly one label, in the same order');
  const [promptsDigest, labelsDigest] = [digestOf(prompts), digestOf(labels)];
  if (promptsDigest !== expected.prompts || labelsDigest !== expected.labels) throw new AxalError('CASES_CHANGED', 'the cases are not the frozen ones');
  return { promptsDigest, labelsDigest };
}
