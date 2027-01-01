import { compileSchema } from '#shared';
import type { Attestation } from '../../security/index.ts';
import { IntakeError, byText, digestOf } from './canonical.ts';
import type { PairTrust } from './pair-review.ts';
import type { RightsDecision } from './types.ts';

/** What a reviewer signs for rights: a list of exact decisions, each by its digest. One signature can cover many documents. */
export type RightsApproval = { schemaVersion: 'intake-rights-approval/1'; project: string; policyVersion: string; reviewer: string; decisions: string[]; digest: string };
export type SignedRightsApproval = { approval: RightsApproval; proof: Attestation; withdrawal?: Attestation };

const text = { type: 'string', minLength: 1, pattern: '\\S' }, sha = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const closed = (properties: Record<string, object>, optional: string[] = []) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties).filter((key) => !optional.includes(key)), properties });
const shape = compileSchema(closed({
  approval: closed({ schemaVersion: { const: 'intake-rights-approval/1' }, project: text, policyVersion: text, reviewer: text, decisions: { type: 'array', minItems: 1, items: sha }, digest: sha }),
  proof: { type: 'object' }, withdrawal: { type: 'object' },
}, ['withdrawal']));

/** Every field of the decision counts, so a changed revision, use, purpose, project or date needs a new signature. */
export const decisionDigest = (d: RightsDecision): string => digestOf(d);
export const rightsWithdrawalOf = (approval: Pick<RightsApproval, 'digest'>): string => digestOf({ withdraws: 'RightsApproval', digest: approval.digest });
const withdrawnDecision = (reviewer: string, digest: string) => digestOf({ withdraws: 'RightsDecision', reviewer, digest });
const mark = (reviewer: string, decision: string): string => `${reviewer} ${decision}`;

/** Withdraw the exact decisions too, so another copy of an earlier approval cannot revive them. */
export function withdrawnRightsIn(approvals: readonly unknown[], t: PairTrust): string[] {
  return approvals.flatMap((x) => {
    if (shape(x).length) return [];
    const { approval: { digest, ...body }, withdrawal } = x as SignedRightsApproval;
    if (!withdrawal || body.project !== t.project || digestOf(body) !== digest) return [];
    try {
      return t.signatureRefusal(withdrawal, { purpose: 'revocation', digest: rightsWithdrawalOf({ digest }), principalId: body.reviewer }) === null
        ? [digest, ...body.decisions.map((d) => withdrawnDecision(body.reviewer, d))] : [];
    } catch { return []; }
  });
}

/** Which decisions somebody signed. An approval with any fault signs nothing and is counted by reason. */
export function signedDecisions(approvals: readonly unknown[], t: PairTrust): { has: (d: RightsDecision) => boolean; isWithdrawn: (d: RightsDecision) => boolean; refused: Record<string, number> } {
  const signed = new Set<string>(), withdrawn = new Set([...(t.withdrawn ?? []), ...withdrawnRightsIn(approvals, t)]), refused: Record<string, number> = {};
  for (const x of approvals) {
    const no = refusal(x, t, withdrawn);
    if (no) { refused[no] = (refused[no] ?? 0) + 1; continue; }
    const { approval: a } = x as SignedRightsApproval;
    for (const d of a.decisions) signed.add(mark(a.reviewer, d));
  }
  const isWithdrawn = (d: RightsDecision) => withdrawn.has(withdrawnDecision(d.reviewer, decisionDigest(d)));
  return { has: (d) => !isWithdrawn(d) && signed.has(mark(d.reviewer, decisionDigest(d))), isWithdrawn, refused };
}

function refusal(x: unknown, t: PairTrust, withdrawn: ReadonlySet<string>): string | null {
  if (shape(x).length) return 'malformed';
  const { approval: { digest, ...body }, proof } = x as SignedRightsApproval;
  if (digestOf(body) !== digest) return 'digest_differs';
  if (body.project !== t.project) return 'other_project';
  if (body.policyVersion !== t.policyVersion) return 'other_policy';
  if (withdrawn.has(digest)) return 'withdrawn';
  try { return t.signatureRefusal(proof, { purpose: 'review', digest, principalId: body.reviewer }) === null ? null : 'signature_refused'; } catch { return 'signature_refused'; }
}

/** The unsigned approval for these decisions. The reviewer reads the decisions themselves, and signs the digest that is returned here. */
export function draftRightsApproval(decisions: readonly RightsDecision[], reviewer: string, t: PairTrust): RightsApproval {
  if (!t.directory.get(reviewer)) throw new IntakeError('the reviewer is not in the list of principals');
  if (!decisions.length || decisions.some((d) => d.verdict !== 'allow' || d.reviewer !== reviewer)) throw new IntakeError('an approval covers only approvals that name this reviewer');
  const body = { schemaVersion: 'intake-rights-approval/1' as const, project: t.project, policyVersion: t.policyVersion, reviewer, decisions: [...new Set(decisions.map(decisionDigest))].sort(byText) };
  return { ...body, digest: digestOf(body) };
}
