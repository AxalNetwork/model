import { compileSchema, nowUtc, type Clock } from '#shared';
import { attestationRefusal, parseDirectory, type Attestation, type Directory, type Purpose } from '../../security/index.ts';
import { IntakeError, byText, digestOf, utcMs } from './canonical.ts';
import type { Scope } from './provenance.ts';
import type { RegisterRow } from './types.ts';

/** What a reviewer signs: which pairs of rows are one source, in one register, for one purpose, for a limited time. */
export type PairReview = {
  schemaVersion: 'intake-pair-review/1'; project: string; purpose: string; policyVersion: string;
  /** Of all rows of both lists. Any other register needs a new review. */ register: string;
  /** Of the approved and excluded folders. */ scope: string;
  preparedBy: string; preparerController: string; reviewer: string; reviewerController: string;
  decidedAt: string; expiresAt: string;
  pairs: { resourceRow: string; evidenceRow: string; verdict: 'accept' | 'reject'; /** Where the reviewer looked. Private. */ evidence: string[] }[];
  digest: string;
};
export type SignedPairReview = { review: PairReview; proof: Attestation; /** The reviewer took it back. */ withdrawal?: Attestation };
/** Whose signatures count. A host with a policy engine passes the engine's own check. */
export type PairTrust = {
  project: string; policyVersion: string; directory: Directory; clock: Clock;
  signatureRefusal: (proof: unknown, expected: { purpose: Purpose; digest: string; principalId: string }) => string | null;
  /** Reviews that the operator no longer accepts, by digest. */ withdrawn?: ReadonlySet<string>;
  /** What a rights decision has to show here. Without it, unknown names and unsigned decisions are only counted. */ rights?: 'known' | 'signed';
};
export type PairContext = { register: string; scope: string; purpose: string; asOf: string };
export type PairRefusal =
  | 'unsigned' | 'nobody_to_verify' | 'malformed' | 'digest_differs' | 'other_project' | 'other_purpose' | 'other_policy' | 'other_scope' | 'other_register'
  | 'reviewer_unknown' | 'preparer_unknown' | 'controller_differs' | 'reviewer_not_independent' | 'not_a_reviewer' | 'signature_refused' | 'withdrawn' | 'not_yet_effective' | 'expired'
  | 'no_such_candidate' | 'conflicting';
export type VerifiedPairs = { pairs: { resourceRow: string; evidenceRow: string; verdict: 'accept' | 'reject'; review: string; /** When that review ends. */ until: string }[]; refused: { index: number; reason: PairRefusal }[] };

/** In no order, so that moving rows changes nothing. A repeated row does. */
export const registerDigest = (resources: readonly RegisterRow[], evidence: readonly RegisterRow[]): string => digestOf({ resource: resources.map((r) => r.rowDigest).sort(byText), evidence: evidence.map((r) => r.rowDigest).sort(byText) });
export const scopeDigest = (s: Scope): string => digestOf({ approved: [...s.approvedFolders].sort(byText), excluded: [...s.excludedFolders].sort(byText) });
/** What a reviewer signs, with the purpose `revocation`, to take a review back. */
export const pairWithdrawalOf = (r: Pick<PairReview, 'digest'>): string => digestOf({ withdraws: 'PairReview', digest: r.digest });
export const sealPairReview = (r: Omit<PairReview, 'digest' | 'schemaVersion'>): PairReview => { const body = { schemaVersion: 'intake-pair-review/1' as const, ...r }; return { ...body, digest: digestOf(body) }; };

const text = { type: 'string', minLength: 1, pattern: '\\S' }, sha = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const closed = (properties: Record<string, object>, optional: string[] = []) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties).filter((k) => !optional.includes(k)), properties });
const shape = compileSchema(closed({
  review: closed({
    schemaVersion: { const: 'intake-pair-review/1' }, project: text, purpose: text, policyVersion: text, register: sha, scope: sha, preparedBy: text, preparerController: text, reviewer: text, reviewerController: text, decidedAt: text, expiresAt: text, digest: sha,
    pairs: { type: 'array', minItems: 1, items: closed({ resourceRow: sha, evidenceRow: sha, verdict: { enum: ['accept', 'reject'] }, evidence: { type: 'array', minItems: 1, items: text } }) },
  }),
  proof: { type: 'object' }, withdrawal: { type: 'object' },
}, ['withdrawal']));

/** Only this module fills it. A list that somebody wrote by hand is not in it, and `reconcile` refuses that. */
const VERIFIED = new WeakSet<VerifiedPairs>();
export const isVerified = (v: VerifiedPairs): boolean => VERIFIED.has(v);
export const pairKey = (resourceRow: string, evidenceRow: string): string => `${resourceRow}|${evidenceRow}`;

/** Checks every review as things stand now. It does not read a file and grants no right to do so. */
export function verifyPairReviews(signed: readonly unknown[], trust: PairTrust | null, at: PairContext): VerifiedPairs {
  const out: VerifiedPairs = { pairs: [], refused: [] }, seen = new Set<string>();
  const current = trust ? { ...trust, withdrawn: new Set([...(trust.withdrawn ?? []), ...withdrawnIn(signed, trust)]) } : null;
  signed.forEach((x, index) => {
    const reason = refusal(x, current, at);
    if (reason) { out.refused.push({ index, reason }); return; }
    const { review } = x as SignedPairReview;
    if (seen.has(review.digest)) return; // The same review twice says nothing new.
    seen.add(review.digest);
    for (const { evidence: _e, ...p } of review.pairs) out.pairs.push(Object.freeze({ ...p, review: review.digest, until: review.expiresAt }));
  });
  Object.freeze(out.pairs); Object.freeze(out.refused);
  VERIFIED.add(Object.freeze(out));
  return out;
}

const tookBack = (r: PairReview, withdrawal: unknown, t: PairTrust): boolean => !!withdrawal && t.signatureRefusal(withdrawal, { purpose: 'revocation', digest: pairWithdrawalOf(r), principalId: r.reviewer }) === null;
/** Digests of the reviews in this list that their own reviewer took back, whatever else may be wrong with them. */
export const withdrawnIn = (signed: readonly unknown[], t: PairTrust): string[] => signed.flatMap((x) => {
  if (shape(x).length) return [];
  const { review: r, withdrawal } = x as SignedPairReview, { digest, ...body } = r;
  try { return digestOf(body) === digest && tookBack(r, withdrawal, t) ? [digest] : []; } catch { return []; }
});

function refusal(x: unknown, t: PairTrust | null, at: PairContext): PairRefusal | null {
  // The older form, a line in the config with two names, proves nothing.
  if (!x || typeof x !== 'object' || !('proof' in x)) return 'unsigned';
  if (!t) return 'nobody_to_verify';
  if (shape(x).length) return 'malformed';
  const { review: r, proof, withdrawal } = x as SignedPairReview, { digest, ...body } = r;
  if (digestOf(body) !== digest) return 'digest_differs';
  if (new Set(r.pairs.map((p) => pairKey(p.resourceRow, p.evidenceRow))).size !== r.pairs.length) return 'malformed';
  if (r.project !== t.project || t.directory.project !== t.project) return 'other_project';
  if (r.purpose !== at.purpose) return 'other_purpose';
  if (r.policyVersion !== t.policyVersion) return 'other_policy';
  const reviewer = t.directory.get(r.reviewer), preparer = t.directory.get(r.preparedBy);
  if (!reviewer) return 'reviewer_unknown';
  if (!preparer) return 'preparer_unknown';
  // Who answers for a name is looked up. What the review says about it only has to agree.
  if (reviewer.controller !== r.reviewerController || preparer.controller !== r.preparerController) return 'controller_differs';
  if (reviewer.controller === preparer.controller) return 'reviewer_not_independent';
  if (!reviewer.active || !reviewer.roles.includes('review')) return 'not_a_reviewer';
  try {
    if (t.signatureRefusal(proof, { purpose: 'review', digest, principalId: r.reviewer }) !== null) return 'signature_refused';
    // Anyone may put a line into the file, so a withdrawal that the reviewer did not sign has no effect.
    if (t.withdrawn?.has(digest) || tookBack(r, withdrawal, t)) return 'withdrawn';
  } catch { return 'signature_refused'; }
  try {
    // Both the time of the check and the real time, so that an old `asOf` brings back nothing that has ended.
    const from = utcMs(r.decidedAt), to = utcMs(r.expiresAt), then = utcMs(at.asOf), now = t.clock.nowMs();
    if (to <= from) return 'malformed';
    if (from > Math.min(then, now)) return 'not_yet_effective';
    if (to <= Math.max(then, now)) return 'expired';
  } catch { return 'malformed'; }
  if (r.scope !== at.scope) return 'other_scope';
  if (r.register !== at.register) return 'other_register';
  return null;
}

export type TrustFile = { schemaVersion: 'intake-reviewers/1'; policyVersion: string; directory: unknown; revokedKeys: string[]; revokedPrincipals: string[]; withdrawnReviews: string[]; /** Demanded of every approval of a right. */ rightsDecisions?: 'known' | 'signed' };
const words = { type: 'array', items: text };
const trustShape = compileSchema(closed({ schemaVersion: { const: 'intake-reviewers/1' }, policyVersion: text, directory: { type: 'object' }, revokedKeys: words, revokedPrincipals: words, withdrawnReviews: words, rightsDecisions: { enum: ['known', 'signed'] } }, ['rightsDecisions']));
/** The operator's list of reviewers for a program without a policy engine. `pin` is its digest, which the host sets apart from the file. */
export function openTrust(bytes: Buffer, pin: string, digestOfBytes: (b: Buffer) => string, clock: Clock): PairTrust {
  if (!pin || digestOfBytes(bytes) !== pin) throw new IntakeError('the list of reviewers is not the one that the host approved');
  const f = JSON.parse(bytes.toString('utf8')) as TrustFile;
  if (trustShape(f).length) throw new IntakeError('the list of reviewers is malformed');
  const directory = parseDirectory(f.directory), gone = { key: new Set(f.revokedKeys), principal: new Set(f.revokedPrincipals) };
  return {
    project: directory.project, policyVersion: f.policyVersion, directory, clock, withdrawn: new Set(f.withdrawnReviews), ...(f.rightsDecisions ? { rights: f.rightsDecisions } : {}),
    signatureRefusal: (proof, e) => attestationRefusal(proof, { ...e, directory, nowMs: clock.nowMs(), skewMs: 0, isRevoked: (type, id) => gone[type].has(id) }),
  };
}

export type PairPacket = Pick<PairReview, 'project' | 'purpose' | 'policyVersion' | 'register' | 'scope' | 'preparedBy' | 'preparerController'> & {
  schemaVersion: 'intake-pair-packet/1'; preparedAt: string;
  /** What a reviewer needs to see: both rows and what they share. Private. */
  pairs: { resourceRow: string; evidenceRow: string; resource: RegisterRow; evidence: RegisterRow; signals: Record<string, boolean> }[];
};
export function pairPacket(candidates: readonly { resource: RegisterRow; evidence: RegisterRow; signals: Record<string, boolean> }[], at: PairContext, trust: PairTrust, preparedBy: string): PairPacket {
  const preparer = trust.directory.get(preparedBy);
  if (!preparer) throw new IntakeError('the preparer is not in the list of principals');
  return {
    schemaVersion: 'intake-pair-packet/1', project: trust.project, purpose: at.purpose, policyVersion: trust.policyVersion, register: at.register, scope: at.scope, preparedBy, preparerController: preparer.controller, preparedAt: nowUtc(trust.clock),
    pairs: candidates.map((c) => ({ resourceRow: c.resource.rowDigest, evidenceRow: c.evidence.rowDigest, resource: c.resource, evidence: c.evidence, signals: c.signals })),
  };
}
/** The unsigned review for the pairs that a reviewer decided. Pairs left out stay open. */
export function draftPairReview(p: PairPacket, o: { reviewer: string; decidedAt: string; expiresAt: string; pairs: PairReview['pairs'] }, trust: PairTrust): PairReview {
  const known = new Set(p.pairs.map((x) => pairKey(x.resourceRow, x.evidenceRow))), reviewer = trust.directory.get(o.reviewer);
  if (!reviewer) throw new IntakeError('the reviewer is not in the list of principals');
  if (o.pairs.some((x) => !known.has(pairKey(x.resourceRow, x.evidenceRow)))) throw new IntakeError('a decision names a pair that is not in the packet');
  const { project, purpose, policyVersion, register, scope, preparedBy, preparerController } = p;
  return sealPairReview({ project, purpose, policyVersion, register, scope, preparedBy, preparerController, reviewer: o.reviewer, reviewerController: reviewer.controller, decidedAt: o.decidedAt, expiresAt: o.expiresAt, pairs: o.pairs });
}
