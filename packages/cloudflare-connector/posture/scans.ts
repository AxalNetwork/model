import { AxalError, digestOf, parseUtc } from '../contracts.ts';
import { readsOf } from './assess.ts';
import { controlOf } from './controls.ts';
import { type SectionName, SECTION_READS, type Severity } from './contract.ts';
import type { PostureReport } from './evaluate.ts';

/** What became of one finding between two scans. Only `gone` can become `fixed`, and only `remediationProof` may say so. */
export type ScanChange =
  | 'new' // it was looked for before, and was not there
  | 'first_seen' // nobody could look before, so nobody knows how old it is
  | 'persists'
  | 'gone' // looked for and not found, after the configuration changed
  | 'risk_accepted' // a person accepted it. It is still there
  | 'acceptance_ended' // an accepted problem counts again
  | 'not_answered' // it was there, and now nobody could look
  | 'asked_by_baseline' // the configuration is the same, and the new baseline asks for more
  | 'hidden_by_baseline' // the configuration is the same, and the new baseline no longer asks
  | 'not_comparable'; // the baseline and the configuration both changed
export type Tracked = { finding: string; control: string; severity: Severity; resource: string; change: ScanChange; next: 'prove_the_fix' | 'plan' | 'read_again' | 'ask_the_owner' | 'none'; reads: readonly string[] };
export type ScanComparison = {
  schemaVersion: 'axal.cloudflare.posture-scans/1'; zone: string; before: { report: string; readAt: string; baselineDigest: string }; after: { report: string; readAt: string; baselineDigest: string };
  sameBaseline: boolean; /** Sections with another content. A section that one scan did not read completely is in `unread`. */ changed: SectionName[]; unread: SectionName[];
  findings: Tracked[];
  /** Problems that were accepted before. An acceptance that ends says nothing about the problem, so `not_answered` stays open. */ acceptances: { control: string; resource: string; now: 'accepted' | 'open' | 'gone' | 'not_answered' | 'not_comparable' }[]; counts: Partial<Record<ScanChange, number>>; digest: string;
};
const RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
type Seen = { control: string; resource: string };

/** Compares two scans of one zone. The same configuration and the same baseline always give `persists` for every finding. */
export function compareScans(before: PostureReport, after: PostureReport): ScanComparison {
  if (typeof before.zone !== 'string' || before.zone !== after.zone || before.scope !== after.scope || before.schemaVersion !== after.schemaVersion || !before.sections || !after.sections) throw new AxalError('REPORTS_NOT_COMPARABLE', 'the reports are about different zones, or one is too old');
  if (!(parseUtc(before.readAt) < parseUtc(after.readAt))) throw new AxalError('SCANS_OUT_OF_ORDER', 'the second report has to be younger');
  const names = Object.keys(SECTION_READS) as SectionName[]; const unread = names.filter((n) => !before.sections[n] || !after.sections[n]); const changed = names.filter((n) => !unread.includes(n) && before.sections[n] !== after.sections[n]);
  const sameBaseline = before.baselineDigest === after.baselineDigest;
  /** True when every section behind the control is known to be the same. */
  const same = (control: string): boolean => { const { needs } = controlOf(control); return (needs.length > 0 ? needs : names).every((n) => !unread.includes(n) && !changed.includes(n)); };
  const has = (r: PostureReport, id: string): boolean => r.findings.some((f) => f.id === id);
  const accepted = (r: PostureReport, f: Seen): boolean => r.exceptions.some((e) => e.control === f.control && e.resource === f.resource);
  const looked = (r: PostureReport, control: string): boolean => { const x = r.results.find((y) => y.control === control); return x !== undefined && x.state !== 'unknown' && x.reason === null; };
  const all = new Map([...before.findings, ...after.findings].map((f) => [f.id, f]));
  const findings = [...all.values()].map((f): Tracked => {
    const [was, is] = [has(before, f.id), has(after, f.id)]; let change: ScanChange;
    if (was && is) change = 'persists';
    else if (is) change = accepted(before, f) ? 'acceptance_ended' : !looked(before, f.control) ? (before.results.find((r) => r.control === f.control)?.reason === 'NOT_WANTED' && same(f.control) ? 'asked_by_baseline' : 'first_seen') : sameBaseline ? 'new' : same(f.control) ? 'asked_by_baseline' : 'not_comparable';
    else change = accepted(after, f) ? 'risk_accepted' : !sameBaseline ? (same(f.control) ? 'hidden_by_baseline' : 'not_comparable') : looked(after, f.control) ? 'gone' : 'not_answered';
    const next: Tracked['next'] = change === 'gone' ? 'prove_the_fix' : change === 'not_answered' || change === 'not_comparable' ? 'read_again' : change === 'hidden_by_baseline' ? 'ask_the_owner' : change === 'risk_accepted' ? 'none' : f.standing === 'verified' ? 'plan' : 'read_again';
    return { finding: f.id, control: f.control, severity: f.severity, resource: f.resource, change, next, reads: readsOf(f.control) };
  }).sort((a, b) => RANK[a.severity] - RANK[b.severity] || (a.finding < b.finding ? -1 : 1));
  const acceptances = [...new Map(before.exceptions.map((e) => [`${e.control} ${e.resource}`, e])).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, { control, resource }]): ScanComparison['acceptances'][number] => ({
    control, resource, now: after.findings.some((f) => f.control === control && f.resource === resource) ? 'open' : accepted(after, { control, resource }) ? 'accepted' : !looked(after, control) ? 'not_answered' : sameBaseline ? 'gone' : 'not_comparable',
  }));
  const counts: ScanComparison['counts'] = {}; for (const f of findings) counts[f.change] = (counts[f.change] ?? 0) + 1;
  const side = (r: PostureReport) => ({ report: digestOf(r), readAt: r.readAt, baselineDigest: r.baselineDigest });
  const body = { schemaVersion: 'axal.cloudflare.posture-scans/1' as const, zone: before.zone, before: side(before), after: side(after), sameBaseline, changed, unread, findings, acceptances, counts };
  return { ...body, digest: digestOf(body) };
}
