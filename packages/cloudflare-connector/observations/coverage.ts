import { AxalError, canonicalize, parseUtc, type Clock } from '../contracts.ts';
import { GRAPH_TEMPLATES } from './catalog.ts';
import { examineReadings } from './conflicts.ts';
import { requireCurrent } from './identity.ts';
import type { Observation } from './observation.ts';
import type { ResourceKind } from './port.ts';
import { historyProblem, sameResource, type ReleaseHistory } from './releases.ts';
import type { ResourceRef } from './scope.ts';

/** One number that somebody relies on. All four parts of the resource matter: accounts, environments and kinds can share an alias. */
export type Wanted = {
  account: string; resource: string; environment: ResourceRef['environment']; kind: ResourceKind; signal: string; metric: string; labels?: Readonly<Record<string, string>>;
  /** How old the end of the window may be. */
  maxLagMs: number;
  /** How long the window has to be. Without it, every window with the newest end has to be known. */
  windowMs?: number;
};
export type CoverageState =
  | 'current' // observed, and young enough
  | 'stale' // observed, but read too long ago or about a window that ended too long ago
  | 'unknown' // read, without a number that can be used
  | 'conflicting' // the newest readings contradict each other or another number, so none is believed
  | 'missing' // nobody read it
  | 'ambiguous'; // the request does not name one number, so nothing was looked up
export type CoverageItem = { wanted: Wanted; state: CoverageState; reason: string | null; /** The reading that was used. Null when none was, also when several contradict each other. */ observation: string | null; /** Every reading that the answer rests on. */ evidence: string[] };
export type Coverage = { items: CoverageItem[]; counts: Record<CoverageState, number>; /** Every wanted number is current. */ complete: boolean };

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const labelText = (labels: Readonly<Record<string, string>>): string => JSON.stringify(Object.entries(labels).sort(([a], [b]) => compare(a, b)));
const instant = (v: string): number | null => { try { return parseUtc(v); } catch { return null; } };
const seriesOf = (account: string, alias: string, environment: string, kind: string, signal: string, metric: string, labels: Readonly<Record<string, string>>): string => JSON.stringify([account, alias, environment, kind, signal, metric, labelText(labels)]);
const seriesOfReading = ({ resource: r, signal, metric, labels }: Observation): string => seriesOf(r.account, r.alias, r.environment, r.kind, signal, metric, labels);
/** Readings without repeats, in one order whatever their arrival. Repeated text is one measurement. */
const distinct = (list: readonly Observation[]): Observation[] => (list.length < 2 ? [...list] : [...new Map(list.map((o) => [canonicalize(o), o]))].sort(([a], [b]) => compare(a, b)).map(([, o]) => o));
/** Identifiers of readings that take part in a contradiction. A hint can have a harmless reason. */
function contradicted(observations: readonly Observation[]): Map<string, string> {
  const codes = new Map<string, string>(); // conflicts come sorted, so each identifier keeps the same first code
  const examined = examineReadings(observations);
  for (const c of examined.conflicts) if (c.certainty === 'contradiction') for (const id of c.observations) if (!codes.has(id)) codes.set(id, c.code);
  for (const item of examined.setAside) if (item.reason === 'UNITS_MIXED') for (const id of item.observations) if (!codes.has(id)) codes.set(id, item.reason);
  return codes;
}
/** Why a request does not name one number, or null. Older callers named no environment, and none is chosen for them. */
function requestProblem(w: Partial<Record<keyof Wanted, unknown>>): string | null {
  const named = (v: unknown): boolean => typeof v === 'string' && v !== '';
  if (!named(w.environment)) return 'ENVIRONMENT_NOT_NAMED';
  if (!named(w.account) || !named(w.resource) || !named(w.kind)) return 'RESOURCE_NOT_NAMED';
  const labels = w.labels ?? {}; const positive = (v: unknown, min: number): boolean => typeof v === 'number' && Number.isFinite(v) && v >= min;
  if (!named(w.signal) || !named(w.metric) || typeof labels !== 'object' || Array.isArray(labels) || !Object.entries(labels).every(([k, v]) => k !== '' && named(v))) return 'NUMBER_NOT_NAMED';
  return positive(w.maxLagMs, 0) && (w.windowMs === undefined || positive(w.windowMs, 0)) ? null : 'LIMIT_INVALID';
}
/** Why the newest reading cannot be used as a number now, whatever it says. */
function unusable(o: Observation, now: number): string | null {
  const [from, to, readAt, staleAt] = [o.window.from, o.window.to, o.freshness.readAt, o.freshness.staleAt].map(instant) as [number | null, number | null, number | null, number | null];
  if (from === null || to === null || readAt === null || staleAt === null || from >= to) return 'READING_INVALID';
  if (to > now || readAt > now) return 'READING_FROM_THE_FUTURE';
  if (o.value.state === 'unknown') return o.value.reason.toUpperCase();
  if (!Number.isFinite(o.value.value) || o.freshness.windowEnd !== o.window.to || staleAt < readAt) return 'READING_INVALID';
  if (o.completeness.state !== 'complete') return 'READING_INCOMPLETE';
  if (o.sampling.state === 'unknown' || (o.sampling.state === 'sampled' && !Number.isFinite(o.sampling.interval))) return 'SAMPLING_UNKNOWN';
  return o.sampling.state === 'sampled' && o.sampling.interval < 1 ? 'READING_INVALID' : null;
}

/**
 * Compares what is needed with what was read. An observation that is absent is said out loud and never counts as good
 * news. The order of the readings and the number of copies change nothing.
 */
export function coverageOf(wanted: readonly Wanted[], observations: readonly Observation[], clock: Clock): Coverage {
  requireCurrent(observations);
  const now = clock.nowMs(); const counts: Coverage['counts'] = { current: 0, stale: 0, unknown: 0, conflicting: 0, missing: 0, ambiguous: 0 };
  const series = new Map<string, Observation[]>();
  for (const o of observations) { const key = seriesOfReading(o); const list = series.get(key); if (list) list.push(o); else series.set(key, [o]); }
  const conflicts = contradicted(observations);
  const answer = (w: Wanted): Omit<CoverageItem, 'wanted'> => {
    const problem = requestProblem(w); if (problem) return { state: 'ambiguous', reason: problem, observation: null, evidence: [] };
    const all = series.get(seriesOf(w.account, w.resource, w.environment, w.kind, w.signal, w.metric, w.labels ?? {})) ?? [];
    const say = (state: CoverageState, reason: string | null, list: readonly Observation[]): Omit<CoverageItem, 'wanted'> => { const ids = [...new Set(list.map((o) => o.id))].sort(compare); return { state, reason, observation: ids.length === 1 && state !== 'conflicting' ? ids[0] as string : null, evidence: ids }; };
    // Nobody can say how new a reading without a time is, so it may be the newest one.
    const undated = all.filter((o) => instant(o.window.from) === null || instant(o.window.to) === null || instant(o.freshness.readAt) === null);
    if (undated.length > 0) return say('unknown', 'READING_INVALID', undated);
    const [toOf, readOf] = [(o: Observation): number => parseUtc(o.window.to), (o: Observation): number => parseUtc(o.freshness.readAt)];
    const found = w.windowMs === undefined ? all : all.filter((o) => toOf(o) - parseUtc(o.window.from) === w.windowMs);
    if (found.length === 0) return say('missing', all.length === 0 ? 'NOT_READ' : 'WINDOW_LENGTH_NOT_READ', []);
    const last = found.reduce((n, o) => Math.max(n, toOf(o)), -Infinity); const windows = new Map<number, Observation[]>();
    for (const o of found) if (toOf(o) === last) { const from = parseUtc(o.window.from); const list = windows.get(from); if (list) list.push(o); else windows.set(from, [o]); }
    // Two windows of different length can end together. Neither stands in for the other, so the worst answer counts.
    const each = [...windows].sort(([a], [b]) => a - b).map(([, list]) => {
      const contested = distinct(list.filter((o) => conflicts.has(o.id))); if (contested.length > 0) return say('conflicting', contested.map((o) => conflicts.get(o.id) as string).sort(compare)[0] as string, contested);
      const at = list.reduce((n, o) => Math.max(n, readOf(o)), -Infinity); const newest = distinct(list.filter((o) => readOf(o) === at)); const [one] = newest as [Observation];
      // One instant has no newer reading, so two contents of it leave the number open, even if one of them says "unknown".
      if (newest.length > 1) return say('conflicting', 'READS_DIFFER', newest);
      const why = unusable(one, now); if (why) return say('unknown', why, newest);
      return now >= parseUtc(one.freshness.staleAt) ? say('stale', 'READ_TOO_LONG_AGO', newest) : at < last ? say('unknown', 'READ_BEFORE_WINDOW_ENDED', newest) : now - last > w.maxLagMs ? say('stale', 'WINDOW_TOO_OLD', newest) : say('current', null, newest);
    });
    for (const state of ['conflicting', 'unknown', 'stale'] as const) { const worst = each.find((e) => e.state === state); if (worst) return worst; }
    return { state: 'current', reason: null, observation: each.length === 1 ? each[0]?.observation ?? null : null, evidence: [...new Set(each.flatMap((e) => e.evidence))].sort(compare) };
  };
  const answers = new Map<string, Omit<CoverageItem, 'wanted'>>();
  const items = wanted.map((w) => {
    const key = requestProblem(w) ?? JSON.stringify([seriesOf(w.account, w.resource, w.environment, w.kind, w.signal, w.metric, w.labels ?? {}), w.windowMs, w.maxLagMs]);
    const selected = answers.get(key) ?? answer(w);
    answers.set(key, selected); counts[selected.state] += 1;
    return { wanted: w, ...selected, evidence: [...selected.evidence] };
  });
  return { items, counts, complete: wanted.length > 0 && counts.current === wanted.length };
}

const unitOf = (signal: string, metric: string): string | undefined => GRAPH_TEMPLATES.find((t) => t.signal === signal)?.metrics.find((m) => m.name === metric)?.unit;
/** Whether a number may be divided by another one: one label of the same count, or a pair that the catalog says never exceeds. */
const partOf = (part: Observation, total: Observation): boolean => (part.metric === total.metric
  ? Object.keys(part.labels).length > 0 && part.unit === total.unit
  : GRAPH_TEMPLATES.some((t) => t.signal === part.signal && t.atMost?.some(([a, b]) => a === part.metric && b === total.metric)) && part.unit === unitOf(part.signal, part.metric) && total.unit === unitOf(total.signal, total.metric));
export type PairProblem = 'RESOURCE_DIFFERS' | 'WINDOW_DIFFERS' | 'READ_DIFFERS' | 'METRIC_NOT_COMPATIBLE';
/** Why one number is no share of another, or null. The two have to be about one resource of one environment, one window and one read. */
export function pairProblem(part: Observation, total: Observation): PairProblem | null {
  if (!sameResource(part.resource, total.resource)) return 'RESOURCE_DIFFERS';
  if (part.window.from !== total.window.from || part.window.to !== total.window.to) return 'WINDOW_DIFFERS';
  if (part.freshness.readAt !== total.freshness.readAt) return 'READ_DIFFERS';
  return part.signal === total.signal && part.aggregate === 'sum' && total.aggregate === 'sum' && Object.keys(total.labels).length === 0 && partOf(part, total) ? null : 'METRIC_NOT_COMPATIBLE';
}

export type Side = { version: string; windows: number; value: number };
type NotCompared =
  | 'HISTORY_UNKNOWN' | 'HISTORY_INVALID' | 'NO_EARLIER_VERSION' | 'SAME_VERSION' | 'TOO_FEW_WINDOWS' | 'NOT_COMPARABLE'
  | 'HISTORY_NOT_ABOUT_THIS' // the history names another resource, or none
  | 'TOTALS_NOT_COMPARABLE' // a total of another resource, or a number that this one is no part of
  | 'EVIDENCE_CONFLICTS'; // a window that would count has readings that contradict each other
export type ReleaseComparison =
  | { state: 'compared'; before: Side; after: Side; difference: number; skipped: { mixed: number; unknown: number }; /** A change after a deployment is a coincidence in time until somebody explains it. */ cause: 'not_established' }
  | { state: 'unknown'; reason: NotCompared; skipped: { mixed: number; unknown: number } };

/**
 * Compares one number before and after the live deployment. Only windows in which one version had all
 * traffic count. With `of`, the number is a share, such as errors per request. The newest windows of
 * the old version and the oldest of the new one are not weighted: every whole window counts.
 */
export function compareRelease(observations: readonly Observation[], history: ReleaseHistory, o: { of?: readonly Observation[]; minWindows?: number } = {}): ReleaseComparison {
  const skipped = { mixed: 0, unknown: 0 }; const min = o.minWindows ?? 3;
  if (!Number.isSafeInteger(min) || min < 1) throw new AxalError('LIMIT_INVALID', 'the number of windows has to be a positive whole number');
  requireCurrent([...observations, ...(o.of ?? [])]);
  const no = (reason: NotCompared): ReleaseComparison => ({ state: 'unknown', reason, skipped });
  if (history.state !== 'read' || !history.complete) return no('HISTORY_UNKNOWN');
  if (historyProblem(history.deployments)) return no('HISTORY_INVALID');
  const historyRead = history.readAt === undefined ? null : instant(history.readAt);
  if (historyRead === null) return no('HISTORY_UNKNOWN');
  const [live, previous] = history.deployments;
  if (!live || live.versions.length !== 1 || live.versions[0]?.percentage !== 100) return no('HISTORY_UNKNOWN');
  if (parseUtc(live.at) > historyRead) return no('HISTORY_INVALID');
  if (!previous || previous.versions.length !== 1 || previous.versions[0]?.percentage !== 100) return no('NO_EARLIER_VERSION');
  const [now, old] = [live.versions[0]?.ref ?? '', previous.versions[0]?.ref ?? ''];
  if (now === old) return no('SAME_VERSION');
  const [first] = observations; const lengthOf = (x: Observation): number => (instant(x.window.to) ?? NaN) - (instant(x.window.from) ?? NaN); const length = first ? lengthOf(first) : NaN;
  // Percentiles cannot be averaged, and another resource, unit or window length would compare unlike things.
  if (!first || first.aggregate !== 'sum' || !(length > 0) || observations.some((x) => seriesOfReading(x) !== seriesOfReading(first) || x.unit !== first.unit || x.aggregate !== 'sum' || lengthOf(x) !== length || instant(x.freshness.readAt) === null)) return no('NOT_COMPARABLE');
  if (!history.resource || !sameResource(history.resource, first.resource)) return no('HISTORY_NOT_ABOUT_THIS');
  // Every total has to belong to this number, also one that would not be used: a mixed list says that the caller mixed something up.
  if (o.of?.some((t) => pairProblem({ ...first, window: t.window, freshness: t.freshness }, t) !== null)) return no('TOTALS_NOT_COMPARABLE');
  const windows = new Map<number, Observation[]>(); for (const x of observations) { const from = parseUtc(x.window.from); const list = windows.get(from); if (list) list.push(x); else windows.set(from, [x]); }
  const totals = new Map<string, Observation[]>(); const key = (x: Observation): string => `${x.window.from} ${x.window.to} ${x.freshness.readAt}`;
  for (const t of o.of ?? []) { const list = totals.get(key(t)); if (list) list.push(t); else totals.set(key(t), [t]); }
  const conflicts = contradicted([...observations, ...(o.of ?? [])]);
  const times = history.deployments.map((deployment) => parseUtc(deployment.at));
  let active = times.length - 1;
  const sides = { before: [] as [number, number][], after: [] as [number, number][] }; let end = -Infinity;
  const sampling = (r: Observation): string => r.sampling.state === 'sampled' ? `sampled:${r.sampling.interval}` : r.sampling.state;
  let samples: string | null = null;
  for (const [from, list] of [...windows].sort(([a], [b]) => a - b)) {
    if (from < end) return no('NOT_COMPARABLE'); // two windows share some time, which would count twice
    end = from + length;
    const at = list.reduce((n, x) => Math.max(n, parseUtc(x.freshness.readAt)), -Infinity); const newest = distinct(list.filter((x) => parseUtc(x.freshness.readAt) === at)); const [x] = newest as [Observation];
    // Walk the history once, oldest to newest, alongside the sorted [from,to) windows.
    while (active > 0 && times[active - 1]! <= from) active -= 1;
    const versions = history.deployments[active]!.versions;
    if (end > historyRead || times[active]! > from || (active > 0 && times[active - 1]! < end) || versions.length !== 1 || versions[0]?.percentage !== 100) { skipped.mixed += 1; continue; }
    if (active > 1) continue;
    const side = active === 0 ? 'after' : 'before';
    const whole = distinct(totals.get(key(x)) ?? []); const [total] = whole;
    if (newest.length > 1 || whole.length > 1 || [...list, ...whole].some((r) => conflicts.has(r.id))) return no('EVIDENCE_CONFLICTS');
    const known = (r: Observation | undefined): number | null => (r?.value.state === 'observed' && Number.isFinite(r.value.value) && unusable(r, at) === null && at >= end ? r.value.value : null);
    const value = known(x); const all = o.of ? known(total) : 1;
    if (value === null || all === null || (o.of && (all === 0 || all < value))) { skipped.unknown += 1; continue; }
    const measured = sampling(x);
    if ((samples !== null && samples !== measured) || (total && sampling(total) !== measured)) return no('NOT_COMPARABLE');
    samples = measured;
    sides[side].push([value, all]);
  }
  if (sides.before.length < min || sides.after.length < min) return no('TOO_FEW_WINDOWS');
  const mean = (list: [number, number][]): number => list.reduce((n, [v]) => n + v, 0) / list.reduce((n, [, d]) => n + d, 0);
  const before = mean(sides.before); const after = mean(sides.after);
  return { state: 'compared', before: { version: old, windows: sides.before.length, value: before }, after: { version: now, windows: sides.after.length, value: after }, difference: after - before, skipped, cause: 'not_established' };
}
