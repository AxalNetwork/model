import { digestOf, nowUtc, type Clock } from '../contracts.ts';
import { requestId, type Attestation, type AuthorizationRequest, type CapabilityGrant, type DataClass, type PolicyEngine, type Resource } from '../../../security/index.ts';
import type { AuthorizationPort, Use } from '../architecture/types.ts';

export type Approval = NonNullable<AuthorizationRequest['approval']>;
export type EnginePortOptions = {
  engine: PolicyEngine;
  /** The connector project that this port serves. It is part of every resource id, so a grant holds for one project. */
  project: string;
  /** The grant that the host chose for this principal and task. */
  grant: CapabilityGrant;
  /** Signs a request digest with the key of the grantee. The key stays with the host. */
  sign: (digest: string) => Attestation;
  repository: string;
  clock: Clock;
  /** Unique for each start of the host. A request id works once. */
  runId: string;
  /** Finds the signed decision for one exact read. */
  approvalFor?: (use: Use) => Approval | null;
};

/** Every resource of the connector is internal engineering data. Pass this to the engine's `classify` for these ids. */
export const classifyCloudflare = (r: Resource): DataClass | null => ((r.type === 'tool' && r.id.startsWith('cloudflare/')) || r.type === 'artifact' ? 'internal_engineering' : null);

/** The resource that a grant or a request names for one use. An exact read is an artifact, because its approval names that artifact. */
export const resourceOf = (use: Pick<Use, 'approval' | 'resourceId'>): Resource => ({ type: use.approval === 'exact' ? 'artifact' : 'tool', id: use.resourceId });

/** Binds the connector to the authorization broker of #4. */
export function engineAuthorization(o: EnginePortOptions): AuthorizationPort {
  const { engine, grant } = o;
  let sequence = 0;
  // The cost is null, which the engine reads as unknown and never as zero. How many requests a read needs
  // is not known here. `ledgerBudget` reserves the money for each request instead, and one layer only may
  // hold it. If the policy demands a cost for these capabilities, the engine refuses with COST_REQUIRED.
  const request = (use: Use, approval: Approval | null, id: string): AuthorizationRequest => ({
    schemaVersion: '1.0.0', kind: 'AuthorizationRequest', id, project: engine.project, repository: o.repository, sourceSha: grant.sourceSha, taskId: grant.taskId, policyVersion: engine.policy.version,
    principalId: grant.granteeId, capability: use.capability, resource: { ...resourceOf(use), dataClass: 'internal_engineering' }, grantId: grant.id, approval, fence: null, cost: null, issuedAt: nowUtc(o.clock),
  });
  return {
    project: o.project,
    binding: digestOf({ principal: grant.granteeId, grant: grant.id, task: grant.taskId, project: o.project }),
    authorize(use) {
      // A person approved one read. The engine counts the uses of a grant over all processes and restarts,
      // so a grant for one use is what keeps the approval from being used again.
      if (use.approval === 'exact' && grant.capabilities.includes(use.capability) && grant.maxUses !== 1) return { allowed: false, code: 'APPROVAL_NOT_SINGLE_USE' };
      const r = request(use, use.approval === 'exact' ? o.approvalFor?.(use) ?? null : null, requestId('cloudflare', o.project, o.runId, ++sequence));
      const verdict = engine.authorize({ request: r, proof: o.sign(digestOf(r)) });
      return verdict.allowed ? { allowed: true, receipt: verdict.receipt.entry.digest } : { allowed: false, code: verdict.code };
    },
    recheck: (receipt) => engine.recheck(receipt),
    visible(use) {
      // Which exact read is meant is known only at the call, so for these the grant's capability decides.
      if (use.approval === 'exact') return grant.maxUses === 1 && grant.capabilities.includes(use.capability) && grant.expiresAt > nowUtc(o.clock);
      return engine.preview(request(use, null, requestId('cloudflare-preview', o.project, use.resourceId))) === null;
    },
    record: (entry) => engine.audit.append('tool', entry).entry.digest,
  };
}
