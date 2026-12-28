import { AxalError, digestOf } from '#shared';
import type { Plan, WorkerState } from './contract.ts';
import { configurationDiff, type ConfigurationChange } from './diff.ts';
import { assertPlan } from './plan.ts';
import { applyStep, stateDigest } from './state.ts';

export type Drift = {
  schemaVersion: 'axal.cloudflare.drift/1'; planDigest: string; verdict: 'same' | 'changed';
  /** What somebody else changed since the plan was made. */
  changes: ConfigurationChange[];
  /** Things that both the plan and somebody else change. Here the plan would have overwritten their work. */
  overlap: string[];
  /** A changed state always needs a new plan and a new approval, also when nothing overlaps. */
  next: 'run' | 'plan_and_approve_again'; digest: string;
};
const names = (list: readonly ConfigurationChange[]): string[] => list.map((c) => `${c.what}:${c.name}`);

/**
 * Explains a `STALE_STATE` to a person. `was` is the state that the plan was made from, and `now` is a new read.
 * It decides nothing: the engine refuses every changed state by itself.
 */
export function driftSince(plan: Plan, was: WorkerState, now: WorkerState): Drift {
  assertPlan(plan); if (stateDigest(was) !== plan.previous.digest) throw new AxalError('STATE_NOT_FROM_PLAN', 'the plan was made from another state');
  const wanted = names(configurationDiff(was, plan.steps.reduce((s, step) => applyStep(s, step.do), was))); const changes = configurationDiff(was, now); const changed = stateDigest(now) !== plan.previous.digest;
  // Two people who both replace the live version touch different names, and still the same thing.
  const live = (list: readonly string[]): boolean => list.some((n) => n.startsWith('version:'));
  const theirs = names(changes); const overlap = [...new Set([...theirs.filter((n) => wanted.includes(n)), ...(live(theirs) && live(wanted) ? ['version'] : [])])].sort();
  const body = { schemaVersion: 'axal.cloudflare.drift/1' as const, planDigest: plan.digest, verdict: changed ? 'changed' as const : 'same' as const, changes, overlap, next: changed ? 'plan_and_approve_again' as const : 'run' as const };
  return { ...body, digest: digestOf(body) };
}
