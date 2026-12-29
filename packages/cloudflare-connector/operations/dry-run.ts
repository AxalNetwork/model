import { AxalError, digestOf } from '#shared';
import { dispatchBlockers } from './boundary.ts';
import type { Plan, Step, WorkerState } from './contract.ts';
import { configurationDiff, type ConfigurationChange } from './diff.ts';
import { assertPlan, deriveSteps } from './plan.ts';
import { applyStep, stateDigest } from './state.ts';

export type DryRun = {
  schemaVersion: 'axal.cloudflare.dry-run/1'; evidence: 'simulated'; planDigest: string; stateDigest: string; verdict: 'would_apply' | 'blocked'; blockers: string[];
  changes: ConfigurationChange[];
  steps: { action: Step['action']; before: string; after: string; /** Where the way back ends if the work stops after this step. */ ifItStopsHere: 'old_state' | 'person' }[];
  /** What stays behind after a recovery. */
  leftovers: string[];
  /**
   * After a success, a later rollback changes only the version. `notUndone` names what it would leave as this plan made it.
   * Null when the plan replaces no version.
   */
  laterRollback: { to: string; refusal: string | null; notUndone: string[] } | null;
  /** Who has to say yes, and to what. */
  approval: { action: string; subject: string; by: 'human'; notBy: string; maxAgeMs: number };
  digest: string;
};
function laterRollback(plan: Plan, before: WorkerState, after: WorkerState): DryRun['laterRollback'] {
  const undo = plan.steps.find((s) => s.undo?.action === 'deploy_version')?.undo; if (undo?.action !== 'deploy_version') return null; const to = undo.artifactDigest;
  try { const back = deriveSteps({ kind: 'worker.rollback', artifactDigest: to }, after).reduce((s, step) => applyStep(s, step.do), after); return { to, refusal: null, notUndone: configurationDiff(before, back).map((c) => `${c.what}:${c.name}`) }; }
  catch (error) { if (!(error instanceof AxalError)) throw error; return { to, refusal: error.code, notUndone: [] }; }
}
/**
 * Plays a plan and its recovery from every point, without a service, a clock or a file. The same plan and the
 * same state give the same report with the same digest, on every machine.
 */
export function dryRun(plan: Plan, state: WorkerState): DryRun {
  assertPlan(plan);
  const blockers = plan.execution.mode === 'disabled' ? [...plan.execution.reasons] : dispatchBlockers(plan); const start = stateDigest(state); const steps: DryRun['steps'] = []; let end = state;
  if (start !== plan.previous.digest) blockers.push('STATE_CHANGED');
  else {
    try { if (digestOf(deriveSteps(plan.change, state)) !== digestOf(plan.steps)) blockers.push('STEPS_NOT_FROM_CHANGE'); } catch { blockers.push('STEPS_NOT_FROM_CHANGE'); }
    if (!blockers.includes('STEPS_NOT_FROM_CHANGE')) for (const [i, step] of plan.steps.entries()) {
      const before = stateDigest(end); end = applyStep(end, step.do); const after = stateDigest(end);
      let back = end; for (const done of plan.steps.slice(0, i + 1).reverse()) if (done.undo) back = applyStep(back, done.undo);
      steps.push({ action: step.do.action, before, after, ifItStopsHere: stateDigest(back) === start ? 'old_state' : 'person' });
    }
  }
  const body = {
    schemaVersion: 'axal.cloudflare.dry-run/1' as const, evidence: 'simulated' as const, planDigest: plan.digest, stateDigest: start, verdict: blockers.length ? 'blocked' as const : 'would_apply' as const, blockers: [...new Set(blockers)], changes: configurationDiff(state, end), steps,
    leftovers: steps.length === 0 ? [] : plan.steps.flatMap((s) => (s.undo !== null ? [] : s.do.action === 'create_storage' ? [`storage:${s.do.name}`] : s.do.action === 'upload_version' ? [`version:${s.do.artifact.digest}`] : [])),
    laterRollback: steps.length === 0 ? null : laterRollback(plan, state, end),
    approval: { action: plan.approval.action, subject: plan.digest, by: 'human' as const, notBy: plan.requestedBy, maxAgeMs: plan.approval.maxAgeMs },
  };
  return { ...body, digest: digestOf(body) };
}
