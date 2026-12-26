import { AxalError, digestOf, type Clock } from '#shared';
import { attest, type Directory, type PolicyEngine, type Signer } from '../../security/index.ts';
import { holdoutPort, type HoldoutFile, type HoldoutPort, type HoldoutScope } from '../../src/memory/index.ts';
import { loadGates, type SplitManifest } from '../spec/index.ts';
import { openGuard, type GuardExpectation, type GuardReceipt } from './guard.ts';

/** What a check is about. Both sides take it from the published manifest and the candidate, never from an answer. */
export const holdoutScope = (m: SplitManifest, candidate: GuardExpectation['candidate']): HoldoutScope => ({ pack: m.packCommitment, split: 'qualification', version: String(m.revision), policy: digestOf(loadGates()), candidate: digestOf(candidate) });

export type ServiceOptions = { file: HoldoutFile; receipt: GuardReceipt; want: GuardExpectation; engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; clock: Clock; /** A principal with the review role. It signs every answer. */ signer: Signer };
/**
 * Runs beside the sealed pack and answers memory with one signed word. The file never leaves this side. The receipt is
 * checked again for each question, so a guard that has expired, or whose maker was revoked, stops answering.
 */
export function holdoutService(o: ServiceOptions): HoldoutPort {
  const scope = holdoutScope(o.want.manifest, o.want.candidate), reviewer = o.signer.principalId;
  const port = (): HoldoutPort => {
    const who = o.engine.directory.get(reviewer);
    if (!who?.active || !who.roles.includes('review')) throw new AxalError('SIGNER_NOT_REVIEWER', 'answers have to be signed by an active reviewer');
    const { guard } = openGuard(o.file, o.receipt, o.want, o);
    return holdoutPort({ guard, scope, reviewer, clock: o.clock, sign: (digest) => attest(o.signer, { purpose: 'review', project: o.engine.project, digest: digest as `sha256:${string}` }, o.clock) });
  };
  port();
  return { check: (q) => port().check(q) };
}
