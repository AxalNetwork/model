import { AxalError, deriveId, digestOf, parseUtc, toUtc, type Clock } from '../contracts.ts';
import { controlOf, CONTROLS } from './controls.ts';
import { SECTION_READS, type Severity } from './contract.ts';
import type { Finding, PostureReport } from './evaluate.ts';
import { areaOf, type Remediation } from './remediation.ts';

/** One thing that somebody should look at, from one or more reports of the same zone. */
export type PostureIssue = {
  id: string; control: string; severity: Severity;
  /**
   * verified     the newest reading shows it
   * suspected    only a name or a sampled count suggests it
   * conflicting  one reading shows it and another one does not
   * stale        every reading that shows it is too old
   * unknown      nobody could answer the control. It is neither good nor bad
   */
  state: 'verified' | 'suspected' | 'conflicting' | 'stale' | 'unknown';
  confidence: 'high' | 'medium' | 'low'; reasons: string[];
  /** The alias or the reference that findings use. Null when the control itself was not answered. */
  resource: string | null; statement: string;
  evidence: { readAt: string; section: string; field: string; saw: string; digest: string; reads: readonly string[]; report: string }[];
  /** After this time nobody should act on it without a new reading. */
  validUntil: string;
  action: { next: 'plan' | 'confirm' | 'compare_readings' | 'read_again' | 'get_access'; owner: Remediation['owner']; change: Remediation['change']; proposal: string; validation: string; /** The read-only operations that answer the control again. The next safe step is always a read. */ reads: readonly string[]; /** Nothing here starts anything. */ execution: 'disabled' };
};
export type Assessment = {
  schemaVersion: 'axal.cloudflare.posture-assessment/1'; zone: string; baseline: string; baselineDigest: string; reports: string[]; issues: PostureIssue[];
  /** Risks that a person accepted. `ends` is `soon` within 14 days. */
  accepted: { control: string; resource: string; expiresAt: string; ends: 'later' | 'soon' }[];
  counts: Record<PostureIssue['state'], number>; /** Controls that the baseline does not ask for. `clean` says nothing about them. */ notAsked: string[]; /** No issue, and at least one fresh report. An accepted risk is not in the way. */ clean: boolean; digest: string;
};
const HOUR = 3_600_000; const SOON = 14 * 24 * HOUR;
const RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
/** What a session can only answer with another right or plan, and not by trying once more. */
const NEEDS_ACCESS = /permission_denied|not_on_plan|not_collected/;

/** `drift.changed` looks at every section. */
export const readsOf = (control: string): string[] => { const { needs } = controlOf(control); return [...new Set((needs.length > 0 ? needs : Object.keys(SECTION_READS) as (keyof typeof SECTION_READS)[]).flatMap((n) => SECTION_READS[n]))].sort(); };
/** Reports can be compared only when they ask the same questions about the same zone. */
function assertSame(reports: readonly PostureReport[]): PostureReport {
  const [first] = reports;
  if (!first) throw new AxalError('NOTHING_TO_ASSESS', 'at least one report is needed');
  if (reports.some((r) => typeof r.zone !== 'string' || typeof r.baselineDigest !== 'string' || r.schemaVersion !== first.schemaVersion || r.zone !== first.zone || r.scope !== first.scope)) throw new AxalError('REPORTS_NOT_COMPARABLE', 'the reports are about different zones');
  if (reports.some((r) => r.baselineDigest !== first.baselineDigest)) throw new AxalError('BASELINE_CHANGED', 'the reports were made with different baselines');
  return first;
}
const answered = (r: PostureReport, control: string): PostureReport['results'][number] | undefined => r.results.find((x) => x.control === control);
/** What one report says about one resource. `absent` only when everything for the control was read. */
function saysOf(r: PostureReport, control: string, resource: string): 'here' | 'accepted' | 'absent' | 'unknown' {
  if (r.findings.some((f) => f.control === control && f.resource === resource)) return 'here';
  if (r.exceptions.some((e) => e.control === control && e.resource === resource)) return 'accepted';
  const result = answered(r, control); return result && result.state !== 'unknown' && result.reason === null ? 'absent' : 'unknown';
}
const worse = (a: Finding, b: Finding): number => (a.standing === b.standing ? (a.id < b.id ? -1 : 1) : a.standing === 'verified' ? -1 : 1);

/**
 * Turns reports into issues for people. `changedAt` is the end of a known change: readings from before it are history and
 * contradict nothing. A problem never disappears because one of two readings did not see it.
 */
export function assessPosture(reports: readonly PostureReport[], at: { clock: Clock; maxAgeMs?: number; changedAt?: string }): Assessment {
  const first = assertSame(reports); const now = at.clock.nowMs(); const maxAge = at.maxAgeMs ?? HOUR;
  if (reports.some((r) => parseUtc(r.readAt) > now)) throw new AxalError('EVIDENCE_FROM_THE_FUTURE', 'a report was read after now');
  const byDigest = new Map(reports.map((r) => [digestOf(r), r]));
  const sorted = [...byDigest].map(([digest, r]) => ({ r, digest, ms: parseUtc(r.readAt) })).sort((a, b) => b.ms - a.ms || (a.digest < b.digest ? -1 : 1));
  const relevant = sorted.filter((x) => at.changedAt === undefined || x.ms > parseUtc(at.changedAt)); const fresh = relevant.filter((x) => now - x.ms <= maxAge); const newest = fresh.filter((x) => x.ms === fresh[0]?.ms);
  const issues: PostureIssue[] = [];
  const make = (control: string, resource: string | null, state: PostureIssue['state'], confidence: PostureIssue['confidence'], reasons: string[], seen: { f: Finding; report: string }[], next: PostureIssue['action']['next'], readAt: number): void => {
    const c = controlOf(control);
    issues.push({
      id: deriveId('pos', 'issue', first.zone, control, resource ?? ''), control, severity: c.severity, state, confidence, reasons: [...new Set(reasons)].sort(), resource, statement: c.says,
      evidence: seen.map(({ f, report }) => ({ readAt: f.provenance.readAt, section: f.evidence.section, field: f.evidence.field, saw: f.evidence.saw, digest: f.evidence.digest, reads: f.provenance.reads, report })), validUntil: toUtc(readAt + maxAge),
      action: { next, ...areaOf(control), proposal: next === 'plan' || next === 'confirm' ? c.remediation : next === 'compare_readings' ? 'Read the configuration once more and compare it with both readings.' : next === 'get_access' ? 'Ask the owner for the missing read permission, or note that this cannot be answered.' : 'Read the configuration again.', validation: c.validation, reads: readsOf(control), execution: 'disabled' },
    });
  };
  const places = new Map<string, { control: string; resource: string }>(); for (const { r } of relevant) for (const x of [...r.findings, ...r.exceptions]) places.set(`${x.control} ${x.resource}`, { control: x.control, resource: x.resource });
  for (const { control, resource } of places.values()) {
    const seen = relevant.flatMap(({ r, digest }) => { const [f] = r.findings.filter((x) => x.control === control && x.resource === resource).sort(worse); return f ? [{ f, report: digest }] : []; });
    const [latest] = seen; const says = fresh.map((x) => ({ ...x, says: saysOf(x.r, control, resource) }));
    // A report judges an exception at the time of the read, and it can have ended since.
    const ended = newest.flatMap(({ r }) => r.exceptions.filter((e) => e.control === control && e.resource === resource && parseUtc(e.expiresAt) <= now));
    if (ended.length > 0) {
      const acceptedRisk = ended.every((e) => e.verdict === 'accepted_risk');
      make(control, resource, acceptedRisk ? 'verified' : 'unknown', acceptedRisk ? 'medium' : 'low', ['EXCEPTION_ENDED_AFTER_THE_READ'], seen, 'read_again', newest[0]?.ms ?? now);
      continue;
    }
    if (!latest) {
      // Somebody accepted it, the time is over, and since then nobody could look. The problem is not known to be gone.
      const over = relevant.find(({ r }) => r.exceptions.some((e) => e.control === control && e.resource === resource && parseUtc(e.expiresAt) <= now));
      const looked = over !== undefined && fresh.some((x) => x.ms > over.ms && saysOf(x.r, control, resource) !== 'unknown');
      if (over && !looked) make(control, resource, 'unknown', 'low', ['EXCEPTION_ENDED_AFTER_THE_READ'], [], 'read_again', over.ms);
      continue;
    }
    const last = parseUtc(latest.f.provenance.readAt);
    if (fresh.length === 0 || now - last > maxAge) { if (says.some((x) => x.says === 'absent' && x.ms > last)) continue; make(control, resource, 'stale', 'low', ['EVIDENCE_TOO_OLD'], seen, 'read_again', last); continue; }
    const top = newest.map(({ r }) => saysOf(r, control, resource)); const differs = says.some((x) => x.says === 'absent');
    if (!top.includes('here') || top.includes('absent')) {
      // Accepted now, with a problem in an older reading: the owner decided in between.
      if (top.every((s) => s === 'accepted')) continue;
      make(control, resource, 'conflicting', 'low', [top.includes('absent') ? 'NEWEST_READING_DIFFERS' : 'NEWEST_READING_UNKNOWN'], seen, 'compare_readings', last); continue;
    }
    const sure = latest.f.standing === 'verified';
    make(control, resource, sure ? 'verified' : 'suspected', !sure ? 'low' : differs ? 'medium' : 'high', [...(differs ? ['EARLIER_READING_DIFFERS'] : []), ...(sure ? [] : ['ONLY_A_HINT']), ...(latest.f.provenance.complete ? [] : ['MORE_COULD_BE_HIDDEN'])], seen, sure ? 'plan' : 'confirm', last);
  }
  // A control that no fresh reading of the newest time answered stays open. An older answer does not speak for now.
  for (const { id } of CONTROLS) {
    const open = newest.map(({ r }) => answered(r, id)).filter((x) => x === undefined || x.state === 'unknown' || (x.state === 'violated' && x.reason !== null));
    if (newest.length > 0 && open.length === 0) continue;
    const reason = newest.length === 0 ? 'NO_FRESH_REPORT' : open[0]?.reason ?? 'NOT_IN_THE_REPORT';
    make(id, null, 'unknown', 'low', [reason], [], NEEDS_ACCESS.test(reason) ? 'get_access' : 'read_again', newest[0]?.ms ?? sorted[0]?.ms ?? now);
  }
  issues.sort((a, b) => RANK[a.severity] - RANK[b.severity] || Number(a.state === 'unknown') - Number(b.state === 'unknown') || (a.id < b.id ? -1 : 1));
  const counts: Assessment['counts'] = { verified: 0, suspected: 0, conflicting: 0, stale: 0, unknown: 0 }; for (const i of issues) counts[i.state] += 1;
  const accepted = [...new Map(newest.flatMap(({ r }) => r.exceptions).filter((e) => parseUtc(e.expiresAt) > now).map((e) => [`${e.control} ${e.resource} ${e.expiresAt}`, { control: e.control, resource: e.resource, expiresAt: e.expiresAt, ends: parseUtc(e.expiresAt) - now <= SOON ? 'soon' as const : 'later' as const }])).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, e]) => e);
  const body = { schemaVersion: 'axal.cloudflare.posture-assessment/1' as const, zone: first.zone, baseline: first.baseline, baselineDigest: first.baselineDigest, reports: sorted.map((x) => x.digest), issues, accepted, counts, notAsked: CONTROLS.map((c) => c.id).filter((id) => newest.some(({ r }) => answered(r, id)?.reason === 'NOT_WANTED')).sort(), clean: issues.length === 0 && newest.length > 0 };
  return { ...body, digest: digestOf(body) };
}

export type RemediationProof = { verdict: 'fixed' | 'still_there' | 'unproven'; reasons: string[]; control: string; resource: string; before: string; after: string[] };
/**
 * Whether a finding is gone after a change. It needs the same baseline, because a weaker one would hide the problem without
 * a change in Cloudflare. An exception accepts a problem and fixes nothing.
 */
export function remediationProof(before: PostureReport, after: readonly PostureReport[], at: { finding: string; changedAt: string; clock: Clock; maxAgeMs?: number }): RemediationProof {
  const f = before.findings.find((x) => x.id === at.finding); if (!f) throw new AxalError('FINDING_UNKNOWN', 'the first report has no such finding');
  const reasons: string[] = []; const now = at.clock.nowMs(); const changed = parseUtc(at.changedAt); let bad = false; let good = 0;
  if (parseUtc(before.readAt) > changed) reasons.push('FIRST_REPORT_AFTER_CHANGE');
  if (after.length === 0) reasons.push('NO_LATER_REPORT');
  for (const r of after) {
    if (r.zone !== before.zone || r.scope !== before.scope || typeof r.zone !== 'string' || r.schemaVersion !== before.schemaVersion) { reasons.push('OTHER_ZONE'); continue; }
    if (r.baselineDigest !== before.baselineDigest || typeof r.baselineDigest !== 'string') { reasons.push('BASELINE_CHANGED'); continue; }
    const read = parseUtc(r.readAt);
    if (!(read > changed)) { reasons.push('READ_BEFORE_CHANGE'); continue; }
    if (read > now || now - read > (at.maxAgeMs ?? HOUR)) { reasons.push('EVIDENCE_TOO_OLD'); continue; }
    const says = saysOf(r, f.control, f.resource);
    if (says === 'here') bad = true; else if (says === 'accepted') reasons.push('ONLY_ACCEPTED'); else if (says === 'unknown') reasons.push('CONTROL_NOT_ANSWERED'); else good += 1;
  }
  if (bad && good > 0) reasons.push('READINGS_DIFFER');
  return { verdict: bad ? 'still_there' : reasons.length > 0 ? 'unproven' : 'fixed', reasons: [...new Set(reasons)].sort(), control: f.control, resource: f.resource, before: digestOf(before), after: [...new Set(after.map((r) => digestOf(r)))].sort() };
}
