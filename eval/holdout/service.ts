import { AxalError, digestOf, type Clock } from '#shared';
import { attest, type Attestation, type Directory, type PolicyEngine, type Signer } from '../../security/index.ts';
import { holdoutPort, type HoldoutFile, type HoldoutPort, type HoldoutScope } from '../../src/memory/index.ts';
import { loadGates, type SplitManifest } from '../spec/index.ts';
import { openGuard, type GuardExpectation, type GuardReceipt } from './guard.ts';
import type { HoldoutLedger, HoldoutTicket } from './ledger.ts';

/** What a check is about. Both sides take it from the published manifest and the candidate, never from an answer. */
export const holdoutScope = (m: SplitManifest, candidate: GuardExpectation['candidate']): HoldoutScope => ({ pack: m.packCommitment, split: 'qualification', version: String(m.revision), policy: digestOf(loadGates()), candidate: digestOf(candidate) });

export type ServiceOptions = {
  file: HoldoutFile; receipt: GuardReceipt; want: GuardExpectation; engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; clock: Clock;
  /** A principal with the review role. It signs every answer. */
  signer: Signer;
  /** Holds the permissions, the questions so far and the audit. One pack has one ledger. */
  ledger: HoldoutLedger;
};
export interface HoldoutOracle extends HoldoutPort {
  /** Admits one signed permission for one question. Only the host calls this. Memory gets `check` alone. */
  authorize(ticket: HoldoutTicket, proof: Attestation): void;
}
/**
 * Runs beside the sealed pack and answers memory with one signed word. The file never leaves this side. The receipt is
 * checked again for each question, so a guard that has expired, or whose maker was revoked, stops answering. A question is
 * answered only with an open permission for exactly it, and within the fixed number of questions.
 */
export function holdoutService(o: ServiceOptions): HoldoutOracle {
  const scope = holdoutScope(o.want.manifest, o.want.candidate), reviewer = o.signer.principalId;
  const port = (): HoldoutPort => {
    const who = o.engine.directory.get(reviewer);
    if (!who?.active || !who.roles.includes('review')) throw new AxalError('SIGNER_NOT_REVIEWER', 'answers have to be signed by an active reviewer');
    const { guard } = openGuard(o.file, o.receipt, o.want, o);
    return holdoutPort({ guard, scope, reviewer, clock: o.clock, sign: (digest) => attest(o.signer, { purpose: 'review', project: o.engine.project, digest: digest as `sha256:${string}` }, o.clock) });
  };
  port();
  return {
    authorize: (ticket, proof) => { o.ledger.authorize(ticket, proof, scope, reviewer); },
    check: (q) => o.ledger.answer(q, scope, reviewer, () => port().check(q)),
  };
}
