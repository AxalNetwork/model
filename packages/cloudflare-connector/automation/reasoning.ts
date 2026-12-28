import { digestOf, parseUtc, type Sha256Digest } from '#shared';
import { unsupportedSignal, type Observation, type ReleaseHistory } from '../observations/index.ts';
import type { Incident, Topology } from './classify.ts';
import { correlate } from './correlate.ts';
import { hasGap, historyOf, resourceKey, windowsOf, type Verdict } from './detect.ts';
import type { Recovery } from './recovery.ts';
import { surroundings, type Nearby } from './surroundings.ts';

/** How much a sentence about an incident may claim. Nothing here ever says that something was the cause. */
export const STATEMENT_KINDS = ['observed', 'possible_explanation', 'supported_correlation', 'verified_recovery', 'missing_evidence'] as const;
export type Statement = {
  /**
   * `observed`: a number or a change that was read. `possible_explanation`: it was close in time, and no more is known.
   * `supported_correlation`: all was normal before it and bad after it, everything around it was read, and nothing else changed.
   * `verified_recovery`: later evidence shows that every alarm is normal. `missing_evidence`: what could change the answer.
   */
  kind: (typeof STATEMENT_KINDS)[number];
  code: string; account: string; resource: string | null; detail: string; from: string | null; to: string | null;
  /** Identifiers or digests that a reader can look up. */ evidence: string[];
  /** Why it is not a stronger statement. */ limits: string[];
};
export type Reasoning = {
  schemaVersion: 'axal.incident-reasoning/1'; project: string; incident: string; class: Incident['class']; account: string; resource: string; environment: Incident['environment'];
  statements: Statement[]; cause: 'not_established'; digest: Sha256Digest;
};
export type ReasoningInput = {
  project: string; incident: Incident; /** Verdicts of now. */ verdicts: readonly Verdict[]; /** Verdicts of earlier windows. */ before: readonly Verdict[];
  topology: Topology; releases: Readonly<Record<string, ReleaseHistory>>; infrastructure: Parameters<typeof surroundings>[1]['infrastructure'];
  /** Readings without a rule, such as operations of KV or R2. They are told as they are and never judged. */ context?: readonly Observation[];
  recovery?: Recovery;
};

/** Sorts what is known about one incident by how sure it is. The same input in any order gives the same digest. */
export function reasonAbout(input: ReasoningInput): Reasoning {
  const { incident, topology, releases, infrastructure } = input; const statements: Statement[] = [];
  const say = (kind: Statement['kind'], code: string, resource: string | null, detail: string, more: Partial<Pick<Statement, 'from' | 'to' | 'evidence' | 'limits'>> = {}): void => { statements.push({ kind, code, account: incident.account, resource, detail, from: more.from ?? null, to: more.to ?? null, evidence: [...new Set(more.evidence ?? [])].sort(), limits: [...new Set(more.limits ?? [])].sort() }); };
  const own = new Set([incident.resource, ...incident.alarms.map((a) => a.resource)]);
  const family = new Set([...own, ...Object.entries(topology).filter(([owner, { related }]) => own.has(owner) || related.some((r) => own.has(r))).flatMap(([owner, { related }]) => [owner, ...related])]);
  const ours = (r: { account: string; environment: string }, name: string): boolean => r.account === incident.account && r.environment === incident.environment && family.has(name);

  for (const v of input.verdicts.filter((x) => ours(x, x.resource))) {
    const at = { from: v.window.from, to: v.window.to, evidence: v.evidence.map((o) => o.id) };
    if (v.state === 'unknown') say('missing_evidence', 'NO_VERDICT', v.resource, `${v.rule}: ${v.reason}`, at);
    else say('observed', v.state === 'anomaly' ? 'OVER_THE_LIMIT' : 'WITHIN_THE_LIMIT', v.resource, `${v.rule}: ${v.reason === 'LOWER_BOUND_OVER_LIMIT' ? 'at least ' : ''}${v.value} ${v.unit}`, { ...at, limits: v.contested });
    if (v.state !== 'unknown' && v.contested.length > 0) say('missing_evidence', 'EVIDENCE_CONFLICTS', v.resource, `${v.rule}: ${v.contested.join(', ')}`, at);
  }
  const databases = new Set(input.verdicts.filter((v) => ours(v, v.resource) && v.resourceKind === 'd1').map((v) => v.resource));
  for (const o of (input.context ?? []).filter((x) => ours(x.resource, x.resource.alias))) {
    if (o.resource.kind === 'd1') databases.add(o.resource.alias);
    const name = [o.signal, o.metric, ...Object.entries(o.labels).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`)].join(' '); const at = { from: o.window.from, to: o.window.to, evidence: [o.id] };
    if (o.value.state === 'observed') say('observed', 'READING_WITHOUT_A_RULE', o.resource.alias, `${name}: ${o.value.value} ${o.unit}`, { ...at, limits: [...o.caveats, ...(o.sampling.state === 'sampled' ? ['ESTIMATE'] : [])] });
    else say('missing_evidence', 'NO_NUMBER', o.resource.alias, `${name}: ${o.value.reason.toUpperCase()}`, at);
  }
  // Nobody may read the silence about failed queries as an absence of failures.
  const failed = unsupportedSignal('d1.failed_queries'); if (failed) for (const name of databases) say('missing_evidence', 'UNSUPPORTED_SIGNAL', name, `${failed.signal}: ${failed.why}`);

  const near = surroundings(incident, { topology, releases, infrastructure }); const link = correlate(incident, historyOf(releases, incident), input.before);
  for (const u of near.unread) say('missing_evidence', 'NOT_READ', null, u);
  for (const m of incident.missing.filter((x) => x.startsWith('version of '))) say('missing_evidence', 'NO_VERSION', incident.resource, m);
  const judged = near.events.map((e) => ({ e, ...weigh(e, incident, link, input.before) }));
  const open = judged.filter((j) => j.e.position !== 'during' && !j.against && j.e.what !== 'unproven');
  for (const { e, normalBefore, against } of judged) {
    const at = { from: e.notBefore, to: e.notAfter, evidence: e.evidence === null ? [] : [e.evidence] }; const detail = `${e.kind}: ${e.what}`;
    if (e.what === 'unproven') { say('missing_evidence', 'CHANGE_UNPROVEN', e.resource, detail, at); continue; }
    if (e.position === 'during') { say('observed', 'CHANGED_DURING_THE_INCIDENT', e.resource, detail, { ...at, limits: ['TOO_LATE_TO_EXPLAIN_THE_START'] }); continue; }
    const limits = [...(against ? [against] : []), ...(e.position === 'unclear' ? ['TIME_UNCLEAR'] : []), ...(normalBefore || against ? [] : ['NOT_SHOWN_NORMAL_BEFORE']), ...(near.unread.length > 0 ? ['NOT_EVERYTHING_WAS_READ'] : []), ...(open.some((j) => j.e !== e) ? ['ANOTHER_CHANGE_FITS_TOO'] : [])];
    say(limits.length === 0 ? 'supported_correlation' : 'possible_explanation', limits.length === 0 ? 'NORMAL_BEFORE_BAD_AFTER' : against ? 'SPEAKS_AGAINST_IT' : 'CLOSE_IN_TIME', e.resource, detail, { ...at, limits });
  }
  if (near.state === 'none_seen') say('observed', 'NOTHING_CHANGED_NEARBY', null, 'every list was read for the whole time');

  if (input.recovery) {
    const { state, alarms, reasons, release } = input.recovery; const span = { from: alarms.map((a) => a.windowFrom).filter((x) => x !== null).sort()[0] ?? null, to: alarms.map((a) => a.windowTo).filter((x) => x !== null).sort().at(-1) ?? null };
    if (state === 'recovered') say('verified_recovery', 'EVERY_ALARM_IS_NORMAL', incident.resource, `${alarms.length} of ${alarms.length} alarms`, { ...span, evidence: release.state === 'bound' ? [release.ref] : [], limits: ['THE_REASON_IS_NOT_KNOWN'] });
    else for (const r of reasons) say(r.endsWith(': STILL_BAD') ? 'observed' : 'missing_evidence', r.endsWith(': STILL_BAD') ? 'STILL_BAD' : 'RECOVERY_UNPROVEN', incident.resource, r, span);
  }
  const unique = new Map(statements.map((s) => [JSON.stringify([STATEMENT_KINDS.indexOf(s.kind), s.code, s.resource, s.detail, s.from, s.to, s.evidence, s.limits]), s]));
  const body = { schemaVersion: 'axal.incident-reasoning/1' as const, project: input.project, incident: incident.id, class: incident.class, account: incident.account, resource: incident.resource, environment: incident.environment, statements: [...unique].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, s]) => s), cause: 'not_established' as const };
  return { ...body, digest: digestOf(body) };
}

/** What earlier verdicts say about one change: whether every alarm was normal before it, and whether something speaks against it. */
function weigh(e: Nearby, incident: Incident, link: ReturnType<typeof correlate>, before: readonly Verdict[]): { normalBefore: boolean; against: string | null } {
  if (e.kind === 'deployment' && e.resource === incident.resource && link.deployment?.at === e.notBefore) return { normalBefore: link.state === 'supports', against: link.state === 'contradicts' || link.reason === 'SAME_VERSION' ? link.reason : null };
  const history = incident.alarms.map((a) => windowsOf(before.filter((v) => v.rule === a.rule && resourceKey(v) === resourceKey(a) && v.environment === a.environment && v.window.to <= incident.firstWindow))); const fine = (v: Verdict): boolean => v.state === 'normal' && v.contested.length === 0;
  // The newest answer before the change counts. An old quiet hour says nothing when a bad one followed.
  const last = history.map((list) => list.find((v) => v.state !== 'unknown' && parseUtc(v.window.to) <= parseUtc(e.notBefore)));
  if (last.some((v) => v?.state === 'anomaly' && v.contested.length === 0)) return { normalBefore: false, against: 'ALREADY_BAD_BEFORE' };
  const after = history.map((list) => list.filter((v) => fine(v) && parseUtc(v.window.from) >= parseUtc(e.notAfter)).length);
  if (after.length > 0 && after.every((n) => n >= 3)) return { normalBefore: false, against: 'NORMAL_AFTER_THE_CHANGE' };
  return { normalBefore: last.length > 0 && last.every((v, i) => v !== undefined && fine(v) && !hasGap(history[i] ?? [], v, incident.firstWindow)), against: null };
}
