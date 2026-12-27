import { AxalError } from '#shared';
import type { Step } from './contract.ts';

/** Steps in an order that respects every dependency; ties keep the given order. Each gets the number of its wave. Throws on a cycle, a repeat or an unknown id. */
export function orderSteps(steps: readonly (Omit<Step, 'wave' | 'doneWhen'> & Partial<Step>)[]): Step[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  if (byId.size !== steps.length) throw new AxalError('PLAN_DAG_INVALID', 'two steps share an id');
  for (const step of steps) for (const id of step.dependsOn) if (!byId.has(id)) throw new AxalError('PLAN_DAG_INVALID', `${step.id} depends on ${id}, which is not a step`);
  const done = new Set<string>();
  const out: Step[] = [];
  while (out.length < steps.length) {
    const next = steps.find((step) => !done.has(step.id) && step.dependsOn.every((id) => done.has(id)));
    if (!next) throw new AxalError('PLAN_DAG_CYCLE', `these steps wait on each other: ${steps.filter((step) => !done.has(step.id)).map((step) => step.id).join(', ')}`);
    done.add(next.id);
    out.push({ doneWhen: [], ...next, wave: 1 + Math.max(0, ...next.dependsOn.map((id) => out.find((step) => step.id === id)!.wave)) });
  }
  return out;
}

/** A path from `start` back to itself, or null. */
export function cycleThrough(start: number, next: (issue: number) => readonly number[]): number[] | null {
  const seen = new Set<number>();
  const stack: { at: number; path: number[] }[] = [{ at: start, path: [start] }];
  while (stack.length) {
    const { at, path } = stack.pop()!;
    for (const to of next(at)) {
      if (to === start) return [...path, to];
      if (!seen.has(to)) { seen.add(to); stack.push({ at: to, path: [...path, to] }); }
    }
  }
  return null;
}
