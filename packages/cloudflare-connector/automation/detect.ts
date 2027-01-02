import { digestOf, parseUtc, type Clock } from '#shared';
import { examineReadings, isStale, requireCurrent, type Conflict, type Observation, type Reconciled, type ReleaseHistory, type Unit } from '../observations/index.ts';

/**
 * One rule for one number. `limit` compares with a fixed value, `baseline` with the median of earlier
 * windows, `share` with another metric of the same window, for example errors per request. `drop` finds a number that
 * fell far below that median: a site that nobody reaches has no errors either.
 */
export type DetectionRule = {
  id: string; signal: string; metric: string; labels: Readonly<Record<string, string>>;
  kind: 'limit' | 'baseline' | 'share' | 'drop';
  /** Limit: the value. Baseline: the factor over the median. Share: the fraction. Drop: the part of the median that is left. */
  threshold: number;
  /** Smaller changes than this are noise, whatever the factor. For `drop`: a smaller median is too little to judge. */
  minimum: number;
  /** For `share`: the metric to divide by. */
  of?: string;
  /** For `baseline` and `drop`: how many earlier windows must be known. */
  history?: number;
  /** The same rule for the same kind of number of another product. */
  also?: readonly { signal: string; metric: string }[];
};
/** Two accounts can use one alias, so a resource is always both. */
export type ResourceId = { account: string; resource: string; environment: Observation['resource']['environment'] };
export const resourceKey = (r: Pick<ResourceId, 'account' | 'resource'>): string => `${r.account}/${r.resource}`;
export type Verdict = {
  rule: string; ruleDigest: string; kind: DetectionRule['kind']; signal: string; metric: string; account: string; resource: string; resourceKind: Observation['resource']['kind']; environment: Observation['resource']['environment'];
  /** `unknown` never raises an alarm and never clears one. */
  state: 'anomaly' | 'normal' | 'unknown';
  reason: string; value: number | null; expected: number | null; /** The value from which this is an anomaly, `minimum` included. For a drop: down from which. Null when it could not be worked out. */ threshold: number | null; unit: Unit;
  window: Observation['window']; evidence: Observation[];
  /** Contradictions that name a piece of this evidence. The verdict still warns, and it proves neither health nor recovery. */
  contested: Conflict['code'][];
};

/** How little a verdict allows: a bad hour first, then an open one, then a contested one. */
const severity = (v: Verdict): number => (v.state === 'anomaly' ? 0 : v.state === 'unknown' ? 1 : v.contested.length > 0 ? 2 : 3);
const seriesText = (v: Verdict): string => JSON.stringify([v.rule, v.signal, v.metric, v.account, v.resource, v.environment, v.resourceKind, v.window.from, v.window.to]);
/** Newest window first, then the least favourable verdict, then by content, so that equal input in any order stays equal. */
export const newestFirst = (a: Verdict, b: Verdict): number => compare(b.window.to, a.window.to) || severity(a) - severity(b) || compare(seriesText(a), seriesText(b)) || compare(contentText(a), contentText(b));
const contentText = (v: Verdict): string => JSON.stringify([v.reason, v.value, v.contested, v.evidence.map((o) => o.id).sort()]);
/**
 * One verdict for each rule, resource and window: newest first, and the least favourable one where several looks
 * differ. So the order of arrival decides nothing, and an hour that was delivered three times is one hour.
 */
export function windowsOf(verdicts: readonly Verdict[]): Verdict[] {
  const kept = new Map<string, Verdict>(); for (const v of [...verdicts].sort(newestFirst)) { const key = seriesText(v); if (!kept.has(key)) kept.set(key, v); }
  return [...kept.values()];
}
/**
 * Whether a whole window is missing between the last good one and the first bad one. In such an hour the trouble can have begun,
 * so nobody may say that all was well until a change. An hour that is unknown or contradicts itself is missing as well.
 */
export function hasGap(verdicts: readonly Verdict[], good: Verdict, until: string): boolean {
  const length = Date.parse(good.window.to) - Date.parse(good.window.from); let seen = Date.parse(good.window.to);
  for (const v of verdicts.filter((x) => x.state !== 'unknown' && x.contested.length === 0).sort((a, b) => compare(a.window.from, b.window.from))) {
    if (Date.parse(v.window.to) <= seen) continue;
    if (Date.parse(v.window.from) - seen >= length) return true;
    seen = Date.parse(v.window.to);
  }
  return Date.parse(until) - seen >= length;
}
/** Whether a history was read for this resource in this environment. One that names no resource says nothing either way. */
export const historyIsAbout = (history: ReleaseHistory, r: ResourceId): 'yes' | 'no' | 'not_named' => (history.state !== 'read' || !history.resource ? 'not_named'
  : history.resource.kind === 'worker' && history.resource.account === r.account && history.resource.alias === r.resource && history.resource.environment === r.environment ? 'yes' : 'no');
/** The deployments of one resource. The key has no environment, so a history that was read for another one is not used. */
export function historyOf(releases: Readonly<Record<string, ReleaseHistory>>, r: ResourceId): ReleaseHistory | undefined {
  const history = Object.hasOwn(releases, resourceKey(r)) ? releases[resourceKey(r)] : undefined;
  return history && historyIsAbout(history, r) === 'no' ? { state: 'unknown', reason: 'history_of_another_resource' } : history;
}

export const RULES: readonly DetectionRule[] = [
  { id: 'worker.error_share', signal: 'worker.invocations', metric: 'errors', labels: {}, kind: 'share', of: 'requests', threshold: 0.02, minimum: 20 },
  { id: 'worker.exceeded_resources', signal: 'worker.invocations', metric: 'requests', labels: { status: 'exceededResources' }, kind: 'limit', threshold: 20, minimum: 20 },
  { id: 'worker.cpu', signal: 'worker.invocations', metric: 'cpu_p99', labels: {}, kind: 'baseline', threshold: 2, minimum: 10_000, history: 5 },
  { id: 'http.server_errors', signal: 'http.status', metric: 'requests', labels: { class: '5xx' }, kind: 'share', of: 'requests', threshold: 0.02, minimum: 20 },
  { id: 'queue.dead_letters', signal: 'queue.delivery', metric: 'messages', labels: { outcome: 'dlq' }, kind: 'limit', threshold: 5, minimum: 5 },
  { id: 'queue.backlog_age', signal: 'queue.backlog', metric: 'oldest_message_age', labels: {}, kind: 'limit', threshold: 900_000, minimum: 0 },
  { id: 'queue.backlog_size', signal: 'queue.backlog', metric: 'backlog_messages', labels: {}, kind: 'baseline', threshold: 3, minimum: 1_000, history: 5 },
  { id: 'd1.slow', signal: 'd1.activity', metric: 'query_p90', labels: {}, kind: 'baseline', threshold: 3, minimum: 50, history: 5 },
  { id: 'ai.cost', signal: 'ai_gateway.usage', metric: 'estimated_cost', labels: {}, kind: 'baseline', threshold: 2, minimum: 1_000_000, history: 5 },
  { id: 'build.failed', signal: 'worker.builds', metric: 'builds', labels: { outcome: 'failure' }, kind: 'limit', threshold: 1, minimum: 1 },
  { id: 'billing.cost', signal: 'account.billing', metric: 'billed_cost', labels: {}, kind: 'baseline', threshold: 2, minimum: 1_000_000, history: 7 },
  { id: 'workflow.failed', signal: 'workflow.events', metric: 'events', labels: { event: 'WORKFLOW_FAILURE' }, kind: 'limit', threshold: 5, minimum: 5 },
  { id: 'storage.growth', signal: 'r2.storage', metric: 'payload_bytes', also: [{ signal: 'd1.storage', metric: 'database_bytes' }], labels: {}, kind: 'baseline', threshold: 1.5, minimum: 1_000_000_000, history: 5 },
];
/** Not part of `RULES`, because the record of the incident engine has no signal for it yet. Use `[...RULES, ...TRAFFIC_RULES]`. */
export const TRAFFIC_RULES: readonly DetectionRule[] = [
  { id: 'traffic.lost', signal: 'worker.invocations', metric: 'requests', also: [{ signal: 'http.status', metric: 'requests' }], labels: {}, kind: 'drop', threshold: 0.1, minimum: 1_000, history: 5 },
];

const median = (list: number[]): number => { const s = [...list].sort((a, b) => a - b); const m = s.length / 2; return Number.isInteger(m) ? ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2 : s[Math.floor(m)] ?? 0; };
/** Fewer stored events than this cannot carry an estimate. */
const MIN_STORED = 10;
/** The newest window may end this many windows ago, or three hours. After that it says nothing about now, however recently it was read. */
const MAX_LAG_WINDOWS = 3;
const MIN_LAG_MS = 3 * 3_600_000;

const labelText = (labels: Observation['labels']): string => JSON.stringify(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1)));
const placeOf = (r: Observation['resource']): string => JSON.stringify([r.account, r.alias, r.environment, r.kind]);
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Every reading, filed once under what a rule asks for. */
class Readings {
  readonly #series = new Map<string, Observation[]>(); readonly #totals = new Map<string, Observation[]>(); readonly #places = new Map<string, Map<string, Observation['resource']>>();
  readonly #contested = new Map<string, Set<Conflict['code']>>(); readonly #newest = new Map<string, string>();
  constructor(all: readonly Observation[]) {
    const file = <T>(m: Map<string, T[]>, key: string, o: T): void => { const list = m.get(key); if (list) list.push(o); else m.set(key, [o]); };
    for (const o of all) {
      const place = placeOf(o.resource); const labels = labelText(o.labels);
      file(this.#series, `${o.signal} ${o.metric} ${labels} ${place}`, o); if (labels === '[]') file(this.#totals, this.#total(o, o.metric), o);
      const places = this.#places.get(o.signal) ?? new Map<string, Observation['resource']>(); this.#places.set(o.signal, places); if (!places.has(place)) places.set(place, o.resource);
      const kind = this.#lengthOf(o); if ((this.#newest.get(kind) ?? '') < o.window.to) this.#newest.set(kind, o.window.to);
    }
    // Old before new, and at one instant by identifier, so the order of arrival decides nothing.
    for (const list of this.#series.values()) list.sort((a, b) => compare(a.window.to, b.window.to) || compare(a.window.from, b.window.from) || compare(a.freshness.readAt, b.freshness.readAt) || compare(a.id, b.id));
    for (const c of examineReadings(all).conflicts) if (c.certainty === 'contradiction') for (const id of c.observations) this.#contested.set(id, (this.#contested.get(id) ?? new Set()).add(c.code));
  }
  #lengthOf(o: Observation): string { return `${o.signal} ${placeOf(o.resource)} ${Date.parse(o.window.to) - Date.parse(o.window.from)}`; }
  /** Whether another number of the same signal and resource is known for a later window of the same length. */
  outrun(o: Observation): boolean { return (this.#newest.get(this.#lengthOf(o)) ?? '') > o.window.to; }
  #total(o: Observation, metric: string): string { return `${o.signal} ${metric} ${placeOf(o.resource)} ${o.window.from} ${o.window.to} ${o.freshness.readAt}`; }
  resources(signal: string): Observation['resource'][] { return [...(this.#places.get(signal) ?? [])].sort(([a], [b]) => compare(a, b)).map(([, r]) => r); }
  series(rule: Pick<DetectionRule, 'signal' | 'metric' | 'labels'>, at: Observation['resource']): readonly Observation[] { return this.#series.get(`${rule.signal} ${rule.metric} ${labelText(rule.labels)} ${placeOf(at)}`) ?? []; }
  /** The totals of the same read. */
  totals(o: Observation, metric: string): readonly Observation[] { return this.#totals.get(this.#total(o, metric)) ?? []; }
  contested(evidence: readonly Observation[]): Conflict['code'][] { return [...new Set(evidence.flatMap((o) => [...(this.#contested.get(o.id) ?? [])]))].sort(compare); }
}

/** Judges the newest window of each resource. Older observations are only a baseline. */
export function detect(observations: readonly Observation[], clock: Clock, rules: readonly DetectionRule[] = RULES): Verdict[] {
  requireCurrent(observations); const readings = new Readings(observations);
  return rules.flatMap(({ also, ...first }) => [first, ...(also ?? []).map((o) => ({ ...first, ...o }))]).flatMap((rule) => readings.resources(rule.signal).flatMap((resource) => {
    const mine = readings.series(rule, resource); const now = mine.at(-1);
    if (!now) return [];
    let base: number | null | undefined; const earlier = (): number | null => (base === undefined ? base = usual(mine.filter((o) => o.window.to <= now.window.from), now, rule.history ?? 5, readings) : base); const settle = (v: Judged): Verdict => ({ ...v, contested: readings.contested(v.evidence) });
    const verdict = judge(rule, now, earlier, readings, clock); const others = mine.slice(0, -1).filter((o) => o.window.from === now.window.from && o.window.to === now.window.to);
    const conflicting = (other: Observation): Verdict => settle({ ...verdict, state: 'unknown', reason: 'CONFLICTING', evidence: [...verdict.evidence, other] });
    // Two answers of one instant have no newer one, so neither is believed.
    const twin = others.find((o) => o.freshness.readAt === now.freshness.readAt && judge(rule, o, earlier, readings, clock).state !== verdict.state); if (twin) return [conflicting(twin)];
    // A second read of the same window that said "too much" is not outvoted by a later "all is well".
    const other = verdict.state === 'normal' ? others.find((o) => judge(rule, o, earlier, readings, clock).state === 'anomaly') : undefined;
    // The other numbers of this signal are newer, so the one that is asked for is missing there. The older one cannot stand in for it.
    if (verdict.state === 'normal' && !other && readings.outrun(now)) return [settle({ ...verdict, state: 'unknown', reason: 'NEWER_WINDOW_UNREAD' })];
    return [other ? conflicting(other) : settle(verdict)];
  }));
}

/**
 * The same for stored records. A withheld record can hide a newer or worse number of its resource, so good news
 * about that resource becomes unknown. A record that nobody can place takes the good news from every resource.
 */
export function detectStored(stored: Pick<Reconciled, 'observations' | 'withheld'>, clock: Clock, rules: readonly DetectionRule[] = RULES): Verdict[] {
  const hides = (v: Verdict): boolean => stored.withheld.some(({ about }) => about === null || (about.account === v.account && about.resource === v.resource && (about.kind === null || about.kind === v.resourceKind) && (about.environment === null || about.environment === v.environment) && about.window.to > v.window.from));
  return detect(stored.observations, clock, rules).map((v) => (v.state === 'normal' && hides(v) ? { ...v, state: 'unknown', reason: 'EVIDENCE_WITHHELD' } : v));
}

type Judged = Omit<Verdict, 'contested'>;
/** The median of earlier windows of the same length, or null when too few are known. A window that was read twice counts once, with its newest read. */
function usual(earlier: readonly Observation[], now: Observation, needed: number, readings: Readings): number | null {
  const length = (w: Observation['window']): number => Date.parse(w.to) - Date.parse(w.from);
  const windows = new Map<string, Observation[]>();
  for (const o of earlier) {
    if (o.unit !== now.unit || o.aggregate !== now.aggregate || length(o.window) !== length(now.window)) continue;
    const key = `${o.window.from}/${o.window.to}`;
    const list = windows.get(key);
    if (!list || list[0]!.freshness.readAt < o.freshness.readAt) windows.set(key, [o]);
    else if (list[0]!.freshness.readAt === o.freshness.readAt) list.push(o);
  }
  const known = [...windows.values()].flatMap((list) => {
    const [o] = list as [Observation, ...Observation[]];
    if (o.value.state !== 'observed' || o.completeness.state !== 'complete' || !Number.isFinite(o.value.value) || o.sampling.state !== now.sampling.state || readings.contested(list).length > 0) return [];
    if (o.sampling.state === 'sampled' && now.sampling.state === 'sampled' && o.sampling.interval !== now.sampling.interval) return [];
    return list.every((x) => x.id === o.id) ? [o.value.value] : [];
  });
  return known.length < needed ? null : median(known);
}
function judge(rule: DetectionRule, now: Observation, baseline: () => number | null, readings: Readings, clock: Clock): Judged {
  const say = (state: Verdict['state'], reason: string, expected: number | null = null, more: Observation[] = []): Judged => ({ rule: rule.id, ruleDigest: digestOf(rule), kind: rule.kind, signal: rule.signal, metric: rule.metric, account: now.resource.account, resource: now.resource.alias, resourceKind: now.resource.kind, environment: now.resource.environment, state, reason, value: now.value.state === 'observed' ? now.value.value : now.value.lowerBound, expected, threshold: expected === null ? null : rule.kind === 'baseline' ? Math.max(expected + rule.minimum, expected * rule.threshold) : rule.kind === 'drop' ? expected * rule.threshold : Math.max(expected, rule.minimum), unit: now.unit, window: now.window, evidence: [now, ...more] });
  if (isStale(now, clock)) return say('unknown', 'STALE');
  const ended = clock.nowMs() - parseUtc(now.window.to);
  if (ended < 0 || Date.parse(now.freshness.readAt) > clock.nowMs()) return say('unknown', 'READING_FROM_THE_FUTURE');
  if (ended > Math.max(MIN_LAG_MS, MAX_LAG_WINDOWS * (parseUtc(now.window.to) - parseUtc(now.window.from)))) return say('unknown', 'WINDOW_TOO_OLD');
  if (now.value.state === 'unknown') {
    // What was seen can already be too much. It can never be proof that all is well.
    if (rule.kind === 'limit' && now.value.lowerBound !== null && now.value.lowerBound >= Math.max(rule.threshold, rule.minimum)) return say('anomaly', 'LOWER_BOUND_OVER_LIMIT', rule.threshold);
    return say('unknown', now.value.reason.toUpperCase());
  }
  if (now.completeness.state !== 'complete') return say('unknown', 'READING_INCOMPLETE');
  if (!Number.isFinite(now.value.value) || now.sampling.state === 'unknown') return say('unknown', 'READING_UNUSABLE');
  const value = now.value.value;
  const thin = now.sampling.state === 'sampled' && value / now.sampling.interval < MIN_STORED;
  if (rule.kind === 'limit') return value >= Math.max(rule.threshold, rule.minimum) ? (thin ? say('unknown', 'SAMPLE_TOO_SMALL', rule.threshold) : say('anomaly', 'OVER_LIMIT', rule.threshold)) : say('normal', 'WITHIN_LIMIT', rule.threshold);
  if (rule.kind === 'share') {
    const [total, ...rest] = readings.totals(now, rule.of ?? '');
    if (total && rest.some((o) => o.value.state !== total.value.state || (o.value.state === 'observed' && total.value.state === 'observed' && o.value.value !== total.value.value))) return say('unknown', 'CONFLICTING', null, [total, ...rest]);
    if (!total || total.value.state !== 'observed' || total.completeness.state !== 'complete' || total.sampling.state !== now.sampling.state || (total.sampling.state === 'sampled' && now.sampling.state === 'sampled' && total.sampling.interval !== now.sampling.interval) || !Number.isFinite(total.value.value) || total.value.value <= 0) return say('unknown', 'TOTAL_UNKNOWN');
    const limit = total.value.value * rule.threshold;
    if (value < rule.minimum || value < limit) return say('normal', 'WITHIN_LIMIT', limit, [total]);
    return thin ? say('unknown', 'SAMPLE_TOO_SMALL', limit, [total]) : say('anomaly', 'SHARE_OVER_LIMIT', limit, [total]);
  }
  const expected = baseline(); if (expected === null) return say('unknown', 'TOO_LITTLE_HISTORY');
  if (rule.kind === 'drop') {
    if (expected < rule.minimum) return say('unknown', 'TOO_LITTLE_TRAFFIC', expected);
    if (value > expected * rule.threshold) return say('normal', 'NEAR_BASELINE', expected);
    return thin ? say('unknown', 'SAMPLE_TOO_SMALL', expected) : say('anomaly', 'FAR_BELOW_BASELINE', expected);
  }
  if (value - expected < rule.minimum || value < expected * rule.threshold) return say('normal', 'NEAR_BASELINE', expected);
  return thin ? say('unknown', 'SAMPLE_TOO_SMALL', expected) : say('anomaly', 'OVER_BASELINE', expected);
}
