import { AxalError, deriveId, digestOf, parseUtc } from '../contracts.ts';
import { CHECKS, SELF_GATED, WANTED, type Hit } from './checks.ts';
import { controlOf, CONTROLS } from './controls.ts';
import { SECTION_READS, standingOf, type Baseline, type Capture, type Confidence, type Exception, type ExceptionProblem, type SectionName, type Severity, type Standing } from './contract.ts';

export const POSTURE_SCHEMA = 'axal.cloudflare.posture/2' as const;
/** Where a finding comes from, so that somebody else can repeat it. */
export type Provenance = { readAt: string; /** The reads that filled the section. */ reads: readonly string[]; /** False when pages were missing. The finding is still true, and there can be more. */ complete: boolean; baselineDigest: string };
export type Finding = {
  id: string; control: string; severity: Severity; confidence: Confidence; standing: Standing; resource: string;
  statement: string;
  /** Where it was seen: a section, a field and a closed description. Never a raw value, expression or identity. */
  evidence: { section: SectionName; field: string; saw: string; /** Digest of the whole section that was read, so that two reports can be compared. */ digest: string };
  /** How often this was seen at the same place, for example in two address records of one host. */
  occurrences: number;
  provenance: Provenance;
  remediation: string; validation: string;
};
export type ControlResult = { control: string; severity: Severity; state: 'passed' | 'violated' | 'excepted' | 'unknown'; /** Also set for a violation when more could be hidden. */ reason: string | null };
/** How much of one area was answered. A control that the owner does not ask for is no answer. */
export type AreaCoverage = { area: string; asked: number; answered: number; notAsked: number; unread: string[] };
/** An exception that did nothing. It is named by its place in the baseline, because its resource can be private. */
export type ExceptionNote = { index: number; control: string; problem: ExceptionProblem };
export type PostureReport = {
  schemaVersion: typeof POSTURE_SCHEMA; readAt: string; baseline: string; captureDigest: string;
  /** Reference of the zone, so that reports of two zones are never compared. */ zone: string; /** Digest of the connector scope for host-collected reports. */ scope?: string; /** The version is only a name. Two baselines with one version differ here. */ baselineDigest: string;
  /** Digest of each section that was read completely, so that two scans can say whether the configuration changed. */ sections: Partial<Record<SectionName, string>>;
  results: ControlResult[]; findings: Finding[]; exceptions: { control: string; resource: string; approvedBy: string; expiresAt: string; verdict: 'accepted_risk' | 'false_positive' }[];
  idleExceptions: ExceptionNote[];
  /** Findings by standing and severity. A speculative one is a question and not a result. */
  standing: Record<Standing, Record<Severity, number>>;
  counts: Record<ControlResult['state'], number>;
  coverage: AreaCoverage[];
  /** True only when every control was answered and none is violated. */
  clean: boolean;
};

const VOLATILE = new Set(['last_used_on']);
/** Order of a list and the time of last use are not configuration, so they do not count as drift. The order of `rules` decides in Cloudflare, so it counts. */
function settle(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) { const list = value.map((v) => settle(v)); return key === 'rules' ? list : list.map((v) => [digestOf(v), v] as const).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v); }
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !VOLATILE.has(k)).map(([k, v]) => [k, settle(v, k)]));
}
/** What the owner approves for drift. */
export const sectionDigest = (name: SectionName, value: unknown): string => digestOf([name, settle(value)]);

/** Compares one capture with the owner's baseline. The same input always gives the same report. */
export function checkPosture(capture: Capture, baseline: Baseline): PostureReport {
  if (!/^human:/.test(baseline.approvedBy)) throw new AxalError('BASELINE_NOT_APPROVED', 'a person must approve the baseline');
  const now = parseUtc(capture.readAt);
  const problems = new Map<number, ExceptionProblem>(); const usedExceptions = new Set<number>();
  const usable = baseline.exceptions.map((e, index) => ({ e, index })).filter(({ e, index }) => {
    const problem = !CONTROLS.some((c) => c.id === e.control) ? 'CONTROL_UNKNOWN' : !/^human:/.test(e.approvedBy) ? 'NOT_A_PERSON' : !(parseUtc(e.expiresAt) > now) ? 'EXPIRED' : e.verdict === 'false_positive' && (e.field === undefined || e.evidence === undefined) ? 'INCOMPLETE' : null;
    if (problem) problems.set(index, problem);
    return problem === null;
  });
  /** The exception for one hit. One that names the place but no longer fits is remembered with its reason. */
  const exceptionFor = (control: string, hit: Hit): Exception | undefined => {
    for (const { e, index } of usable) {
      if (e.control !== control || e.resource !== hit.key || (e.field !== undefined && e.field !== hit.field)) continue;
      const problem = e.evidence !== undefined && e.evidence !== evidenceDigest(hit.section) ? 'EVIDENCE_CHANGED' : e.verdict === 'false_positive' && standingOf(hit.confidence ?? 'certain') !== 'speculative' ? 'NOT_SPECULATIVE' : null;
      if (problem === null) { usedExceptions.add(index); return e; }
      problems.set(index, problem);
    }
    return undefined;
  };
  const baselineDigest = digestOf(baseline);
  const findings: Finding[] = []; const exceptions: PostureReport['exceptions'] = [];
  const digests = new Map<SectionName, string>();
  const evidenceDigest = (name: SectionName): string => { const known = digests.get(name); if (known) return known; const s = capture[name]; const made = s.state === 'read' ? sectionDigest(name, s.value) : digestOf([name, s.reason]); digests.set(name, made); return made; };
  const results = CONTROLS.map((control): ControlResult => {
    const base = { control: control.id, severity: control.severity };
    if (WANTED[control.id]?.(baseline) === false) return { ...base, state: 'passed', reason: 'NOT_WANTED' };
    let hits: Hit[]; let undecided: string | undefined;
    if (control.id === 'drift.changed') {
      const approved = Object.entries(baseline.approved) as [SectionName, string][];
      hits = approved.flatMap(([name, digest]) => { const s = capture[name]; return s.state === 'read' && s.complete && sectionDigest(name, s.value) !== digest ? [{ key: name, resource: `section:${name}`, section: name, field: 'digest', saw: 'changed' }] : []; });
      undecided = approved.some(([name]) => { const s = capture[name]; return s.state !== 'read' || !s.complete; }) ? 'SECTION_UNREAD' : undefined;
    } else {
      // The plan only matters for some expressions, so the check itself says when it is missing.
      const unread = SELF_GATED.has(control.id) ? undefined : control.needs.find((n) => n !== 'plan' && capture[n].state === 'unknown');
      const check = CHECKS[control.id];
      if (!check) throw new TypeError(`no check for ${control.id}`);
      if (unread) return { ...base, state: 'unknown', reason: `${unread}: ${(capture[unread] as { reason: string }).reason}` };
      ({ hits, undecided } = check(capture, baseline));
    }
    const open = hits.filter((hit) => {
      const exception = exceptionFor(control.id, hit);
      if (exception) exceptions.push({ control: control.id, resource: hit.resource, approvedBy: exception.approvedBy, expiresAt: exception.expiresAt, verdict: exception.verdict ?? 'accepted_risk' });
      return !exception;
    });
    // Two records of one host are one problem in one place, and get one finding. The surer one stays.
    const merged = new Map<string, { hit: Hit; occurrences: number }>();
    for (const hit of open) {
      const id = deriveId('pos', control.id, hit.resource, hit.field); const before = merged.get(id);
      merged.set(id, { hit: before && (before.hit.confidence ?? 'certain') === 'certain' ? before.hit : hit, occurrences: (before?.occurrences ?? 0) + 1 });
    }
    for (const [id, { hit, occurrences }] of merged) findings.push({
      id, control: control.id, severity: control.severity, confidence: hit.confidence ?? 'certain', standing: standingOf(hit.confidence ?? 'certain'), resource: hit.resource, statement: control.says,
      evidence: { section: hit.section, field: hit.field, saw: hit.saw, digest: evidenceDigest(hit.section) }, occurrences,
      provenance: { readAt: capture.readAt, reads: SECTION_READS[hit.section], complete: capture[hit.section].state === 'read' && (capture[hit.section] as { complete: boolean }).complete, baselineDigest }, remediation: controlOf(control.id).remediation, validation: control.validation,
    });
    if (open.length > 0) return { ...base, state: 'violated', reason: undecided ?? null };
    if (undecided !== undefined) return { ...base, state: 'unknown', reason: undecided };
    return { ...base, state: hits.length > 0 ? 'excepted' : 'passed', reason: null };
  });
  const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.id < b.id ? -1 : 1));
  const idleExceptions = baseline.exceptions.flatMap((e, index): ExceptionNote[] => {
    if (usedExceptions.has(index)) return [];
    const problem = problems.get(index) ?? (results.find((r) => r.control === e.control)?.state === 'unknown' ? 'NOT_ANSWERED' : 'NOTHING_TO_EXCEPT');
    return [{ index, control: problem === 'CONTROL_UNKNOWN' ? 'unknown' : e.control, problem }];
  });
  const standing: PostureReport['standing'] = { verified: { critical: 0, high: 0, medium: 0, low: 0 }, speculative: { critical: 0, high: 0, medium: 0, low: 0 } };
  for (const f of findings) standing[f.standing][f.severity] += 1;
  const counts = { passed: 0, violated: 0, excepted: 0, unknown: 0 };
  for (const r of results) counts[r.state] += 1;
  const coverage = [...new Set(CONTROLS.map((c) => c.id.split('.')[0] ?? ''))].map((area): AreaCoverage => {
    const own = results.filter((r) => r.control.startsWith(`${area}.`)); const asked = own.filter((r) => r.reason !== 'NOT_WANTED'); const open = asked.filter((r) => r.state === 'unknown');
    return { area, asked: asked.length, answered: asked.length - open.length, notAsked: own.length - asked.length, unread: open.map((r) => `${r.control}: ${r.reason ?? ''}`) };
  });
  const sections: PostureReport['sections'] = Object.fromEntries((Object.keys(SECTION_READS) as SectionName[]).flatMap((name) => { const s = capture[name]; return s.state === 'read' && s.complete ? [[name, evidenceDigest(name)]] : []; }));
  return { schemaVersion: POSTURE_SCHEMA, readAt: capture.readAt, baseline: baseline.version, captureDigest: digestOf(capture), zone: deriveId('zone', capture.zone.toLowerCase().replace(/\.$/, '')), baselineDigest, ...(capture.scope === undefined ? {} : { scope: capture.scope }), sections, results, findings, exceptions, idleExceptions, standing, counts, coverage, clean: counts.violated === 0 && counts.unknown === 0 };
}
