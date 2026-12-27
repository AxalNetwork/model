import { digestOf, parseUtc, type Clock } from '#shared';
import { isStale, type Observation, type Unit } from '../observations/index.ts';

/**
 * One rule for one number. `limit` compares with a fixed value, `baseline` with the median of earlier
 * windows, `share` with another metric of the same window, for example errors per request.
 */
export type DetectionRule = {
  id: string; signal: string; metric: string; labels: Readonly<Record<string, string>>;
  kind: 'limit' | 'baseline' | 'share';
  /** Limit: the value. Baseline: the factor over the median. Share: the fraction. */
  threshold: number;
  /** Smaller changes than this are noise, whatever the factor. */
  minimum: number;
  /** For `share`: the metric to divide by. */
  of?: string;
  /** For `baseline`: how many earlier windows must be known. */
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
  reason: string; value: number | null; expected: number | null; /** The value from which this is an anomaly, `minimum` included. Null when it could not be worked out. */ threshold: number | null; unit: Unit;
  window: Observation['window']; evidence: Observation[];
};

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

const sameResource = (a: Observation['resource'], b: Observation['resource']): boolean => a.account === b.account && a.alias === b.alias && a.environment === b.environment;
const same = (o: Observation, r: Pick<DetectionRule, 'signal' | 'metric' | 'labels'>, at: Observation['resource']): boolean => o.signal === r.signal && o.metric === r.metric && sameResource(o.resource, at) && JSON.stringify(Object.entries(o.labels).sort()) === JSON.stringify(Object.entries(r.labels).sort());
const median = (list: number[]): number => { const s = [...list].sort((a, b) => a - b); const m = s.length / 2; return Number.isInteger(m) ? ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2 : s[Math.floor(m)] ?? 0; };
/** Fewer stored events than this cannot carry an estimate. */
const MIN_STORED = 10;
/** The newest window may end this many windows ago, or three hours. After that it says nothing about now, however recently it was read. */
const MAX_LAG_WINDOWS = 3;
const MIN_LAG_MS = 3 * 3_600_000;

/** Judges the newest window of each resource. Older observations are only a baseline. */
export function detect(observations: readonly Observation[], clock: Clock, rules: readonly DetectionRule[] = RULES): Verdict[] {
  return rules.flatMap(({ also, ...first }) => [first, ...(also ?? []).map((o) => ({ ...first, ...o }))]).flatMap((rule) => {
    const resources = [...new Map(observations.filter((o) => o.signal === rule.signal).map((o) => [`${o.resource.account}/${o.resource.alias}/${o.resource.environment}`, o.resource] as const)).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => r);
    return resources.flatMap((resource) => {
      const mine = observations.filter((o) => same(o, rule, resource)).sort((a, b) => (a.window.to < b.window.to ? -1 : a.window.to > b.window.to ? 1 : a.freshness.readAt < b.freshness.readAt ? -1 : 1));
      const now = mine.at(-1);
      if (!now) return [];
      const earlier = mine.slice(0, -1).filter((o) => o.window.to <= now.window.from);
      const verdict = judge(rule, now, earlier, observations, clock);
      // A second read of the same window that said "too much" is not outvoted by a later "all is well".
      const other = verdict.state === 'normal' ? mine.slice(0, -1).filter((o) => o.window.from === now.window.from && o.window.to === now.window.to).find((o) => judge(rule, o, earlier, observations, clock).state === 'anomaly') : undefined;
      return [other ? { ...verdict, state: 'unknown' as const, reason: 'CONFLICTING', evidence: [...verdict.evidence, other] } : verdict];
    });
  });
}

function judge(rule: DetectionRule, now: Observation, earlier: Observation[], all: readonly Observation[], clock: Clock): Verdict {
  const say = (state: Verdict['state'], reason: string, expected: number | null = null, more: Observation[] = []): Verdict => ({ rule: rule.id, ruleDigest: digestOf(rule), kind: rule.kind, signal: rule.signal, metric: rule.metric, account: now.resource.account, resource: now.resource.alias, resourceKind: now.resource.kind, environment: now.resource.environment, state, reason, value: now.value.state === 'observed' ? now.value.value : now.value.lowerBound, expected, threshold: expected === null ? null : rule.kind === 'baseline' ? Math.max(expected + rule.minimum, expected * rule.threshold) : Math.max(expected, rule.minimum), unit: now.unit, window: now.window, evidence: [now, ...more] });
  if (isStale(now, clock)) return say('unknown', 'STALE');
  const ended = clock.nowMs() - parseUtc(now.window.to);
  if (ended > Math.max(MIN_LAG_MS, MAX_LAG_WINDOWS * (parseUtc(now.window.to) - parseUtc(now.window.from)))) return say('unknown', 'WINDOW_TOO_OLD');
  if (now.value.state === 'unknown') {
    // What was seen can already be too much. It can never be proof that all is well.
    if (rule.kind === 'limit' && now.value.lowerBound !== null && now.value.lowerBound >= Math.max(rule.threshold, rule.minimum)) return say('anomaly', 'LOWER_BOUND_OVER_LIMIT', rule.threshold);
    return say('unknown', now.value.reason.toUpperCase());
  }
  const value = now.value.value;
  const thin = now.sampling.state === 'sampled' && value / now.sampling.interval < MIN_STORED;
  if (rule.kind === 'limit') return value >= Math.max(rule.threshold, rule.minimum) ? (thin ? say('unknown', 'SAMPLE_TOO_SMALL', rule.threshold) : say('anomaly', 'OVER_LIMIT', rule.threshold)) : say('normal', 'WITHIN_LIMIT', rule.threshold);
  if (rule.kind === 'share') {
    const total = all.find((o) => o.signal === rule.signal && o.metric === rule.of && sameResource(o.resource, now.resource) && Object.keys(o.labels).length === 0 && o.window.from === now.window.from && o.window.to === now.window.to && o.freshness.readAt === now.freshness.readAt);
    if (!total || total.value.state !== 'observed' || total.value.value === 0) return say('unknown', 'TOTAL_UNKNOWN');
    const limit = total.value.value * rule.threshold;
    if (value < rule.minimum || value < limit) return say('normal', 'WITHIN_LIMIT', limit, [total]);
    return thin ? say('unknown', 'SAMPLE_TOO_SMALL', limit, [total]) : say('anomaly', 'SHARE_OVER_LIMIT', limit, [total]);
  }
  // One value for each window, so a window that was read twice does not count twice.
  const windows = new Map(earlier.map((o) => [`${o.window.from}/${o.window.to}`, o]));
  const known = [...windows.values()].flatMap((o) => (o.value.state === 'observed' && Date.parse(o.window.to) - Date.parse(o.window.from) === Date.parse(now.window.to) - Date.parse(now.window.from) ? [o.value.value] : []));
  if (known.length < (rule.history ?? 5)) return say('unknown', 'TOO_LITTLE_HISTORY');
  const expected = median(known);
  if (value - expected < rule.minimum || value < expected * rule.threshold) return say('normal', 'NEAR_BASELINE', expected);
  return thin ? say('unknown', 'SAMPLE_TOO_SMALL', expected) : say('anomaly', 'OVER_BASELINE', expected);
}
