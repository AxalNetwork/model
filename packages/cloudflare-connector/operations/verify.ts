import { AxalError, deriveId, digestOf, parseUtc, type Clock } from '#shared';
import type { PostureReport } from '../posture/index.ts';
import type { OperationResult, Recheck } from './engine.ts';

/** One look at the system after a change. `from` is when the thing it describes began, not when it was read. */
export type AfterCheck = { name: string; state: 'good' | 'bad' | 'unknown'; from: string; evidenceDigest: string };
export type Verification = { schemaVersion: 'axal.cloudflare.verification/1'; id: string; operation: string; verdict: 'verified' | 'failed' | 'unverified'; reasons: string[]; checks: AfterCheck[]; evidenceDigest: string };

/**
 * Whether a finished change fixed what it was made for. A successful operation only shows that the new
 * state is there. `required` names the checks that must be good, so a forgotten one is noticed.
 */
export function verifyRemediation(at: { result: OperationResult; finishedAt: string; required: string[]; checks: AfterCheck[]; /** From `engine.recheck`, after the change. */ recheck: Recheck; clock: Clock; maxAgeMs?: number }): Verification {
  if (at.required.length === 0) throw new AxalError('NOTHING_TO_VERIFY', 'name at least one check that shows the problem is gone');
  const reasons: string[] = []; let failed = false; const now = at.clock.nowMs();
  // The engine wrote down when the change ended. A caller who names an earlier moment would let a look from before it count.
  const done = Math.max(parseUtc(at.finishedAt), at.result.finishedAt === null ? 0 : parseUtc(at.result.finishedAt));
  if (at.result.state !== 'succeeded') reasons.push(`OPERATION_${at.result.state.toUpperCase()}`);
  if ((at.result.state === 'succeeded' && at.result.finishedAt === null) || !(done <= now)) reasons.push('NOT_FINISHED');
  // The permission can have been taken back since, and somebody can have changed the target.
  const { recheck } = at; const looked = parseUtc(recheck.readAt);
  if (recheck.operation !== at.result.id) reasons.push('RECHECK_OF_ANOTHER_OPERATION');
  else if (looked < done) reasons.push('RECHECK_BEFORE_CHANGE');
  else if (looked > now || now - looked > (at.maxAgeMs ?? 3_600_000)) reasons.push('RECHECK_STALE');
  else {
    if (recheck.decision !== null) reasons.push(`DECISION_WITHDRAWN:${recheck.decision}`);
    if (recheck.state !== 'as_planned') reasons.push({ changed: 'STATE_CHANGED_SINCE', unreadable: 'STATE_UNREADABLE', not_finished: 'NOT_FINISHED' }[recheck.state]);
  }
  for (const name of new Set([...at.required, ...at.checks.map((c) => c.name)])) {
    const own = at.checks.filter((c) => c.name === name);
    if (own.length === 0) { reasons.push(`CHECK_MISSING:${name}`); continue; }
    // Two answers under one name: the worse one counts.
    for (const c of own) {
      const from = parseUtc(c.from);
      if (!(from > done)) reasons.push(`CHECK_BEFORE_CHANGE:${name}`);
      else if (!(from <= now) || now - from > (at.maxAgeMs ?? 3_600_000)) reasons.push(`CHECK_STALE:${name}`);
      else if (c.state === 'bad') { failed = true; reasons.push(`CHECK_BAD:${name}`); } else if (c.state === 'unknown') reasons.push(`CHECK_UNKNOWN:${name}`);
    }
  }
  const evidence = [...new Map(at.checks.map((check) => [digestOf(check), check]))].sort(([a], [b]) => a < b ? -1 : 1);
  const body = { operation: at.result.id, verdict: failed ? 'failed' as const : reasons.length ? 'unverified' as const : 'verified' as const, reasons: [...new Set(reasons)].sort(), checks: evidence.map(([, check]) => check) };
  const evidenceDigest = digestOf(body);
  return { schemaVersion: 'axal.cloudflare.verification/1', id: deriveId('art', 'cloudflare-verification', evidenceDigest), ...body, evidenceDigest };
}

/**
 * Turns a posture report into one check. An exception accepts the problem and fixes nothing, and a
 * control that the owner does not ask for says nothing. `before` is the report that showed the problem: with another baseline
 * or another zone, a finding can be missing although nothing was repaired.
 */
export function postureCheck(before: PostureReport, report: PostureReport, control: string, resource: string): AfterCheck {
  const r = report.results.find((x) => x.control === control); const here = report.findings.some((f) => f.control === control && f.resource === resource);
  // With a violation elsewhere the report does not say whether the whole section was read, so this resource stays open.
  const same = before.zone === report.zone && before.baselineDigest === report.baselineDigest && before.schemaVersion === report.schemaVersion && before.findings.some((f) => f.control === control && f.resource === resource);
  // `excepted` means that everything was read and each problem that is left was accepted. Only an exception for this resource is about it.
  const accepted = report.exceptions.some((e) => e.control === control && e.resource === resource);
  const state = here || accepted ? 'bad' : same && (r?.state === 'passed' || r?.state === 'excepted') && r.reason === null ? 'good' : 'unknown';
  return { name: `posture:${control}`, state, from: report.readAt, evidenceDigest: report.captureDigest };
}
