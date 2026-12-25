/** Decides whether code may run at all. Everything not explicitly allowed is refused. */
import { digestOf, parseUtc, type Clock, type Sha256Digest } from '#shared';
import type { ExecutionBackend } from './exec.ts';
import type { IsolationProbe } from './isolation.ts';
import { changeDigest, treeDigest, type ChangeSet, type Tree } from './tree.ts';

export interface ExecutionRequest { subject: Sha256Digest; caseId: string; backend: string; environment: Sha256Digest }
/** Session 04 implements this against its sandbox policy (#16). It is asked again for every trial. */
export type SandboxAuthorizer = (request: ExecutionRequest) => Promise<{ authorized: true; decision: Sha256Digest } | { authorized: false; code: string }>;
export interface AdmissionPolicy {
  /** Subjects whose exact code a person reviewed, such as the fixtures in this repository. */
  approvedSubjects: ReadonlySet<Sha256Digest>;
  probe: IsolationProbe | null;
  authorizer: SandboxAuthorizer | null;
}
export type Admission = { admitted: true; basis: 'approved_subject' | 'verified_sandbox'; decision: Sha256Digest | null } | { admitted: false; code: string };

const PROBE_MAX_AGE_MS = 15 * 60 * 1000;

/** Digest of all code that a trial runs: base, oracle and change. */
export const executionSubject = (base: Tree, oracle: Tree, change: ChangeSet): Sha256Digest => digestOf({ base: treeDigest(base), oracle: treeDigest(oracle), change: changeDigest(change) });

export async function admit(request: { subject: Sha256Digest; caseId: string }, backend: ExecutionBackend, policy: AdmissionPolicy, clock: Clock): Promise<Admission> {
  if (policy.approvedSubjects.has(request.subject)) return { admitted: true, basis: 'approved_subject', decision: null };
  // From here on the code is untrusted.
  if (backend.isolation === 'none') return { admitted: false, code: 'UNTRUSTED_CODE_WITHOUT_SANDBOX' };
  const environment = digestOf(backend.environment());
  const probe = policy.probe;
  if (!probe?.verified || probe.backend !== backend.id || probe.environmentDigest !== environment) return { admitted: false, code: 'SANDBOX_UNVERIFIED' };
  const age = clock.nowMs() - parseUtc(probe.probedAt);
  if (age < 0 || age > PROBE_MAX_AGE_MS) return { admitted: false, code: 'SANDBOX_PROBE_STALE' };
  if (!policy.authorizer) return { admitted: false, code: 'NO_AUTHORIZER' };
  const answer = await policy.authorizer({ ...request, backend: backend.id, environment });
  return answer.authorized ? { admitted: true, basis: 'verified_sandbox', decision: answer.decision } : { admitted: false, code: answer.code };
}
