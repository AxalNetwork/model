import type { Database } from '#shared';
import { boundGuard, type BoundGuardOptions } from './holdout-port.ts';
import { ReviewProofs, signedTrust, type SignedTrustOptions } from './signed.ts';
import { Memory, type Role } from './stores.ts';
import type { Trust } from './admission.ts';

export type SignedMemoryOptions = Omit<SignedTrustOptions, 'proofs'> & {
  root: string; role: Role;
  /** Where the signatures of reviews are kept. */
  proofs: Database;
  /** Null for a role that admits nothing. Such a memory can serve lessons, and staging or admitting one is refused. */
  holdout: Omit<BoundGuardOptions, 'clock' | 'authority' | 'directory'> | null;
};

/**
 * Memory with nothing left to stand in for: signed reviews and decisions, controllers from the directory, rights as they
 * are now, and the sealed set behind its own signature. A host should start here instead of writing a `Trust` by hand.
 */
export function signedMemory(o: SignedMemoryOptions): { memory: Memory; proofs: ReviewProofs; trust: Trust } {
  const { root, role, proofs: db, holdout, ...rest } = o, { clock, authority, directory } = o, proofs = new ReviewProofs(db, authority), trust = signedTrust({ ...rest, proofs });
  return { memory: new Memory({ root, role, clock, trust, guard: holdout && boundGuard({ ...holdout, clock, authority, directory }) }), proofs, trust };
}
