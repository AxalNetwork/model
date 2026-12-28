import { parseUtc, toUtc, type Clock, type Decision, type OperationReceipt, type TaskState } from '#shared';
import type { PlannerEngine } from '../planner/index.ts';
import { opaqueTaskId, publishReceipt, type ArtifactReceipt } from './contracts.ts';
import type { Outbox } from './outbox.ts';

/**
 * Turns the planner's event log into envelopes. The log is append-only and written in the planner's own
 * transactions, so it already is the durable record: running this late, twice or after a crash gives the
 * same messages. Returns every receipt that a message of this plan points at, for an EvidenceStore. That includes
 * messages of an earlier run, because it may have ended before it stored their receipts. Storing one twice is harmless.
 */
export function mirrorPlan(engine: PlannerEngine, outbox: Outbox, planId: string, options: { clock: Clock; salt: string; ttlMs: number; approval: Decision | null }): ArtifactReceipt[] {
  const { approval } = options;
  const receipts: ArtifactReceipt[] = [];
  const revisions = new Map<string, number>();
  for (const event of engine.events(planId)) {
    const taskId = opaqueTaskId(options.salt, event.taskId);
    const revision = (revisions.get(taskId) ?? 0) + 1;
    revisions.set(taskId, revision);
    const state = event.to as TaskState;
    const receipt = state === 'running' || state === 'authorized' || state === 'proposed' ? undefined : receiptOf(engine, event.taskId, event.attempt);
    const published = receipt && publishReceipt(receipt, taskId);
    if (published) receipts.push(published);
    if (revision <= outbox.lastRevision(taskId)) continue;
    const end = options.clock.nowMs() + options.ttlMs;
    outbox.enqueue({
      taskId, revision, state, approvalDigest: approval?.digest ?? null, receipt: published ? { id: published.id, digest: published.digest } : null,
      // A message never outlives the approval it reports under.
      expiresAt: approval?.expiresAt ? toUtc(Math.min(end, parseUtc(approval.expiresAt))) : toUtc(end),
    });
  }
  return receipts;
}
/** The receipt that ended an attempt. A review step also stores the receipts its review cites; those are not it. */
function receiptOf(engine: PlannerEngine, taskId: string, attempt: number): OperationReceipt | undefined {
  const cited = new Set(engine.records.listByTask('Review', taskId).flatMap((r) => r.checks.map((c) => c.receipt?.id)));
  return engine.records.listByTask('OperationReceipt', taskId).find((r) => r.attempt === attempt && !cited.has(r.id));
}
