/** Translates a trial into the shared contracts and the evaluation record. */
import { deriveId, digestOf, seal, type Actor, type Link, type OperationReceipt } from '#shared';
import type { ExecutionEvidence } from '../../eval/spec/index.ts';
import type { Signed } from './receipts.ts';
import type { StepRecord, TrialManifest } from './trial.ts';

export interface RecordContext { project: string; taskId: string; sourceSha: string; policyVersion: string; actor: Actor; authorization: Link | null }

const finished = (s: StepRecord): boolean => s.result.status === 'exited' && s.issues.length === 0;

/** One receipt per step after the change. A step that did not finish is `unknown`, never a pass. */
export function operationReceipts(signed: Signed<TrialManifest>, ctx: RecordContext): { name: string; receipt: OperationReceipt }[] {
  const m = signed.body;
  return m.steps.filter((s) => s.phase === 'after').map((s) => {
    const passed = finished(s) && s.result.exitCode === 0;
    const id = deriveId('rcp', signed.digest, s.name);
    return {
      name: s.name,
      receipt: seal<'OperationReceipt'>({
        kind: 'OperationReceipt', id, project: ctx.project, taskId: ctx.taskId, sourceSha: ctx.sourceSha, policyVersion: ctx.policyVersion, createdAt: m.finishedAt, actor: ctx.actor,
        links: [{ rel: 'output', kind: 'Artifact', id: deriveId('art', signed.digest), digest: signed.digest }],
        operation: `trial.${s.name}`, idempotencyKey: `trial:${id}`, attempt: 1, status: passed ? 'succeeded' : finished(s) ? 'failed' : 'unknown', effect: 'none', startedAt: s.result.startedAt, finishedAt: s.result.finishedAt, authorization: ctx.authorization, fence: null,
        inputDigest: digestOf({ ...m.digests, step: s.name }), outputDigest: digestOf(s), exitCode: s.result.exitCode, cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null },
        error: passed ? null : { code: s.issues[0]?.code ?? 'STEP_FAILED', message: s.issues[0]?.message.slice(0, 500) ?? 'the step failed', retryable: false }, evidenceState: finished(s) ? 'observed' : 'unavailable',
      }),
    };
  });
}

/** The runner fills in what it saw. The independent verdict is added by the review (#18). */
export function executionEvidence(signed: Signed<TrialManifest>): ExecutionEvidence {
  const m = signed.body;
  const ran = m.steps.length > 0 && m.verdict !== 'incomplete';
  const tests = m.steps.filter((s) => s.phase === 'after' && s.tests);
  const total = (k: 'passed' | 'failed'): number | null => (ran ? tests.reduce((t, s) => t + s.tests![k], 0) : null);
  const testProtection = m.changeIssues.some(i => i.code === 'TEST_WEAKENED' || i.code === 'TEST_HARNESS_TOUCHED')
    ? 'failed' : m.digests.after && m.admission.admitted ? 'passed' : null;
  return { testProtection, reproduced: ran ? m.verdict !== 'not_reproduced' && m.verdict !== 'baseline_broken' : null, repaired: ran ? m.verdict === 'repaired' : null, testsPassed: total('passed'), testsFailed: total('failed'), regressions: null, mutants: null, independentVerdict: null, trialDigest: signed.digest, reviewDigest: null };
}
