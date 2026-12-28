import { parseUtc, type Clock } from '../contracts.ts';
import { isStale, type Observation } from './observation.ts';
import { bindVersion, historyProblem, validatesCurrent, type ReleaseHistory } from './releases.ts';

/** One number that somebody relies on. `account` matters: two accounts can use the same resource alias. */
export type Wanted = { account: string; resource: string; signal: string; metric: string; labels?: Readonly<Record<string, string>>; /** How old the end of the window may be. */ maxLagMs: number };
export type CoverageState =
  | 'current' // observed, and young enough
  | 'stale' // observed, but read too long ago or about a window that ended too long ago
  | 'unknown' // read, without a number
  | 'missing'; // nobody read it
export type Coverage = { items: { wanted: Wanted; state: CoverageState; reason: string | null; observation: string | null }[]; counts: Record<CoverageState, number>; /** Every wanted number is current. */ complete: boolean };

const sameLabels = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** Compares what is needed with what was read. An observation that is absent is said out loud and never counts as good news. */
export function coverageOf(wanted: readonly Wanted[], observations: readonly Observation[], clock: Clock): Coverage {
  const counts: Coverage['counts'] = { current: 0, stale: 0, unknown: 0, missing: 0 };
  const items = wanted.map((w) => {
    const found = observations.filter((o) => o.resource.account === w.account && o.resource.alias === w.resource && o.signal === w.signal && o.metric === w.metric && sameLabels(o.labels, w.labels ?? {}));
    const newest = found.sort((a, b) => (a.window.to < b.window.to ? 1 : a.window.to > b.window.to ? -1 : a.freshness.readAt < b.freshness.readAt ? 1 : -1))[0];
    const [state, reason]: [CoverageState, string | null] = !newest ? ['missing', 'NOT_READ'] : newest.value.state === 'unknown' ? ['unknown', newest.value.reason.toUpperCase()]
      : isStale(newest, clock) ? ['stale', 'READ_TOO_LONG_AGO'] : clock.nowMs() - parseUtc(newest.window.to) > w.maxLagMs ? ['stale', 'WINDOW_TOO_OLD'] : ['current', null];
    counts[state] += 1;
    return { wanted: w, state, reason, observation: newest?.id ?? null };
  });
  return { items, counts, complete: wanted.length > 0 && counts.current === wanted.length };
}

export type Side = { version: string; windows: number; value: number };
export type ReleaseComparison =
  | { state: 'compared'; before: Side; after: Side; difference: number; skipped: { mixed: number; unknown: number }; /** A change after a deployment is a coincidence in time until somebody explains it. */ cause: 'not_established' }
  | { state: 'unknown'; reason: 'HISTORY_UNKNOWN' | 'HISTORY_INVALID' | 'NO_EARLIER_VERSION' | 'SAME_VERSION' | 'TOO_FEW_WINDOWS' | 'NOT_COMPARABLE'; skipped: { mixed: number; unknown: number } };

/**
 * Compares one number before and after the live deployment. Only windows in which one version had all
 * traffic count. With `of`, the number is a share, such as errors per request. The newest windows of
 * the old version and the oldest of the new one are not weighted: every whole window counts.
 */
export function compareRelease(observations: readonly Observation[], history: ReleaseHistory, o: { of?: readonly Observation[]; minWindows?: number } = {}): ReleaseComparison {
  const skipped = { mixed: 0, unknown: 0 }; const min = o.minWindows ?? 3;
  const no = (reason: Extract<ReleaseComparison, { state: 'unknown' }>['reason']): ReleaseComparison => ({ state: 'unknown', reason, skipped });
  if (history.state !== 'read' || !history.complete) return no('HISTORY_UNKNOWN');
  if (historyProblem(history.deployments)) return no('HISTORY_INVALID');
  const [live, previous] = history.deployments;
  if (!live || live.versions.length !== 1) return no('HISTORY_UNKNOWN');
  if (!previous || previous.versions.length !== 1) return no('NO_EARLIER_VERSION');
  const [now, old] = [live.versions[0]?.ref ?? '', previous.versions[0]?.ref ?? ''];
  if (now === old) return no('SAME_VERSION');
  const [first] = observations;
  const length = (x: Observation): number => parseUtc(x.window.to) - parseUtc(x.window.from);
  // Percentiles cannot be averaged, and another resource, unit or window length would compare unlike things.
  if (!first || first.aggregate !== 'sum' || observations.some((x) => x.signal !== first.signal || x.metric !== first.metric || x.unit !== first.unit || x.resource.alias !== first.resource.alias || x.resource.account !== first.resource.account || !sameLabels(x.labels, first.labels) || length(x) !== length(first))) return no('NOT_COMPARABLE');
  const sides = { before: [] as [number, number][], after: [] as [number, number][] };
  const seen = new Set<string>();
  for (const x of [...observations].sort((a, b) => (a.freshness.readAt < b.freshness.readAt ? 1 : -1))) {
    if (seen.has(x.window.from)) continue; // an older read of the same window
    seen.add(x.window.from);
    const bound = bindVersion(x.window, history);
    const side = validatesCurrent(x.window, history) ? 'after' : bound.state === 'bound' && bound.ref === old && bound.since === previous.at ? 'before' : null;
    if (side === null) { if (bound.state === 'unbound') skipped.mixed += 1; continue; }
    const total = o.of?.find((t) => t.resource.alias === x.resource.alias && t.resource.account === x.resource.account && t.window.from === x.window.from && t.window.to === x.window.to && t.freshness.readAt === x.freshness.readAt);
    if (x.value.state === 'unknown' || (o.of && (total?.value.state !== 'observed' || total.value.value === 0 || total.value.value < x.value.value))) { skipped.unknown += 1; continue; }
    sides[side].push([x.value.value, total?.value.state === 'observed' ? total.value.value : 1]);
  }
  if (sides.before.length < min || sides.after.length < min) return no('TOO_FEW_WINDOWS');
  const value = (list: [number, number][]): number => list.reduce((n, [v]) => n + v, 0) / list.reduce((n, [, d]) => n + d, 0);
  const before = value(sides.before); const after = value(sides.after);
  return { state: 'compared', before: { version: old, windows: sides.before.length, value: before }, after: { version: now, windows: sides.after.length, value: after }, difference: after - before, skipped, cause: 'not_established' };
}
