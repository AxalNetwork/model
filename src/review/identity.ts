/** Who reviewed, and how independent that is. Session 04 owns the real directory and keys (#4). */

/** Structurally the parts of Session 04's `Principal` that a review needs. */
export interface ReviewPrincipal { id: string; active: boolean; roles: readonly string[]; /** The person or organisation that can make this principal act. */ controller: string }
export interface PrincipalLookup { get(id: string): ReviewPrincipal | undefined }

/** One party in one session. The model name is recorded for information and proves nothing. */
export interface Party { principalId: string; session: string; model: string | null }

/**
 * - independent_principal: another principal that another controller answers for.
 * - independent_session: a fresh session or principal under the same controller. Useful, and not formal approval.
 */
export type Independence = 'independent_principal' | 'independent_session';
export type IdentityRefusal = 'SELF_REVIEW' | 'PRINCIPAL_UNKNOWN' | 'PRINCIPAL_INACTIVE' | 'ROLE_NOT_PERMITTED';

export function independenceOf(author: Party, reviewer: Party, directory: PrincipalLookup): { ok: true; independence: Independence } | { ok: false; code: IdentityRefusal } {
  const [a, r] = [directory.get(author.principalId), directory.get(reviewer.principalId)];
  if (author.principalId === reviewer.principalId || author.session === reviewer.session) return { ok: false, code: 'SELF_REVIEW' };
  if (!a || !r) return { ok: false, code: 'PRINCIPAL_UNKNOWN' };
  if (!r.active) return { ok: false, code: 'PRINCIPAL_INACTIVE' };
  if (!r.roles.includes('review') || r.roles.includes('write')) return { ok: false, code: 'ROLE_NOT_PERMITTED' };
  return { ok: true, independence: a.controller === r.controller ? 'independent_session' : 'independent_principal' };
}
