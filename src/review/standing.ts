/** Whether a review still holds, and what it amounts to. Ask at every use. */
import type { Sha256Digest } from '#shared';
import { signatureIssue, type KeyResolver, type Signed } from '../runner/index.ts';
import { independenceOf, type PrincipalLookup } from './identity.ts';
import type { Bindings, ReviewRecord } from './review.ts';

export type Invalidation = 'REVIEW_TAMPERED' | 'REVIEW_FORGED' | 'REVIEW_UNTRUSTED' | 'REVIEW_REVOKED' | 'REVIEW_NOT_YET_VALID' | 'REVIEW_EXPIRED' | 'PATCH_CHANGED' | 'CASE_CHANGED' | 'BASE_CHANGED' | 'TOOLCHAIN_CHANGED' | 'POLICY_CHANGED' | 'AUTHORIZATION_CHANGED' | 'HIDDEN_TESTS_CHANGED' | 'REVIEWER_INVALID';
export interface Situation { bindings: Bindings; now: string; keys: KeyResolver; directory: PrincipalLookup; isRevoked(review: Sha256Digest): boolean; /** Which principal a key belongs to. */ keyOwner(keyId: string): string | null }

/** Null when the review still covers exactly this situation. */
export function invalidation(review: Signed<ReviewRecord>, s: Situation): Invalidation | null {
  const bad = signatureIssue(review, s.keys);
  if (bad) return bad.code === 'RECEIPT_TAMPERED' ? 'REVIEW_TAMPERED' : bad.code === 'RECEIPT_FORGED' ? 'REVIEW_FORGED' : 'REVIEW_UNTRUSTED';
  const r = review.body;
  // Any trusted key would verify, so the key must belong to the named reviewer.
  if (s.keyOwner(review.keyId) !== r.reviewer.principalId) return 'REVIEW_FORGED';
  if (s.isRevoked(review.digest)) return 'REVIEW_REVOKED';
  const identity = independenceOf(r.author, r.reviewer, s.directory);
  if (!identity.ok || identity.independence !== r.independence) return 'REVIEWER_INVALID';
  if (s.now < r.createdAt) return 'REVIEW_NOT_YET_VALID';
  if (s.now >= r.expiresAt) return 'REVIEW_EXPIRED';
  const [then, now] = [r.bindings, s.bindings];
  if (then.change !== now.change) return 'PATCH_CHANGED';
  if (then.case !== now.case) return 'CASE_CHANGED';
  if (then.base !== now.base) return 'BASE_CHANGED';
  if (then.conditions === null || then.conditions !== now.conditions) return 'TOOLCHAIN_CHANGED';
  if (then.policyVersion !== now.policyVersion) return 'POLICY_CHANGED';
  if (then.authorization !== now.authorization) return 'AUTHORIZATION_CHANGED';
  return then.hidden === now.hidden ? null : 'HIDDEN_TESTS_CHANGED';
}

/**
 * Two separate facts. `sessionReview` says that a fresh session replayed the change. `formalApproval` says that a
 * principal with another controller did. The first never turns into the second.
 */
export interface Standing { sessionReview: 'accepted' | 'rejected' | 'none'; formalApproval: 'accepted' | 'rejected' | 'none'; invalid: { review: string; why: Invalidation }[] }

export function standing(reviews: readonly Signed<ReviewRecord>[], s: Situation): Standing {
  const out: Standing = { sessionReview: 'none', formalApproval: 'none', invalid: [] };
  for (const review of reviews) {
    const why = invalidation(review, s);
    // A rejection of this exact change stays visible after it expires; a second reviewer cannot outvote it.
    const kept = why === null || (why === 'REVIEW_EXPIRED' && review.body.verdict === 'reject' && review.body.bindings.change === s.bindings.change);
    if (why) out.invalid.push({ review: review.body.reviewId, why });
    if (!kept || review.body.verdict === 'insufficient_evidence') continue;
    const field = review.body.independence === 'independent_principal' ? 'formalApproval' : 'sessionReview';
    if (review.body.verdict === 'reject') out[field] = 'rejected';
    else if (out[field] === 'none') out[field] = 'accepted';
  }
  return out;
}
