import { deriveId, digestOf, linkTo, seal, type Decision, type OperationReceipt } from '#shared';
import type { Plan } from './contract.ts';
import type { OperationResult } from './engine.ts';

/** What happened, as the shared receipt. A mock has no cost, so none is claimed. */
export function receiptOf(plan: Plan, result: OperationResult, decision: Decision, at: { startedAt: string; finishedAt: string; policyVersion: string; sourceSha: string }): OperationReceipt {
  const changed = result.steps.some((s) => s.state === 'done');
  const unsure = result.state === 'unknown' || result.steps.some((s) => s.state === 'unknown' || s.state === 'sent');
  return seal<'OperationReceipt'>({
    project: plan.project, taskId: deriveId('task', plan.id), sourceSha: plan.artifact?.commitSha ?? at.sourceSha, policyVersion: at.policyVersion, createdAt: at.finishedAt, actor: { type: 'tool', id: 'tool:cloudflare-mock', profile: null }, links: [],
    kind: 'OperationReceipt', id: deriveId('rcp', plan.id, result.state, at.finishedAt), operation: plan.approval.action, idempotencyKey: plan.id, attempt: 1,
    status: result.state === 'succeeded' ? 'succeeded' : result.state === 'refused' ? 'refused' : unsure ? 'unknown' : 'failed', effect: unsure ? 'unknown' : changed ? 'confirmed' : 'none',
    startedAt: at.startedAt, finishedAt: at.finishedAt, authorization: linkTo('authorized_by', decision), fence: null, inputDigest: plan.digest, outputDigest: digestOf(result), exitCode: null,
    cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null },
    error: result.state === 'succeeded' ? null : { code: (result.reason ?? 'UNKNOWN').split(':')[0] ?? 'UNKNOWN', message: `The operation ended as ${result.state}.`, retryable: false }, evidenceState: unsure ? 'unavailable' : 'observed',
  });
}
