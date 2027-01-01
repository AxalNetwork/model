import { utcMs } from './canonical.ts';
import type { PairTrust } from './pair-review.ts';
import { signedDecisions } from './rights-approval.ts';
import type { RightsDecision } from './types.ts';

export type RightsReviewers = {
  /** What may still be used. Every denial is in it, whoever made it. */ decisions: RightsDecision[];
  /** Approvals that give no right, by reason. */ refused: Partial<Record<'other_project' | 'reviewer_not_independent' | 'not_a_reviewer' | 'reviewer_unknown' | 'project_not_named' | 'unsigned' | 'withdrawn' | 'inactive_decision', number>>;
  /** Approvals that count although nobody can say whether two different people made them. */ unproven: number;
  /** Approvals that count although nobody signed them. Whoever can write the config can write any name into them. */ unsigned: number;
  /** Signed lists of approvals that are worth nothing, by reason. */ refusedSignatures: Record<string, number>;
};
/** `known`: both names are in the list, and the project is named. `signed`: the reviewer also signed exactly this decision. */
export type RightsProof = 'known' | 'signed';

function liveDecision(d: RightsDecision, now: number): boolean {
  try { return utcMs(d.decidedAt) <= now && now < utcMs(d.expiresAt); } catch { return false; }
}

/**
 * `evaluateRights` only sees two names, and one person can have two. Here the list of principals says who answers for each name.
 * Without the list nothing can be shown, which is counted. The list itself can demand more, and so can the config. Neither can take back
 * what the other one demands, because the host pins the list and not the config.
 */
export function checkRightsReviewers(decisions: readonly RightsDecision[], trust: PairTrust | null, o: { strict?: boolean | undefined; approvals?: readonly unknown[] | undefined } = {}): RightsReviewers {
  const signed = trust ? signedDecisions(o.approvals ?? [], trust) : null, mustSign = trust?.rights === 'signed', strict = !!o.strict || trust?.rights !== undefined;
  const out: RightsReviewers = { decisions: [], refused: {}, unproven: 0, unsigned: 0, refusedSignatures: signed?.refused ?? {} };
  for (const d of decisions) {
    // A refusal needs no proof. Dropping one would open what somebody closed.
    if (d.verdict !== 'allow') { out.decisions.push(d); continue; }
    const reviewer = trust?.directory.get(d.reviewer), preparer = trust?.directory.get(d.preparedBy), has = !!signed?.has(d);
    const no = signed?.isWithdrawn(d) ? 'withdrawn'
      : trust && d.project !== undefined && d.project !== trust.project ? 'other_project'
      : reviewer && preparer && reviewer.controller === preparer.controller ? 'reviewer_not_independent'
      : reviewer && (!reviewer.active || !reviewer.roles.includes('review')) ? 'not_a_reviewer'
      : strict && !(reviewer && preparer) ? 'reviewer_unknown'
      : strict && d.project === undefined ? 'project_not_named'
      : mustSign && !has ? 'unsigned'
      : mustSign && trust && !liveDecision(d, trust.clock.nowMs()) ? 'inactive_decision' : null;
    if (no) { out.refused[no] = (out.refused[no] ?? 0) + 1; continue; }
    if (!reviewer || !preparer) out.unproven++;
    if (!has) out.unsigned++;
    out.decisions.push(d);
  }
  return out;
}
