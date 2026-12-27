import { digestOf } from '../contracts.ts';
import { credentialGap, profileGaps } from '../security/access.ts';
import { parseProfile } from '../security/profile.ts';
import type { RequestQuota } from '../security/quota.ts';
import type { ConnectorOptions } from './connector.ts';
import type { Environment } from './types.ts';

export type Preflight = {
  operation: string; target: string; environment: Environment;
  /** Everything but the answer of Cloudflare is in place. This is no qualification. */
  ready: boolean;
  /** What an owner or operator has to add, in words. It names permissions and kinds, and no account, token or resource. */
  missing: string[];
  /** Each single read also needs a signed approval. */
  approval: 'grant' | 'exact';
};

/**
 * Says for each operation and target what is still missing, before anything is sent. It asks the same
 * rules as a call. For the operator of a host only: a client must not learn what it is not allowed to do.
 */
export function preflight(options: Pick<ConnectorOptions, 'registry' | 'profile' | 'authorization' | 'credentials' | 'clock' | 'graphql'>, quota?: RequestQuota): Preflight[] {
  const { registry, authorization, credentials, clock, graphql } = options;
  const profile = parseProfile(options.profile);
  const limits = quota?.report();
  return registry.operations.flatMap((op) => profile.targets.map((t): Preflight => {
    const gap = credentialGap(op, t, profile.project, credentials.describe(t.credentialRef), clock.nowMs());
    const use = { operationId: op.id, operationDigest: registry.digestOf(op.id), capability: op.capability, approval: op.approval, target: t.alias, environment: t.environment, resourceId: `cloudflare/${profile.project}/${op.id}:${t.alias}`, inputDigest: digestOf(null) };
    const left = limits?.find((q) => q.project === profile.project && q.accountId === t.accountId && q.environment === t.environment && q.binding === authorization.binding);
    const missing = [
      ...profileGaps(op, t), ...(gap ? [gap.missing] : []),
      ...(authorization.project !== profile.project || !authorization.visible(use) ? [`a current grant with ${op.capability} for this operation and target`] : []),
      ...(op.request.protocol === 'graphql' && !graphql ? ['a GraphQL transport'] : []),
      ...(limits && !(left && !left.closed && left.remaining > 0) ? ['a request budget with room for this grant'] : []),
    ];
    return { operation: op.id, target: t.alias, environment: t.environment, ready: missing.length === 0, missing, approval: op.approval === 'exact' ? 'exact' : 'grant' };
  }));
}
