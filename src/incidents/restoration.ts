import { digestOf, isUtc, nowUtc, type Clock } from '#shared';
import { assertPlan, type OperationResult, type Plan, type Recheck } from '../../packages/cloudflare-connector/operations/index.ts';
import { remediationProof, type PostureReport } from '../../packages/cloudflare-connector/posture/index.ts';
import type { ResourceSubject } from './contract.ts';
import { sameControl } from './investigation.ts';
import { admitResourceObservation, type ResourceObservation } from './resource.ts';
import { sameSubject } from './signals.ts';

/** The baseline stays bound to its original target, control and previously observed version. */
export interface RestorationBaseline {
  subject: ResourceSubject;
  repository: string;
  sourceSha: string;
  stateDigest: string;
  control: { before: unknown; finding: string };
}
export interface Restoration {
  schemaVersion: 'axal.incident-restoration/1';
  status: 'verified' | 'unverified';
  operation: string;
  baseline: string;
  recoveredBy: string | null;
  recoveryMs: number | null;
  reasons: string[];
  digest: string;
}
export interface ScopedPosture { subject: ResourceSubject; repository: string; report: PostureReport }

/** Connector recheck attests the state digest. A later comparable observation proves the original documented control. */
export function verifyRestoration(input: {
  baseline: RestorationBaseline; alarm: unknown; after: readonly unknown[];
  plan: Plan; result: OperationResult; recheck: Recheck; clock: Clock;
  posture: { before: ScopedPosture; after: readonly ScopedPosture[] };
  /** Resolves exact content against the adapter's trusted read and authorization ledger. */
  accept: (content: string) => boolean;
}): Restoration {
  const { baseline, alarm: rawAlarm, plan, result, recheck, clock, posture } = input;
  const now = nowUtc(clock);
  const reasons = new Set<string>();
  const authorize = (value: unknown): boolean => {
    try { return input.accept(digestOf(value)) === true; } catch { return false; }
  };
  if (![baseline, plan, result, recheck, posture.before, ...posture.after].every(authorize)) reasons.add('EVIDENCE_UNADMITTED');
  const read = (value: unknown): ResourceObservation | null => {
    const admitted = admitResourceObservation(value);
    return admitted.ok && sameSubject(baseline.subject, admitted.observation) &&
      (admitted.observation.release === null || admitted.observation.release.repository === baseline.repository) && authorize(admitted.observation) ? admitted.observation : null;
  };
  const old = read(baseline.control.before);
  const alarm = read(rawAlarm);
  try { assertPlan(plan); } catch { reasons.add('PLAN_INVALID'); }
  if (plan.project !== baseline.subject.project || plan.target.account !== baseline.subject.account || plan.target.resource !== baseline.subject.resource ||
    plan.target.environment !== baseline.subject.environment || baseline.subject.resourceKind !== 'worker') reasons.add('OTHER_TARGET');
  if (plan.id !== result.id || result.id !== recheck.operation) reasons.add('RECEIPT_MISMATCH');
  const restored = result.state === 'recovered' ? plan.previous.digest : result.state === 'succeeded' && plan.change.kind === 'worker.rollback' ? plan.desired.digest : null;
  if (restored !== baseline.stateDigest || recheck.state !== 'as_planned') reasons.add('ORIGINAL_STATE_UNPROVEN');
  if (recheck.decision !== null) reasons.add('PERMISSION_WITHDRAWN');
  const done = result.finishedAt;
  if (!done || !isUtc(done) || !isUtc(recheck.readAt) || recheck.readAt < done || recheck.readAt > now ||
    clock.nowMs() - Date.parse(recheck.readAt) >= 3_600_000) reasons.add('RECHECK_UNAVAILABLE');

  if (!old || !alarm || old.status !== 'normal' || alarm.status !== 'anomaly' || !sameControl(old, alarm) ||
    old.attribution !== 'direct' || alarm.attribution !== 'direct' || old.windowTo > alarm.windowFrom ||
    old.receivedAt >= old.staleAt || old.release?.releaseSha !== baseline.sourceSha) reasons.add('ORIGINAL_CONTROL_UNPROVEN');
  if (done && isUtc(done)) {
    try {
      if ([posture.before, ...posture.after].some((entry) => entry.repository !== baseline.repository || !sameSubject(baseline.subject, entry.subject))) reasons.add('OTHER_POSTURE_TARGET');
      const first = posture.before.report.findings.find((finding) => finding.id === baseline.control.finding);
      if (!first || first.resource !== `worker:${baseline.subject.resource}`) reasons.add('OTHER_CONTROL');
      const proof = remediationProof(posture.before.report, posture.after.map((entry) => entry.report), { finding: baseline.control.finding, changedAt: done, clock });
      if (proof.verdict !== 'fixed') {
        reasons.add('POSTURE_CONTROL_UNPROVEN');
        for (const reason of proof.reasons) reasons.add(reason);
      }
    } catch { reasons.add('POSTURE_CONTROL_UNPROVEN'); }
  }
  const span = (o: ResourceObservation): number => Date.parse(o.windowTo) - Date.parse(o.windowFrom);
  const after: ResourceObservation[] = [];
  for (const raw of input.after) {
    const o = read(raw);
    if (!o) reasons.add('POST_OBSERVATION_UNADMITTED');
    else if (alarm && o.signal === alarm.signal && done !== null && o.windowFrom >= done && o.receivedAt <= now) after.push(o);
  }
  const latest = after.map((o) => o.windowTo).sort().at(-1);
  const current = after.filter((o) => o.windowTo === latest);
  const good = current.length > 0 && current.every((o) => o.status === 'normal' && o.completeness === 'complete' && o.attribution === 'direct' &&
    o.receivedAt < o.staleAt && now < o.staleAt && !!old && sameControl(old, o) && span(old) === span(o) && o.release?.releaseSha === baseline.sourceSha);
  if (current.some((last) => after.some((o) => o.status !== 'normal' && o.windowFrom < last.windowTo && last.windowFrom < o.windowTo))) reasons.add('POST_OBSERVATIONS_CONFLICT');
  if (!good) reasons.add('COMPARABLE_CONTROL_NOT_RESTORED');
  const recoveredBy = reasons.size === 0 ? current.map((o) => o.evidenceDigest).sort()[0]! : null;
  const body: Omit<Restoration, 'digest'> = {
    schemaVersion: 'axal.incident-restoration/1', status: recoveredBy ? 'verified' : 'unverified', operation: plan.id, baseline: baseline.stateDigest,
    recoveredBy, recoveryMs: recoveredBy && alarm && latest ? Date.parse(latest) - Date.parse(alarm.windowTo) : null, reasons: [...reasons].sort(),
  };
  return { ...body, digest: digestOf(body) };
}
