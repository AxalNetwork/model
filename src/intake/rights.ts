import { utcMs } from './canonical.ts';
import { USES, type Revocation, type RightsDecision, type Use } from './types.ts';

export type RightsVerdict = { allowed: boolean; reason: string; decisionIds: string[] };
export type RightsQuery = { sourceKey: string; revision: string; contentDigest?: string; use: Use; purpose: string; now: string };

/** A use is meaningless without the ones below it: an index stores text, and retrieval reads the index. */
const REQUIRES: Record<Use, Use[]> = {
  storage: [], indexing: ['storage'], retrieval: ['storage', 'indexing'],
  commercial_use: [], training: ['storage'], redistribution: [],
};

export function validateDecision(d: RightsDecision): string[] {
  const bad: string[] = [];
  if (!d.id) bad.push('missing_id');
  if (!USES.includes(d.use)) bad.push('unknown_use');
  if (d.verdict !== 'allow' && d.verdict !== 'deny') bad.push('unknown_verdict');
  if (!d.revision) bad.push('missing_revision');
  if (!d.purpose) bad.push('missing_purpose');
  if (!Array.isArray(d.evidence) || !d.evidence.some((e) => typeof e === 'string' && e.trim())) bad.push('missing_evidence');
  if (!d.reviewer?.trim() || !d.preparedBy?.trim()) bad.push('missing_reviewer');
  else if (d.reviewer.trim().toLowerCase() === d.preparedBy.trim().toLowerCase()) bad.push('self_approved');
  try { if (utcMs(d.expiresAt) <= utcMs(d.decidedAt)) bad.push('expiry_before_decision'); } catch { bad.push('bad_time'); }
  return bad;
}

export function isRevoked(revocations: readonly Revocation[], q: { sourceKey: string; contentDigest?: string; use: Use }): boolean {
  return revocations.some((r) => (r.sourceKey === q.sourceKey || (!!r.contentDigest && r.contentDigest === q.contentDigest))
    // A use nobody recognises, from a hand-edited ledger, withdraws everything rather than nothing.
    && (r.uses === 'all' || r.uses.includes(q.use) || r.uses.some((u) => !USES.includes(u)) || REQUIRES[q.use].some((u) => (r.uses as Use[]).includes(u))));
}

function evaluateOne(decisions: readonly RightsDecision[], q: RightsQuery): RightsVerdict {
  const now = utcMs(q.now);
  const mine = decisions.filter((d) => d.sourceKey === q.sourceKey && d.use === q.use);
  const no = (reason: string, ids: string[] = []): RightsVerdict => ({ allowed: false, reason, decisionIds: ids });
  // Any denial wins, whatever its revision, purpose, expiry or form: a refusal is never outvoted or outlived.
  const denied = mine.filter((d) => d.verdict !== 'allow');
  if (denied.length) return no('denied', denied.map((d) => d.id));
  if (!mine.length) return no('unknown');
  let reason = 'unknown';
  for (const d of mine) {
    if (validateDecision(d).length) reason = 'invalid_decision';
    else if (d.revision !== q.revision) reason = 'revision_not_reviewed';
    else if (d.purpose !== q.purpose) reason = 'purpose_not_covered';
    else if (utcMs(d.decidedAt) > now) reason = 'not_yet_effective';
    else if (utcMs(d.expiresAt) <= now) reason = 'expired';
    else return { allowed: true, reason: 'allowed', decisionIds: [d.id] };
  }
  return no(reason, mine.map((d) => d.id));
}

/** Unknown means denied. Allowed needs a live, reviewed, revision-bound decision for the use and every use it rests on. */
export function evaluateRights(decisions: readonly RightsDecision[], revocations: readonly Revocation[], q: RightsQuery): RightsVerdict {
  if (isRevoked(revocations, q)) return { allowed: false, reason: 'revoked', decisionIds: [] };
  const ids: string[] = [];
  for (const use of [...REQUIRES[q.use], q.use]) {
    const v = evaluateOne(decisions, { ...q, use });
    if (!v.allowed) return use === q.use ? v : { ...v, reason: `${use}_${v.reason}` };
    ids.push(...v.decisionIds);
  }
  return { allowed: true, reason: 'allowed', decisionIds: ids };
}
