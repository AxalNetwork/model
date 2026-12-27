/**
 * Builds the input of a diagnosis from what the GitHub reader stored (#10, #20). Whatever was not read becomes a gap,
 * so an empty store gives an open answer and never a clean one. Error lines are not stored anywhere, so without
 * signatures the diagnosis can name the failed step and seldom the cause.
 */
import { nowUtc, type Clock } from '#shared';
import type { AssertionRecord, CheckRecord, Coverage, EvidenceStore, JobRecord, RequiredRulesRecord, RunRecord } from '../github/read/index.ts';
import { DIAGNOSIS_SCHEMA, type BaselineEvidence, type DiagnosisInput, type FailureSignature } from './contract.ts';

export interface CollectOptions {
  store: EvidenceStore; clock: Clock; headSha: string; baseSha: string | null; branch: string; subject: DiagnosisInput['subject'];
  /** Closed codes that somebody took from the logs. */
  signatures?: FailureSignature[];
  baseSignatures?: FailureSignature[];
  migration?: DiagnosisInput['migration'];
  hosts?: DiagnosisInput['hosts'];
  relatedIssues?: DiagnosisInput['relatedIssues'];
  /** A read older than this counts as not read. */
  maxAgeMs?: number;
}

function covered(store: EvidenceStore, clock: Clock, maxAgeMs: number, resources: string[]): Coverage {
  const gaps = resources.flatMap((resource): Coverage['gaps'] => {
    const read = store.coverage(resource);
    if (!read) return [{ resource, code: 'not-found', detail: 'never read' }];
    const ageMs = clock.nowMs() - Date.parse(read.observedAt);
    return [...read.coverage.gaps, ...(ageMs >= 0 && ageMs <= maxAgeMs ? [] : [{ resource, code: 'partial-page' as const, detail: 'the last read is too old to rely on' }])];
  });
  return { complete: gaps.length === 0, gaps };
}

export function collectDiagnosis(options: CollectOptions): DiagnosisInput {
  const { store, clock, headSha, baseSha, branch, subject } = options;
  const maxAgeMs = options.maxAgeMs ?? 15 * 60_000;
  const baseline = (sha: string): BaselineEvidence => ({
    commit: sha, runs: store.onCommit<RunRecord>('run', sha), jobs: store.onCommit<JobRecord>('job', sha), signatures: options.baseSignatures ?? [],
    // What ended on the base does not change, so its age does not matter.
    coverage: covered(store, clock, Number.POSITIVE_INFINITY, [`runs:${sha}`]),
  });
  return {
    schemaVersion: DIAGNOSIS_SCHEMA, repository: store.repository, headSha, baseSha, subject, asOf: nowUtc(clock),
    runs: store.onCommit<RunRecord>('run', headSha), jobs: store.onCommit<JobRecord>('job', headSha), checks: store.onCommit<CheckRecord>('check', headSha),
    signatures: options.signatures ?? [], assertions: store.onCommit<AssertionRecord>('assertion', headSha), rules: store.one<RequiredRulesRecord>('required-rules', branch),
    baseline: baseSha !== null && store.coverage(`runs:${baseSha}`) ? baseline(baseSha) : null,
    migration: options.migration ?? null, hosts: options.hosts ?? [], relatedIssues: options.relatedIssues ?? [],
    coverage: covered(store, clock, maxAgeMs, [`checks:${headSha}`, `runs:${headSha}`, `rules:${branch}`]),
  };
}
