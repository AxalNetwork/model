import { AxalError, digestOf } from '#shared';
import type { Plan, Step, WorkerState } from './contract.ts';
import { configurationDiff } from './diff.ts';
import { assertPlan } from './plan.ts';
import { applyStep, stateDigest } from './state.ts';

export type Effects = {
  schemaVersion: 'axal.cloudflare.effects/1'; planDigest: string;
  /** `partial`: some steps are visible and others are not. `unclear`: something has neither the old nor the planned value. */
  verdict: 'none' | 'partial' | 'complete' | 'unclear';
  steps: { action: Step['action']; effect: 'applied' | 'absent' | 'unclear'; /** What has neither value. */ unclear: string[] }[];
  /** What changed although no step of the plan touches it. */ foreign: string[]; digest: string;
};
const names = (a: WorkerState, b: WorkerState): string[] => configurationDiff(a, b).map((c) => `${c.what}:${c.name}`);

/**
 * Compares a new read with every step of a plan, for the person who has to finish half-made work. `was` is the state that the
 * plan was made from. It sends nothing, and it does not say who made a change: the journal of the engine knows what was sent.
 */
export function effectsOf(plan: Plan, was: WorkerState, now: WorkerState): Effects {
  assertPlan(plan); if (stateDigest(was) !== plan.previous.digest) throw new AxalError('STATE_NOT_FROM_PLAN', 'the plan was made from another state');
  const touched = new Set<string>(); let before = was;
  const steps = plan.steps.map(({ do: step }): Effects['steps'][number] => {
    const after = applyStep(before, step); const mine = names(before, after); const [toOld, toNew] = [new Set(names(before, now)), new Set(names(after, now))]; before = after;
    // Uploading a version changes nothing that serves traffic, so look for the version itself.
    if (step.action === 'upload_version') return { action: step.action, effect: now.versions.some((v) => v.artifact.digest === step.artifact.digest) ? 'applied' : 'absent', unclear: [] };
    for (const n of mine) touched.add(n);
    const unclear = mine.filter((n) => toOld.has(n) && toNew.has(n)).sort(); const done = mine.filter((n) => !toNew.has(n)).length;
    return { action: step.action, effect: unclear.length > 0 || (done > 0 && done < mine.length) ? 'unclear' : done === mine.length ? 'applied' : 'absent', unclear };
  });
  const has = (effect: string): boolean => steps.some((s) => s.effect === effect);
  const verdict = has('unclear') ? 'unclear' as const : !has('absent') ? 'complete' as const : has('applied') ? 'partial' as const : 'none' as const;
  const body = { schemaVersion: 'axal.cloudflare.effects/1' as const, planDigest: plan.digest, verdict, steps, foreign: names(was, now).filter((n) => !touched.has(n)).sort() };
  return { ...body, digest: digestOf(body) };
}
