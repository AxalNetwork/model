import { AxalError, deriveId, digestOf, parseUtc, toUtc } from '../contracts.ts';
import { asList, asNumber, asRecord, asTime, Call, checkWindow, type Json, type ReadContext } from './call.ts';
import { REST_TEMPLATES, type RestTemplateId } from './catalog.ts';
import { freshness, observed, seal, unknown, type Attribution, type Draft, type Measured, type Observation, type Sampling, type TimeWindow, type Unit, type UnknownReason } from './observation.ts';
import type { Grant } from './port.ts';
import { historyProblem, versionRef, wholeTraffic, type Deployment, type ReleaseHistory } from './releases.ts';
import { refOf } from './scope.ts';

const V4 = '/client/v4';
const MINUTE = 60_000;
const SHA = /^[0-9a-f]{40}$/;
const OUTCOMES = ['success', 'failure', 'canceled', 'other'] as const;
export type BuildRun = { commitSha: string | null; outcome: (typeof OUTCOMES)[number]; finishedAt: string; durationMs: number | null };
/** One product on one day. It belongs to the account, or to a zone when Cloudflare says so. Never to a Worker. */
export type Charge = { day: string; service: string; costMicros: number; currency: string; zone: string | null; /** It belongs to a zone that this session may not see. */ outside: boolean; quantity: number; unit: string };
export type Bill = { state: 'read'; charges: readonly Charge[]; complete: boolean } | { state: 'unknown'; reason: UnknownReason };

/** Reads that use plain API paths. Each path is built here from granted identifiers. */
export class RestReader {
  readonly #at: ReadContext;
  constructor(at: ReadContext) { this.#at = at; }

  /** Finished builds in the window. The list is newest first, so reading stops at the first older one. */
  async builds(alias: string, window: TimeWindow): Promise<{ runs: BuildRun[]; observations: Observation[] }> {
    const { grant, account, call, from, to } = this.#start('worker', alias, window);
    const runs: BuildRun[] = [];
    let running = 0;
    let failure: UnknownReason | null = grant.buildTag === undefined ? 'not_eligible' : null;
    if (from < this.#now() - 90 * 86_400_000) failure ??= 'out_of_retention';
    const seen = new Set<unknown>();
    for (let page = 1, more = failure === null; more; page += 1) {
      const answer = await call.send('rest', get('cf.worker.builds', `/accounts/${account.tag}/builds/workers/${grant.buildTag}/builds`, { page: String(page), per_page: '50' }));
      if (!answer.ok) { failure = answer.reason; break; }
      const list = asList(answer.body['result']);
      if (!list) { failure = 'malformed'; break; }
      let fresh = 0;
      for (const raw of list.map(asRecord)) {
        const created = asTime(raw['created_on']);
        if (created === null) { failure = 'malformed'; continue; }
        if (created < from) more = false;
        if (seen.has(raw['build_uuid'])) continue;
        seen.add(raw['build_uuid']); fresh += 1;
        if (created < from || created >= to) continue;
        const stopped = asTime(raw['stopped_on']); const started = asTime(raw['running_on']);
        if (stopped === null) { running += 1; continue; }
        const said = raw['build_outcome'] === 'cancelled' ? 'canceled' : raw['build_outcome'];
        const sha = asRecord(raw['build_trigger_metadata'])['commit_hash'];
        runs.push({ commitSha: typeof sha === 'string' && SHA.test(sha) ? sha : null, outcome: OUTCOMES.find((o) => o === said) ?? 'other', finishedAt: toUtc(stopped), durationMs: started === null || stopped < started ? null : stopped - started });
      }
      // The service may give smaller pages than were asked for, so a short page is not the end.
      if (fresh === 0) more = false;
    }
    const of = (label: string): Measured => { const n = runs.filter((r) => r.outcome === label).length; return failure ? unknown(failure, runs.length ? n : null) : observed(n); };
    const observations = OUTCOMES.map((label) => this.#one('cf.worker.builds', grant, window, call, { metric: 'builds', unit: 'builds', value: of(label), labels: { outcome: label }, caveats: running > 0 ? ['BUILDS_STILL_RUNNING'] : [] }));
    return { runs, observations };
  }

  async deployments(alias: string, window: TimeWindow): Promise<{ history: ReleaseHistory; observations: Observation[] }> {
    const { grant, account, call, from, to } = this.#start('worker', alias, window);
    const path = `/accounts/${account.tag}/workers/scripts/${grant.tag}/deployments`;
    const readAt = toUtc(this.#now()); const list: Deployment[] = [];
    let failure: UnknownReason | null = null;
    let complete = false; let ended = false; const known = new Map<string, string>();
    const page = async (n: number): Promise<Deployment[] | null> => {
      const answer = await call.send('rest', get('cf.worker.deployments', path, { page: String(n), per_page: '100' }));
      if (!answer.ok) { failure = answer.reason; return null; }
      const items = asList(asRecord(answer.body['result'])['deployments'])?.map((raw) => deploymentOf(asRecord(raw), grant));
      if (!items || items.includes(null)) { failure = 'malformed'; return null; }
      return items as Deployment[];
    };
    for (let n = 1; n <= 20 && !complete && !ended && failure === null; n += 1) {
      const items = await page(n);
      if (!items) break;
      let fresh = 0;
      for (const d of items) {
        const key = d.occurrence!; const body = JSON.stringify(d); const previous = known.get(key);
        if (previous === undefined) { known.set(key, body); list.push(d); fresh += 1; }
        else if (previous !== body) { failure = 'inconsistent'; break; }
      }
      if (items.some((d) => parseUtc(d.at) <= from)) complete = true;
      else if (fresh === 0) ended = true; // the Worker is younger than the window
    }
    if (failure === null && !complete && !ended) failure = 'gaps';
    // A deployment during the read would leave a stale "current" version. So the newest one is read again.
    if (failure === null && list.length > 0) {
      const again = await page(1);
      if (again && JSON.stringify(again[0]) !== JSON.stringify(list[0])) { complete = false; failure = 'unsettled'; }
    }
    // Two different deployments at one instant contradict each other. Everything else that is wrong is a broken answer.
    const problem = historyProblem(list); if (failure === null && problem) failure = problem === 'history_conflicting' ? 'inconsistent' : 'malformed';
    const count = list.filter((d) => parseUtc(d.at) >= from && parseUtc(d.at) < to).length;
    const value = failure ? unknown(failure, list.length ? count : null) : list.length === 0 ? unknown('no_rows') : observed(count);
    const history: ReleaseHistory = failure || list.length === 0 ? { state: 'unknown', reason: failure ?? 'no_rows' } : { state: 'read', deployments: list, complete, readAt, resource: refOf(grant) };
    return { history, observations: [this.#one('cf.worker.deployments', grant, window, call, { metric: 'deployments', unit: 'deployments', value, caveats: ['A_DEPLOYMENT_IS_NOT_PROOF_OF_HEALTH'] })] };
  }

  /** The backlog at this moment. */
  async backlog(alias: string): Promise<Observation[]> {
    const grant = this.#at.scope.resolve(alias, 'queue');
    const account = this.#at.scope.account(grant);
    const call = new Call(this.#at);
    const answer = await call.send('rest', get('cf.queue.backlog', `/accounts/${account.tag}/queues/${grant.tag}/metrics`));
    const result = answer.ok ? asRecord(answer.body['result']) : {};
    const now = toUtc(this.#now());
    const window = { from: now, to: now };
    const read = (n: number | null): Measured => (!answer.ok ? unknown(answer.reason) : n === null ? unknown('malformed') : observed(n));
    const count = asNumber(result['backlog_count']); const oldest = asNumber(result['oldest_message_timestamp_ms']);
    const age = answer.ok && count === 0 ? unknown('not_applicable') : read(oldest === null || oldest === 0 || oldest > this.#now() ? null : this.#now() - oldest);
    const make = (metric: string, unit: Unit, value: Measured): Observation => this.#one('cf.queue.backlog', grant, window, call, { metric, unit, value, aggregate: 'latest', sampling: { state: 'unsampled' }, staleAfterMs: 5 * MINUTE });
    return [make('backlog_messages', 'messages', read(count)), make('backlog_bytes', 'bytes', read(asNumber(result['backlog_bytes']))), make('oldest_message_age', 'milliseconds', age)];
  }

  /**
   * Counts log events and errors. An empty answer about errors means none only if other events of the
   * same Worker were stored, because a Worker without logs gives the same empty answer.
   */
  async logErrors(alias: string, window: TimeWindow): Promise<Observation[]> { return this.#telemetry('cf.worker.log_errors', alias, window, 'error_events', { key: '$metadata.error', operation: 'exists', type: 'string' }, 'log_events'); }
  async traces(alias: string, window: TimeWindow): Promise<Observation[]> { return this.#telemetry('cf.worker.traces', alias, window, 'traced_events', { key: '$metadata.traceId', operation: 'exists', type: 'string' }, 'events'); }

  async #telemetry(id: 'cf.worker.log_errors' | 'cf.worker.traces', alias: string, window: TimeWindow, metric: string, filter: Json, allMetric: string): Promise<Observation[]> {
    const { grant, account, call, from, to } = this.#start('worker', alias, window);
    if (to - from > 7 * 86_400_000) throw new AxalError('WINDOW_INVALID', 'a log query covers at most seven days');
    const old = from < this.#now() - 7 * 86_400_000;
    const count = async (filters: Json[]): Promise<{ value: Measured; sampling: Sampling }> => {
      if (old) return { value: unknown('out_of_retention'), sampling: { state: 'unknown' } };
      // `dry` runs the query without storing it. No event text is requested or read.
      const body = { queryId: 'axal-count', view: 'calculations', dry: true, ignoreSeries: true, timeframe: { from, to }, parameters: { filters: [{ key: '$metadata.service', operation: 'eq', type: 'string', value: grant.tag }, ...filters], filterCombination: 'and', calculations: [{ operator: 'count', alias: 'n' }] } };
      const answer = await call.send('rest', { operation: id, method: 'POST', path: `${V4}/accounts/${account.tag}/workers/observability/telemetry/query`, query: {}, body });
      if (!answer.ok) return { value: unknown(answer.reason), sampling: { state: 'unknown' } };
      const result = asRecord(answer.body['result']);
      // A run that has not finished has counted a part.
      const status = asRecord(result['run'])['status'];
      if (typeof status === 'string' && status !== 'COMPLETED') return { value: unknown('truncated'), sampling: { state: 'unknown' } };
      const calculation = (asList(result['calculations']) ?? []).map(asRecord).find((c) => c['alias'] === 'n');
      const aggregates = asList(calculation?.['aggregates'])?.map(asRecord);
      if (!aggregates) return { value: unknown('malformed'), sampling: { state: 'unknown' } };
      const values = aggregates.map((a) => asNumber(a['value'])); const intervals = aggregates.map((a) => asNumber(a['sampleInterval']));
      const abr = asNumber(asRecord(result['statistics'])['abr_level']) ?? 1;
      if (values.includes(null)) return { value: unknown('malformed'), sampling: { state: 'unknown' } };
      const interval = intervals.includes(null) ? null : Math.max(1, ...intervals as number[]);
      const sampling: Sampling = interval === null ? { state: 'unknown' } : interval > 1 || abr !== 1 ? { state: 'sampled', interval } : { state: 'unsampled' };
      return { value: aggregates.length === 0 ? unknown('no_rows') : observed((values as number[]).reduce((a, b) => a + b, 0)), sampling };
    };
    const all = await count([]);
    const some = await count([filter]);
    const settled = this.#now() >= to + 2 * MINUTE;
    const zero = some.value.state === 'unknown' && some.value.reason === 'no_rows' && all.value.state === 'observed' && all.value.value > 0 && all.sampling.state === 'unsampled';
    const settle = (v: Measured): Measured => (v.state === 'observed' && !settled ? unknown('unsettled', v.value) : v);
    return [
      this.#one(id, grant, window, call, { metric: allMetric, unit: 'events', value: settle(all.value), sampling: all.sampling }),
      this.#one(id, grant, window, call, { metric, unit: 'events', value: settle(zero ? observed(0) : some.value), sampling: zero ? all.sampling : some.sampling, ...(id === 'cf.worker.traces' ? { caveats: ['TRACE_FILTER_NOT_ON_THE_PAGE'] } : {}) }),
    ];
  }

  /** Billable usage of one account, by day and product. The endpoint is an alpha and covers pay-as-you-go only. */
  async billing(alias: string, window: TimeWindow): Promise<{ bill: Bill; observations: Observation[] }> {
    const DAY = 86_400_000;
    const account = this.#at.scope.resolve(alias, 'account');
    const { from, to } = checkWindow(window, this.#at.clock, DAY);
    if (to - from > 31 * DAY) throw new AxalError('WINDOW_INVALID', 'a billing read covers at most 31 days');
    const call = new Call(this.#at);
    const answer = await call.send('rest', get('cf.account.billing', `/accounts/${account.tag}/billable-usage`, { from: window.from.slice(0, 10), to: toUtc(to - DAY).slice(0, 10) }));
    const list = answer.ok ? asList(answer.body['result']) : null;
    const charges = list?.map((raw) => chargeOf(asRecord(raw), account, this.#at)) ?? [];
    let failure: UnknownReason | null = !answer.ok ? answer.reason : list === null || charges.includes(null) ? 'malformed' : charges.includes('foreign') ? 'foreign_rows' : charges.length === 0 ? 'no_rows' : null;
    const kept = charges.filter((c): c is Charge => c !== null && c !== 'foreign').filter((c) => parseUtc(`${c.day}T00:00:00.000Z`) >= from && parseUtc(`${c.day}T00:00:00.000Z`) < to);
    if (failure === null && kept.some((c) => c.currency !== 'USD')) failure = 'cost_not_available';
    const days = new Set(kept.map((c) => c.day)).size;
    if (failure === null && days < (to - from) / DAY) failure = 'gaps';
    // Usage of the last day arrives late. Two days is our margin, not a documented one.
    if (failure === null && this.#now() < to + 2 * DAY) failure = 'unsettled';
    const total = (list: Charge[]): number => list.reduce((sum, c) => sum + c.costMicros, 0);
    const shared: Attribution = { state: 'shared', across: account.alias };
    const make = (labels: Record<string, string>, list: Charge[]): Observation => this.#one('cf.account.billing', account, window, call, { metric: 'billed_cost', unit: 'usd_micros', labels, value: failure ? unknown(failure, list.length ? total(list) : null) : observed(total(list)), attribution: shared, caveats: ['USAGE_CHARGES_ONLY_NO_PLAN_FEES', 'ALPHA_ENDPOINT'], staleAfterMs: DAY, sampling: { state: 'unsampled' } });
    const services = [...new Set(kept.map((c) => c.service))].sort();
    return { bill: failure && failure !== 'gaps' && failure !== 'unsettled' ? { state: 'unknown', reason: failure } : { state: 'read', charges: kept, complete: failure === null }, observations: [make({}, kept), ...services.map((s) => make({ service: s }, kept.filter((c) => c.service === s)))] };
  }

  #now(): number { return this.#at.clock.nowMs(); }
  #start(kind: 'worker', alias: string, window: TimeWindow): { grant: Grant; account: Grant; call: Call; from: number; to: number } {
    const grant = this.#at.scope.resolve(alias, kind);
    return { grant, account: this.#at.scope.account(grant), call: new Call(this.#at), ...checkWindow(window, this.#at.clock, MINUTE) };
  }
  #one(id: RestTemplateId, grant: Grant, window: TimeWindow, call: Call, o: { metric: string; unit: Unit; value: Measured } & Partial<Pick<Draft, 'labels' | 'aggregate' | 'sampling' | 'attribution' | 'caveats'>> & { staleAfterMs?: number }): Observation {
    const t = REST_TEMPLATES[id];
    return seal({
      signal: t.signal, metric: o.metric, resource: refOf(grant), labels: o.labels ?? {}, window, value: o.value, unit: o.unit, aggregate: o.aggregate ?? 'sum', series: [], sampling: o.sampling ?? { state: 'unsampled' },
      completeness: { state: o.value.state === 'observed' ? 'complete' : o.value.lowerBound === null ? 'unknown' : 'partial', expectedBuckets: null, seenBuckets: null }, attribution: o.attribution ?? { state: 'direct' },
      provenance: { template: id, dataset: t.dataset, requestDigest: digestOf({ template: id, alias: grant.alias, window }), responseDigest: null, requests: call.requests, verification: 'mock-only', documentation: t.documentation },
      freshness: freshness(this.#now(), window.to, o.staleAfterMs ?? 30 * MINUTE), caveats: o.caveats ?? [],
    });
  }
}

const get = (operation: RestTemplateId, path: string, query: Record<string, string> = {}): { operation: string; method: 'GET'; path: string; query: Record<string, string>; body: null } => ({ operation, method: 'GET', path: `${V4}${path}`, query, body: null });

function deploymentOf(raw: Json, worker: Grant): Deployment | null {
  const id = raw['id'];
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) return null;
  const at = asTime(raw['created_on']);
  const versions = asList(raw['versions'])?.map(asRecord).map((v) => ({ id: v['version_id'], percentage: asNumber(v['percentage']) }));
  if (at === null || !versions?.length || versions.some((v) => typeof v.id !== 'string' || v.percentage === null) || !wholeTraffic(versions.map((v) => v.percentage ?? NaN)) || new Set(versions.map((v) => v.id)).size !== versions.length) return null;
  // A version at 0% serves nobody unless a request names it, so it does not split the traffic.
  return { at: toUtc(at), occurrence: deriveId('dep', refOf(worker), id), versions: versions.filter((v) => v.percentage !== 0).map((v) => ({ ref: versionRef(worker.account, worker.alias, String(v.id)), percentage: v.percentage as number })).sort((a, b) => a.ref.localeCompare(b.ref, 'en')) };
}
function chargeOf(raw: Json, account: Grant, at: ReadContext): Charge | 'foreign' | null {
  if (raw['BillingAccountId'] !== account.tag) return 'foreign';
  const start = asTime(raw['ChargePeriodStart']); const cost = asNumber(raw['BilledCost']); const quantity = asNumber(raw['ConsumedQuantity']);
  const { ServiceName: service, BillingCurrency: currency, ConsumedUnit: unit, ZoneId: zone } = raw;
  if (start === null || cost === null || quantity === null || typeof service !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ()&/+.,_-]{0,79}$/.test(service) || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
  const known = typeof zone === 'string' && zone !== '' ? at.scope.find('zone', account.alias, zone) : null;
  return { day: toUtc(start).slice(0, 10), service, costMicros: Math.round(cost * 1_000_000), currency, zone: known?.alias ?? null, outside: known === null && zone !== undefined && zone !== null && zone !== '', quantity, unit: typeof unit === 'string' && /^[A-Za-z0-9 /()-]{1,40}$/.test(unit) ? unit : 'unknown' };
}
