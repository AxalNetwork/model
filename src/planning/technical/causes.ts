/**
 * What a brief may say about the cause of an incident (#29). Only `src/diagnosis` can show a cause. Here its answer is
 * carried over with the evidence against it, and something that only happened near in time stays `possible`.
 */
import { AxalError, digestOf } from '#shared';
import { CAUSAL_SCHEMA, type CausalAnswer, type CausalCause, type Mechanism } from '../../diagnosis/index.ts';

export interface BriefCause {
  cause: CausalCause | 'near-in-time';
  /** `shown` only when the causal answer supports it. */
  evidence: 'shown' | 'possible' | 'ruled-out';
  claim: string;
  /** Observations of the causal answer, by id. */
  for: string[]; against: string[];
  /** Records that would settle it. */
  missing: string[];
  /** For a shown cause: the other causes, and what ruled them out or leaves them open. */
  instead: { cause: CausalCause; status: string; against: string[] }[];
}

/** Refuses an answer that was changed, or one about another commit or repository. */
export function assertCausal(causal: CausalAnswer, of: { repository: string; commit: string | null }): void {
  const { digest, ...rest } = causal;
  if (causal.schemaVersion !== CAUSAL_SCHEMA || digestOf(rest) !== digest) throw new AxalError('BRIEF_INPUT_INVALID', 'the causal answer does not match its digest');
  if (causal.failed.repository !== of.repository) throw new AxalError('BRIEF_INPUT_INVALID', 'the causal answer belongs to another repository');
  if (causal.failed.commit !== of.commit) throw new AxalError('BRIEF_COMMIT_MISMATCH', of.commit === null ? 'the incident names no release, so a causal answer cannot be tied to it' : 'the causal answer is about another commit');
}

export function causesFrom(causal: CausalAnswer): BriefCause[] {
  const out = causal.alternatives.map((one): BriefCause => {
    const shown = causal.verdict === 'supported' && one.cause === causal.cause;
    return {
      cause: one.cause, evidence: shown ? 'shown' : one.status === 'ruled-out' ? 'ruled-out' : 'possible', claim: one.claim, for: one.for, against: one.against, missing: one.missing,
      instead: shown ? causal.alternatives.filter((other) => other !== one).map((other) => ({ cause: other.cause, status: other.status, against: other.against })) : [],
    };
  });
  // What came after the failure, or does not reach the check, is no cause. The rest is only near in time.
  for (const item of causal.coincidences) out.push({ cause: 'near-in-time', evidence: item.why === 'only its time is near' ? 'possible' : 'ruled-out', claim: `${item.id}: ${item.why}`, for: [], against: item.why === 'only its time is near' ? [] : [item.id], missing: item.why === 'only its time is near' ? ['event'] : [], instead: [] });
  return out;
}

/** The kind of cause that a mechanism of a diagnosis record speaks of. */
const KIND: Partial<Record<Mechanism, CausalCause[]>> = {
  'dependency-undeclared': ['dependency-incompatibility', 'source-defect'], 'lockfile-behind': ['dependency-incompatibility', 'source-defect'], 'dependency-changed': ['dependency-incompatibility'],
  'fails-on-base': ['inherited-failure'], environment: ['infrastructure', 'configuration-regression', 'unstable-check'], 'release-window': ['release-step', 'other-deployment'], 'migration-edited': ['source-defect', 'migration-drift'],
};
/** Whether the causal answer supports what a diagnosis record says. */
export const agrees = (causal: CausalAnswer, mechanism: Mechanism): boolean => causal.verdict === 'supported' && causal.cause !== null && (KIND[mechanism] ?? ['source-defect']).includes(causal.cause);
