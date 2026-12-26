import { SENSITIVITIES, type Sensitivity } from './contract.ts';
import type { Access, Authorizer, InferenceUse } from './gateway.ts';

/** The parts of Session 04's PolicyEngine (#4) that inference uses, written as a shape until it is merged. */
export interface InferencePolicyEngine {
  authorize(signed: { request: unknown; proof: unknown }):
    | { allowed: true; budgetKey: string | null; receipt: { entry: { digest: string } }; request: { taskId: string; capability: string; resource: { type: string; id: string; dataClass: string } } }
    | { allowed: false; code: string };
  recheck(receiptDigest: string): string | null;
}
/** The most sensitive prompt that each data class covers. A class that is not listed never reaches a model. */
export const DATA_CLASS_LIMIT: Readonly<Record<string, Sensitivity>> = { public_source: 'public', internal_engineering: 'internal', ci_evidence: 'internal', task_state: 'internal', research_restricted: 'confidential' };

export type PolicyAuthorizerOptions = {
  engine: InferencePolicyEngine;
  /** Whether a recorded rights decision still covers this model. Rights are not part of the engine. */
  rightsValid: Authorizer['rightsValid'];
  /** Whether a person reviewed this exact high-risk use. Without it, high risk always stops. */
  humanReviewed?: (use: InferenceUse) => boolean;
};

/**
 * Uses the signed request that came with the call. It must name `inference.local`, this task and one
 * registered model; the engine's hold then becomes the gateway's own reservation.
 */
export function policyAuthorizer(o: PolicyAuthorizerOptions): Authorizer {
  const no = (reason: string, holdKey: string | null = null): Access => ({ allowed: false, reason, humanReviewed: false, holdKey });
  return {
    rightsValid: o.rightsValid,
    authorize(use, authorization) {
      if (typeof authorization !== 'object' || authorization === null || !('request' in authorization) || !('proof' in authorization)) return no('REQUEST_INVALID');
      const verdict = o.engine.authorize({ request: authorization.request, proof: authorization.proof });
      if (verdict.allowed !== true) return no(verdict.code);
      const { request: r, budgetKey } = verdict;
      // The signature proves what was asked. These checks prove that this call is the same thing.
      const limit = DATA_CLASS_LIMIT[r.resource.dataClass];
      if (r.capability !== 'inference.local' || r.resource.type !== 'model' || r.taskId !== use.taskId) return no('REQUEST_MISMATCH', budgetKey);
      if (limit === undefined || SENSITIVITIES.indexOf(use.sensitivity) > SENSITIVITIES.indexOf(limit)) return no('DATA_CLASS_MISMATCH', budgetKey);
      return { allowed: true, reason: 'ALLOWED', humanReviewed: o.humanReviewed?.(use) === true, localOnly: true, models: [r.resource.id], holdKey: budgetKey, stillValid: () => o.engine.recheck(verdict.receipt.entry.digest) === null };
    },
  };
}
