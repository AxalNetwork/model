import type { OperationReceipt, Review } from '#shared';
import type { PlannerEngine, StepLease, Usage } from './engine.ts';
import type { PlanStep } from './plan.ts';

export type StepResult = { receipt: OperationReceipt; usage: Usage; review?: Review; evidence?: OperationReceipt[] };
/** Does the work of one step: a model call, a sandbox run or a review. Owned by #11, #16, #17 and #18. */
export interface StepExecutor { execute(step: PlanStep, lease: StepLease): Promise<StepResult> }
export type RunEnd = { reason: 'finished' | 'blocked' | 'step_limit' | 'executor_failed'; steps: number; code: string | null };

/**
 * Runs the ready steps of one approved plan, one at a time, until nothing can start. If the executor
 * throws, it stops and leaves the lease to expire: recover() then decides whether the attempt is lost
 * or unknown. It never guesses that a failed call did nothing. The same `runId` can be used to go on:
 * a request id names one attempt, so it repeats only what that attempt already did.
 */
export async function runPlan(engine: PlannerEngine, planId: string, executor: StepExecutor, options: { ttlMs: number; runId: string; maxSteps?: number }): Promise<RunEnd> {
  const maxSteps = options.maxSteps ?? 100;
  for (let n = 0; n < maxSteps; n += 1) {
    const step = engine.ready(planId)[0];
    if (!step) {
      const state = engine.planState(planId);
      return { reason: state === 'complete' || state === 'refused' ? 'finished' : 'blocked', steps: n, code: state };
    }
    const attempt = (engine.status(planId).find((s) => s.taskId === step.task.id)?.attempt ?? 0) + 1;
    const request = (name: string): string => `${options.runId}:${name}:${step.task.id}:${attempt}`;
    const lease = engine.start({ requestId: request('start'), taskId: step.task.id, actorId: step.assignee, ttlMs: options.ttlMs });
    if (!lease.ok) {
      if (engine.ready(planId)[0]?.task.id !== step.task.id) continue; // the refusal moved the step on
      return { reason: 'blocked', steps: n, code: lease.code };
    }
    let result: StepResult;
    try { result = await executor.execute(step, lease.value); } catch { return { reason: 'executor_failed', steps: n, code: 'EXECUTOR_FAILED' }; }
    const done = engine.submit({ requestId: request('submit'), taskId: step.task.id, actorId: step.assignee, fence: lease.value.fence, ...result });
    if (!done.ok) return { reason: 'blocked', steps: n, code: done.code };
  }
  return { reason: 'step_limit', steps: maxSteps, code: null };
}
