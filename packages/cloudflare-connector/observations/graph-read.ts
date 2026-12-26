import { AxalError, digestOf, toUtc } from '../contracts.ts';
import { GRAPH_TEMPLATES, type GraphMetric, type GraphTemplate } from './catalog.ts';
import { asList, asNumber, asRecord, asTime, Call, checkWindow, type Json, type ReadContext } from './call.ts';
import { GRAPHQL_PATH, queryText, settingsText } from './graphql.ts';
import { freshness, observed, seal, unknown, type Completeness, type Draft, type Measured, type Observation, type Sampling, type TimeWindow, type UnknownReason } from './observation.ts';
import type { Grant } from './port.ts';
import { refOf } from './scope.ts';

const PAGE = 1_000;
const templates = new Map(GRAPH_TEMPLATES.map((t) => [t.id, t]));

type Settings = { ok: true; fields: string[] | null; maxWindowMs: number; retentionMs: number; page: number } | { ok: false; reason: UnknownReason };
type Row = { at: number; labels: Record<string, string>; values: (number | null)[]; interval: number | null };
type Rows = { rows: Row[]; failure: UnknownReason | null; digests: string[] };

/** Runs the fixed GraphQL templates. It keeps the limits of each dataset for ten minutes. */
export class GraphReader {
  readonly #at: ReadContext;
  readonly #settings = new Map<string, { until: number; value: Settings }>();
  constructor(at: ReadContext) { this.#at = at; }

  async read(templateId: string, alias: string, window: TimeWindow): Promise<Observation[]> {
    const t = templates.get(templateId);
    if (!t) throw new AxalError('TEMPLATE_UNKNOWN', 'there is no read with this id');
    const { scope, clock } = this.#at;
    const grant = scope.resolve(alias, t.resource);
    const parent = t.parent === 'accounts' ? scope.account(grant) : scope.resolve(grant.zone ?? '', 'zone');
    const { from, to } = checkWindow(window, clock, t.bucket.ms);
    if (to - from > t.retentionMs) throw new AxalError('WINDOW_INVALID', 'the window is longer than the dataset keeps data');

    const call = new Call(this.#at);
    const settings = await this.#limits(t, parent, call);
    const read = settings.ok ? await this.#rows(t, grant, parent, from, to, settings, call) : { rows: [], failure: settings.reason, digests: [] };
    return this.#observations(t, grant, window, from, to, settings, read, call.requests);
  }

  async #limits(t: GraphTemplate, parent: Grant, call: Call): Promise<Settings> {
    const now = this.#at.clock.nowMs();
    const key = `${t.dataset}/${parent.alias}`;
    const known = this.#settings.get(key);
    if (known && now < known.until) return known.value;
    const answer = await call.send('graphql', { operation: `${t.id}.settings`, method: 'POST', path: GRAPHQL_PATH, query: {}, body: { query: settingsText(t), variables: { scope: parent.tag } } });
    if (!answer.ok) return answer;
    const node = asRecord(asRecord(asRecord(only(answer.body, t.parent))['settings'])[t.dataset]);
    const seconds = (name: string): number | null => { const n = asNumber(node[name]); return n === null || n === 0 ? null : n * 1_000; };
    const maxDuration = seconds('maxDuration'); const notOlderThan = seconds('notOlderThan'); const page = asNumber(node['maxPageSize']);
    const value: Settings = node['enabled'] !== true || maxDuration === null || notOlderThan === null || !page ? { ok: false, reason: 'not_eligible' }
      : { ok: true, fields: asList(node['availableFields'])?.filter((f): f is string => typeof f === 'string') ?? null, maxWindowMs: Math.min(maxDuration, t.maxWindowMs), retentionMs: Math.min(notOlderThan, t.retentionMs), page: Math.min(PAGE, Math.floor(page)) };
    this.#settings.set(key, { until: now + 600_000, value });
    return value;
  }

  /**
   * There are no cursors. So a full page means "maybe more": the window is cut in half and read again,
   * down to one bucket. Half-open windows on bucket boundaries return each row exactly once.
   */
  async #rows(t: GraphTemplate, grant: Grant, parent: Grant, from: number, to: number, limits: Extract<Settings, { ok: true }>, call: Call): Promise<Rows> {
    const out: Rows = { rows: [], failure: null, digests: [] };
    if (from < this.#at.clock.nowMs() - limits.retentionMs) return { ...out, failure: 'out_of_retention' };
    const step = Math.max(t.bucket.ms, Math.floor(limits.maxWindowMs / t.bucket.ms) * t.bucket.ms);
    const todo: [number, number][] = [];
    for (let at = from; at < to; at += step) todo.push([at, Math.min(at + step, to)]);
    // Known before the first request: do not spend a budget that cannot give a whole answer.
    if (todo.length > this.#at.budget.remaining('graphql') || todo.length + call.requests > this.#at.budget.limits.maxRequestsPerRead) return { ...out, failure: this.#at.budget.blocked() ? 'rate_limited' : 'budget_exhausted' };
    for (let next = todo.shift(); next; next = todo.shift()) {
      const [start, end] = next;
      const answer = await call.send('graphql', { operation: t.id, method: 'POST', path: GRAPHQL_PATH, query: {}, body: { query: queryText(t), variables: { scope: parent.tag, resource: grant.tag, from: toUtc(start), to: toUtc(end), limit: limits.page } } });
      if (!answer.ok) return { ...out, failure: answer.reason };
      const list = asList(asRecord(only(answer.body, t.parent))['rows']);
      if (!list || list.length > limits.page) return { ...out, failure: 'malformed' };
      out.digests.push(digestOf(list));
      if (list.length === limits.page) {
        if (end - start <= t.bucket.ms) return { ...out, failure: 'truncated' };
        const middle = start + Math.floor((end - start) / t.bucket.ms / 2) * t.bucket.ms;
        todo.unshift([start, middle], [middle, end]);
        continue;
      }
      const seen = new Set<string>();
      for (const raw of list) {
        const row = parseRow(t, asRecord(raw), grant.tag);
        if (row === 'foreign') return { ...out, failure: 'foreign_rows' };
        if (row === null || row.at < start || row.at >= end || seen.has(row.key)) return { ...out, failure: 'malformed' };
        seen.add(row.key);
        out.rows.push(row.row);
      }
    }
    return out;
  }

  #observations(t: GraphTemplate, grant: Grant, window: TimeWindow, from: number, to: number, settings: Settings, read: Rows, requests: number): Observation[] {
    const now = this.#at.clock.nowMs();
    const expected = (to - from) / t.bucket.ms;
    const seen = new Set(read.rows.map((r) => r.at));
    const failure = read.failure ?? (read.rows.length === 0 ? 'no_rows' : now < to + t.settleMs ? 'unsettled' : seen.size < expected ? 'gaps' : null);
    const completeness: Completeness = { state: failure === null ? 'complete' : read.rows.length > 0 ? 'partial' : 'unknown', expectedBuckets: expected, seenBuckets: read.rows.length > 0 ? seen.size : null };
    const intervals = read.rows.map((r) => r.interval);
    const sampling: Sampling = intervals.length === 0 || intervals.includes(null) ? { state: 'unknown' } : Math.max(...intervals as number[]) <= 1 ? { state: 'unsampled' } : { state: 'sampled', interval: Math.max(...intervals as number[]) };
    const base = {
      signal: t.signal, resource: refOf(grant), window, sampling, completeness, attribution: { state: 'direct' as const }, freshness: freshness(now, window.to, t.staleAfterMs),
      provenance: { template: t.id, dataset: t.dataset, requestDigest: digestOf({ template: t.id, alias: grant.alias, window }), responseDigest: read.digests.length ? digestOf(read.digests) : null, requests, verification: 'mock-only' as const, documentation: t.documentation },
    };
    const column = (name: string): number => t.metrics.findIndex((m) => m.name === name);
    const broken = new Set((t.atMost ?? []).filter(([low, high]) => read.rows.some((r) => (r.values[column(low)] ?? 0) > (r.values[column(high)] ?? Infinity))).flat());
    return t.metrics.flatMap((metric, i) => {
      const available = !settings.ok || settings.fields === null || settings.fields.includes(metric.select.replace('.', '_'));
      const make = (labels: Record<string, string>, rows: Row[], absent: Measured | null): Observation => {
        const caveats = [...t.caveats, ...(sampling.state !== 'unsampled' && Object.keys(labels).length > 0 ? ['RARE_LABELS_CAN_BE_MISSED'] : [])];
        const draft: Draft = { ...base, metric: metric.name, unit: metric.unit, aggregate: metric.aggregate, labels, caveats, series: series(metric, i, rows), value: absent ?? join(metric, i, rows, failure) };
        if (available && broken.has(metric.name)) return seal({ ...draft, series: [], completeness: { ...completeness, state: 'unknown' }, value: unknown('inconsistent') });
        return seal(available ? draft : { ...draft, series: [], value: unknown('not_eligible') });
      };
      const total = make({}, read.rows, usagePrice(t, metric, i, read.rows, failure));
      if (metric.aggregate !== 'sum') return [total];
      const byLabel = t.labels.flatMap((label) => {
        const present = [...new Set(read.rows.map((r) => r.labels[label.name] ?? 'other'))].sort();
        // Rows of other labels prove that the dataset was collected. Only unsampled data also proves a zero.
        const none = failure === null && sampling.state === 'unsampled' ? observed(0) : unknown(failure ?? 'no_rows');
        return [
          ...present.map((v) => make({ [label.name]: v }, read.rows.filter((r) => r.labels[label.name] === v), null)),
          ...(label.always ?? []).filter((v) => !present.includes(v)).map((v) => make({ [label.name]: v }, [], none)),
        ];
      });
      return [total, ...byLabel];
    });
  }
}

/** The one account or zone of an answer. More or fewer than one is not our answer. */
const only = (body: Json, parent: 'accounts' | 'zones'): unknown => {
  const list = asList(asRecord(asRecord(body['data'])['viewer'])[parent]);
  return list?.length === 1 ? list[0] : null;
};

function parseRow(t: GraphTemplate, raw: Json, tag: string): 'foreign' | null | { at: number; key: string; row: Row } {
  const d = asRecord(raw['dimensions']);
  if (d[t.field] !== tag) return 'foreign';
  const at = asTime(d[t.bucket.field]);
  if (at === null || at % t.bucket.ms !== 0) return null;
  const labels = Object.fromEntries(t.labels.map((l) => {
    const value = l.classify ? l.classify(d[l.dimension]) : d[l.dimension];
    return [l.name, typeof value === 'string' && l.values.includes(value) ? value : 'other'];
  }));
  const values = t.metrics.map(({ select }) => { const [group = '', field] = select.split('.'); return asNumber(field === undefined ? raw[group] : asRecord(raw[group])[field]); });
  const interval = t.sampleInterval ? asNumber(asRecord(raw['avg'])['sampleInterval']) : null;
  return { at, key: JSON.stringify([at, ...t.labels.map((l) => d[l.dimension] ?? null)]), row: { at, labels, values, interval } };
}

const combine = (metric: GraphMetric, numbers: number[]): number => {
  const n = metric.aggregate === 'sum' ? numbers.reduce((a, b) => a + b, 0) : Math.max(...numbers);
  return metric.scale === undefined ? n : Math.round(n * metric.scale);
};
function join(metric: GraphMetric, i: number, rows: Row[], failure: UnknownReason | null): Measured {
  const numbers = rows.map((r) => r.values[i] ?? null);
  const known = numbers.filter((n): n is number => n !== null);
  const partial = known.length ? combine(metric, known) : null;
  if (failure) return unknown(failure, partial);
  return known.length < numbers.length || partial === null ? unknown('malformed', partial) : observed(partial);
}
function series(metric: GraphMetric, i: number, rows: Row[]): { at: string; value: Measured }[] {
  return [...new Set(rows.map((r) => r.at))].sort((a, b) => a - b).map((at) => ({ at: toUtc(at), value: join(metric, i, rows.filter((r) => r.at === at), null) }));
}
/** Requests without any cost can be cached or have no known price. The dataset does not say which. */
function usagePrice(t: GraphTemplate, metric: GraphMetric, i: number, rows: Row[], failure: UnknownReason | null): Measured | null {
  if (!metric.zeroNeedsNoUsage || failure !== null) return null;
  const usage = t.metrics.findIndex((m) => m.select === 'count');
  return rows.some((r) => (r.values[usage] ?? 1) > 0 && r.values[i] === 0) ? unknown('cost_not_available', combine(metric, rows.map((r) => r.values[i] ?? 0))) : null;
}
