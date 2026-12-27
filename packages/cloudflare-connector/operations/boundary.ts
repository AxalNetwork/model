import type { ChangeKind, Plan, Step } from './contract.ts';
import { KIND_RULES } from './rules.ts';

/** The only steps that each kind of change may hold. A kind without steps never reaches an executor. */
const STEPS: Readonly<Record<ChangeKind, readonly Step['action'][]>> = {
  'worker.deploy': ['upload_version', 'deploy_version', 'set_routes', 'set_queue'], 'worker.promote': ['deploy_version'], 'worker.rollback': ['deploy_version'], 'binding.set': ['upload_version', 'deploy_version'],
  'route.set': ['set_routes'], 'queue.set': ['set_queue'], 'storage.create': ['create_storage'],
  'database.migrate': [], 'database.restore': [], 'dns.set': [], 'access.set': [], 'waf.set': [], 'secret.set': [], 'resource.delete': [],
};
/**
 * Why a plan may never be sent, whoever approved it. It looks at the change itself and not at what the plan
 * says about itself, because a plan with a new digest can say anything.
 */
export function dispatchBlockers(plan: Plan): string[] {
  const { kind } = plan.change; const rule = Object.hasOwn(KIND_RULES, kind) ? KIND_RULES[kind] : null;
  if (!rule) return ['CHANGE_UNKNOWN'];
  const allowed = STEPS[kind];
  return [
    ...(rule.never ? [rule.never] : []),
    ...(plan.change.kind === 'route.set' && plan.change.customDomain !== false ? ['CUSTOM_DOMAIN_CREATES_DNS'] : []),
    ...(plan.target.environment === 'development' ? [] : ['NOT_DEVELOPMENT']),
    ...(plan.execution.mode === 'mock' ? [] : ['PLAN_DISABLED']),
    ...(plan.approval.action === `cloudflare.${kind}` && plan.approval.maxAgeMs <= rule.maxAgeMs ? [] : ['APPROVAL_RULE_CHANGED']),
    ...(plan.steps.length > 0 && plan.steps.every((s) => allowed.includes(s.do.action) && (s.undo === null || allowed.includes(s.undo.action))) ? [] : ['STEP_NOT_ALLOWED']),
  ];
}
