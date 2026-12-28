import type { PairTrust } from './pair-review.ts';
import type { RightsDecision } from './types.ts';

export type RightsReviewers = {
  /** What may still be used. Every denial is in it, whoever made it. */ decisions: RightsDecision[];
  /** Approvals that give no right, by reason. */ refused: Partial<Record<'other_project' | 'reviewer_not_independent' | 'not_a_reviewer' | 'reviewer_unknown' | 'project_not_named', number>>;
  /** Approvals that count although nobody can say whether two different people made them. */ unproven: number;
};

/**
 * `evaluateRights` only sees two names, and one person can have two. Here the list of principals says who answers for each name.
 * Without the list nothing can be shown, which is counted. With `strict` an approval has to be shown to be independent.
 * The decisions are not signed: whoever can write the config can write any name into it.
 */
export function checkRightsReviewers(decisions: readonly RightsDecision[], trust: PairTrust | null, strict = false): RightsReviewers {
  const out: RightsReviewers = { decisions: [], refused: {}, unproven: 0 };
  for (const d of decisions) {
    // A refusal needs no proof. Dropping one would open what somebody closed.
    if (d.verdict !== 'allow') { out.decisions.push(d); continue; }
    const reviewer = trust?.directory.get(d.reviewer), preparer = trust?.directory.get(d.preparedBy);
    const no = trust && d.project !== undefined && d.project !== trust.project ? 'other_project'
      : reviewer && preparer && reviewer.controller === preparer.controller ? 'reviewer_not_independent'
      : reviewer && (!reviewer.active || !reviewer.roles.includes('review')) ? 'not_a_reviewer'
      : strict && !(reviewer && preparer) ? 'reviewer_unknown'
      : strict && d.project === undefined ? 'project_not_named' : null;
    if (no) { out.refused[no] = (out.refused[no] ?? 0) + 1; continue; }
    if (!reviewer || !preparer) out.unproven++;
    out.decisions.push(d);
  }
  return out;
}
