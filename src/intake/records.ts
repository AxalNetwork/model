import { decisionRefusal, type Decision, type SourceRef } from '#shared';
import { USES, type RightsDecision, type Use } from './types.ts';

/** The shared `Decision.actions` name for each use. */
export const RIGHTS_ACTIONS: Record<Use, string> = {
  storage: 'rights.store', indexing: 'rights.index', retrieval: 'rights.retrieve',
  commercial_use: 'rights.commercial', training: 'rights.train', redistribution: 'rights.redistribute',
};

/**
 * Turns one shared rights Decision about one SourceRef into the per-use form the gate evaluates.
 * An approval must still be valid now. A refusal carries over even after it lapses.
 */
export function rightsFromDecision(d: Decision, source: SourceRef, ctx: { sourceKey: string; purpose: string; now: string }): RightsDecision[] {
  if (d.decisionType !== 'rights' || d.subject.id !== source.id || d.subject.digest !== source.digest) return [];
  // The contract lets only an approval name actions, so a refusal covers every use.
  const deny = d.outcome === 'denied' || d.outcome === 'revoked';
  const uses = deny ? USES : USES.filter((u) => d.actions.includes(RIGHTS_ACTIONS[u]));
  return uses.flatMap((use) => {
    if (!deny && (d.expiresAt === null || decisionRefusal(d, { subject: source, action: RIGHTS_ACTIONS[use], policyVersion: d.policyVersion, now: ctx.now }))) return [];
    return [{
      id: `${d.id}:${use}`, sourceKey: ctx.sourceKey, revision: source.revision, use, verdict: deny ? 'deny' as const : 'allow' as const, purpose: ctx.purpose,
      evidence: [d.digest], preparedBy: d.requestedBy, reviewer: d.actor.id, decidedAt: d.createdAt, expiresAt: d.expiresAt ?? d.createdAt,
    }];
  });
}
