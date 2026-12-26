import { canonicalize, validateRecord, digestOf, type Clock, type Database, type Decision, type Digest, type Migration, type Review, type SourceRef } from '#shared';
import type { Attestation, Directory, PolicyEngine } from '../../security/index.ts';
import { evaluateRights, type LedgerEntry, type RightsDecision } from '../intake/index.ts';
import { namesBytes, type Trust } from './admission.ts';
import { refuse } from './error.ts';

/** The part of the authorization engine that memory needs. */
export type Authority = Pick<PolicyEngine, 'isAuthentic' | 'mayDecide' | 'signatureRefusal'>;

const PROOFS: readonly Migration[] = [{ id: 1, name: 'review proofs', sql: 'CREATE TABLE review_proofs (digest TEXT PRIMARY KEY, proof TEXT NOT NULL) STRICT;' }, { id: 2, name: 'withdrawn reviews', sql: 'CREATE TABLE withdrawn_reviews (digest TEXT PRIMARY KEY, proof TEXT NOT NULL) STRICT;' }];
/** What a reviewer signs, with the purpose `revocation`, to take a review back. */
export const withdrawalOf = (review: Pick<Review, 'digest'>) => digestOf({ withdraws: 'Review', digest: review.digest });

/** The digest has to cover the reviewer's name. Otherwise anyone could put their own name beside the digest of another's review. */
const whole = (r: Review): void => { const v = validateRecord(r, { project: r?.project, kind: 'Review' }); if (!v.ok) refuse('NOT_AUTHENTIC', 'this is not a complete review'); };

/** The signatures that reviewers gave. A signature proves who reviewed. Whether that person may review is asked separately, at every use. */
export class ReviewProofs {
  readonly #db: Database; readonly #authority: Authority;
  constructor(db: Database, authority: Authority) { this.#db = db; this.#authority = authority; db.migrate('memory_review_proofs', PROOFS); }
  put(review: Review, proof: Attestation): void {
    whole(review);
    if (this.refusal(review, proof) !== null) refuse('NOT_AUTHENTIC', 'the signature does not belong to this review');
    this.#db.run('INSERT INTO review_proofs VALUES (?,?) ON CONFLICT(digest) DO UPDATE SET proof=excluded.proof', [review.digest, canonicalize(proof)]);
  }
  /** The reviewer takes a review back. It cannot be put in force again. Lessons that rest on it are hidden from the next read on. */
  withdraw(review: Review, proof: Attestation): void {
    whole(review);
    if (this.#authority.signatureRefusal(proof, { purpose: 'revocation', digest: withdrawalOf(review), principalId: review.actor.id }) !== null) refuse('NOT_AUTHENTIC', 'only the reviewer can take the review back');
    this.#db.run('INSERT INTO withdrawn_reviews VALUES (?,?) ON CONFLICT(digest) DO NOTHING', [review.digest, canonicalize(proof)]);
  }
  /** Checked against the keys and revocations of this moment, so a stolen key takes its old reviews with it. */
  refusal(review: Review, proof: unknown = this.#get(review.digest)): string | null {
    if (this.#db.get('SELECT 1 FROM withdrawn_reviews WHERE digest=?', [review.digest])) return 'REVIEW_WITHDRAWN';
    return proof ? this.#authority.signatureRefusal(proof, { purpose: 'review', digest: review.digest, principalId: review.actor.id }) : 'PROOF_MISSING';
  }
  #get(digest: Digest | string): unknown { const r = this.#db.get('SELECT proof FROM review_proofs WHERE digest=?', [digest]); return r ? JSON.parse(String(r['proof'])) : null; }
}

export type SignedTrustOptions = {
  project: string; policyVersion: string; authority: Authority; directory: Directory; proofs: Pick<ReviewProofs, 'refusal'>; clock: Clock;
  /** Read again for every question. If they cannot be read, nothing may be used. */
  rights: { decisions: (sourceKey: string) => RightsDecision[]; ledger: () => LedgerEntry[]; purpose: string };
};

/**
 * Trust that rests on signatures and on rights as they stand now. A decision counts when an approver signed it and may
 * still take each of its actions. A review counts when a principal with the review role signed it, and nobody who answers
 * to the same controller wrote what it judges. Two sessions of one account are therefore never independent.
 */
export function signedTrust(o: SignedTrustOptions): Trust {
  const decision = (d: Decision) => o.authority.isAuthentic(d) && d.actions.length > 0 && d.actions.every((a) => o.authority.mayDecide(d.actor.id, a));
  const review = (r: Review) => {
    const reviewer = o.directory.get(r.actor.id), author = o.directory.get(r.authorId);
    return !!reviewer?.active && reviewer.roles.includes('review') && !!author && author.controller !== reviewer.controller && o.proofs.refusal(r) === null;
  };
  return {
    project: o.project, policyVersion: o.policyVersion,
    isAuthentic: (r) => (r.kind === 'Decision' ? decision(r) : r.kind === 'Review' ? review(r) : false),
    independent: (reviewer, writers) => { const me = o.directory.get(reviewer); return !!me && writers.every((w) => { const x = o.directory.get(w); return !!x && x.controller !== me.controller; }); },
    mayUse: (source: SourceRef, key: string, file: string | null, now: string) =>
      (!!file || !namesBytes(o.rights.ledger())) && evaluateRights(o.rights.decisions(key), o.rights.ledger(), { sourceKey: key, revision: source.revision, use: 'retrieval', purpose: o.rights.purpose, now, ...(file ? { contentDigest: file } : {}) }).allowed,
  };
}
