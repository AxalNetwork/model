import { AxalError, deriveId, digestOf, parseUtc } from '#shared';
import { CHECKS, SELF_GATED, WANTED, type Hit } from './checks.ts';
import { controlOf, CONTROLS } from './controls.ts';
import type { Baseline, Capture, Confidence, SectionName, Severity } from './contract.ts';

export const POSTURE_SCHEMA = 'axal.cloudflare.posture/1' as const;
export type Finding = {
  id: string; control: string; severity: Severity; confidence: Confidence; resource: string;
  statement: string;
  /** Where it was seen: a section, a field and a closed description. Never a raw value, expression or identity. */
  evidence: { section: SectionName; field: string; saw: string };
  remediation: string; validation: string;
};
export type ControlResult = { control: string; severity: Severity; state: 'passed' | 'violated' | 'excepted' | 'unknown'; reason: string | null };
export type PostureReport = {
  schemaVersion: typeof POSTURE_SCHEMA; readAt: string; baseline: string; captureDigest: string;
  results: ControlResult[]; findings: Finding[]; exceptions: { control: string; resource: string; approvedBy: string; expiresAt: string }[];
  counts: Record<ControlResult['state'], number>;
  /** True only when every control was answered and none is violated. */
  clean: boolean;
};

const VOLATILE = new Set(['last_used_on']);
/** Order of a list and the time of last use are not configuration, so they do not count as drift. */
function settle(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(settle).map((v) => [digestOf(v), v] as const).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !VOLATILE.has(k)).map(([k, v]) => [k, settle(v)]));
}
/** What the owner approves for drift. Rule order decides in Cloudflare, so rulesets keep their order. */
export const sectionDigest = (name: SectionName, value: unknown): string => digestOf([name, name === 'rulesets' ? value : settle(value)]);

/** Compares one capture with the owner's baseline. The same input always gives the same report. */
export function checkPosture(capture: Capture, baseline: Baseline): PostureReport {
  if (!/^human:/.test(baseline.approvedBy)) throw new AxalError('BASELINE_NOT_APPROVED', 'a person must approve the baseline');
  const now = parseUtc(capture.readAt);
  const usable = baseline.exceptions.filter((e) => /^human:/.test(e.approvedBy) && parseUtc(e.expiresAt) > now);
  const findings: Finding[] = []; const exceptions: PostureReport['exceptions'] = [];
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
      const exception = usable.find((e) => e.control === control.id && e.resource === hit.key);
      if (exception) exceptions.push({ control: control.id, resource: hit.resource, approvedBy: exception.approvedBy, expiresAt: exception.expiresAt });
      return !exception;
    });
    for (const hit of open) findings.push({
      id: deriveId('pos', control.id, hit.resource, hit.field), control: control.id, severity: control.severity, confidence: hit.confidence ?? 'certain', resource: hit.resource, statement: control.says,
      evidence: { section: hit.section, field: hit.field, saw: hit.saw }, remediation: controlOf(control.id).remediation, validation: control.validation,
    });
    if (open.length > 0) return { ...base, state: 'violated', reason: null };
    if (undecided !== undefined) return { ...base, state: 'unknown', reason: undecided };
    return { ...base, state: hits.length > 0 ? 'excepted' : 'passed', reason: null };
  });
  const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.id < b.id ? -1 : 1));
  const counts = { passed: 0, violated: 0, excepted: 0, unknown: 0 };
  for (const r of results) counts[r.state] += 1;
  return { schemaVersion: POSTURE_SCHEMA, readAt: capture.readAt, baseline: baseline.version, captureDigest: digestOf(capture), results, findings, exceptions, counts, clean: counts.violated === 0 && counts.unknown === 0 };
}
