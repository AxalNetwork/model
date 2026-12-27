import { AxalError, digestOf } from '#shared';
import type { MockExecutor, Plan, Step } from './contract.ts';
import { admissionBlockers, type AdmissionContext, type ReleaseEvidence } from './admission.ts';
import { stateDigest } from './state.ts';
import { assertPlan, deriveSteps } from './plan.ts';

/** The endpoint each step stands for. For the reader of a preview: nothing here is sent. */
const ENDPOINTS: Record<Step['action'], string> = {
  upload_version: 'POST /accounts/{account}/workers/scripts/{worker}/versions', deploy_version: 'POST /accounts/{account}/workers/scripts/{worker}/deployments',
  set_routes: 'POST /zones/{zone}/workers/routes', set_queue: 'PUT /accounts/{account}/queues/{queue}/consumers/{consumer}', create_storage: 'POST /accounts/{account}/r2/buckets',
};
export type Preview = {
  planDigest: string; verdict: 'would_apply' | 'blocked';
  blockers: string[]; warnings: string[];
  requests: string[]; difference: Plan['difference'];
  /** How a real dry run could be done later, and what it needs. */
  serviceDryRun: string | null;
};

/** Reads the state and simulates every step. It never calls `apply`. */
export async function preview(plan: Plan, port: Pick<MockExecutor, 'read'>, release?: { evidence: ReleaseEvidence } & AdmissionContext): Promise<Preview> {
  assertPlan(plan);
  const blockers: string[] = plan.execution.mode === 'disabled' ? [...plan.execution.reasons] : [];
  const warnings: string[] = [];
  try {
    const now = await port.read(plan.target);
    if (stateDigest(now.state) !== plan.previous.digest) blockers.push('STATE_CHANGED');
    else try { if (digestOf(deriveSteps(plan.change, now.state)) !== digestOf(plan.steps)) blockers.push('STEPS_NOT_FROM_CHANGE'); } catch (error) { blockers.push(error instanceof AxalError ? error.code : 'STEPS_NOT_FROM_CHANGE'); }
  } catch { blockers.push('STATE_UNREADABLE'); }
  if (plan.handoff) blockers.push(...(!release ? ['RELEASE_EVIDENCE_MISSING'] : [...(release.evidence.candidate.commitSha === plan.handoff.commitSha ? [] : ['RELEASE_OTHER_COMMIT']), ...admissionBlockers(release.evidence, release)]));
  const rollback = release?.evidence.candidate.rollbackClass;
  if (rollback !== undefined && rollback !== 'auto') warnings.push(rollback === null ? 'ROLLBACK_CLASS_UNKNOWN_IS_MANUAL' : `ROLLBACK_CLASS_${rollback.toUpperCase().replace('-', '_')}`);
  if (plan.change.kind === 'database.migrate') { if (plan.change.oldCodeCompatible !== 'yes') warnings.push('OLD_CODE_MAY_BREAK'); if (plan.change.files.some((f) => !f.additive)) warnings.push('NOT_ONLY_ADDITIVE'); }
  if (plan.change.kind === 'access.set' && plan.change.policy === 'bypass') warnings.push('BYPASS_IS_NOT_LOGGED');
  if (plan.steps.some((s) => s.undo === null && s.do.action !== 'upload_version')) warnings.push('LEAVES_A_RESOURCE_BEHIND');
  return {
    planDigest: plan.digest, verdict: blockers.length ? 'blocked' : 'would_apply', blockers: [...new Set(blockers)], warnings, requests: plan.steps.map((s) => ENDPOINTS[s.do.action]), difference: plan.difference,
    serviceDryRun: plan.change.kind === 'waf.set' ? 'The Rulesets API accepts dry_run=true. It needs a token with write permission, so it is not used.' : plan.change.kind.startsWith('worker.') ? 'wrangler deploy --dry-run builds without uploading. It belongs in the release workflow.' : null,
  };
}
