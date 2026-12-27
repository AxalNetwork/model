/**
 * A synthetic Cloudflare for tests. It knows nothing about the templates: it reads the account, the
 * resource, the time range and the limit from the request, as the service would. No network.
 */
import { createHash } from 'node:crypto';
import { asRecord, type Grant, type HostSession, type Json, type ReadPort, type WireRequest, type WireResponse } from '../observations/index.ts';

const hex = (seed: string, length = 32): string => createHash('sha256').update(`synthetic:${seed}`).digest('hex').slice(0, length);
const uuid = (seed: string): string => hex(seed).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
export const HOUR = 3_600_000;

export const session = (grants: Grant[], project = 'studioos-engineering'): HostSession & { live: boolean } => ({ project, live: true, grants: () => grants, isCurrent() { return this.live; } });

/** Two accounts with overlapping names: both have a Worker `api` and a zone for the same kind of host. */
export function grantsOf(owner: 'alpha' | 'beta', environment: 'production' | 'development' = 'development'): Grant[] {
  const account = `${owner}-account`; const zone = `${owner}-zone`;
  return [
    { alias: account, kind: 'account', environment: 'shared', account, tag: hex(account) },
    { alias: zone, kind: 'zone', environment, account, tag: hex(zone) },
    { alias: `${owner}-site`, kind: 'hostname', environment, account, zone, tag: 'app.overlap.example' },
    { alias: `${owner}-api`, kind: 'worker', environment, account, tag: 'api', buildTag: hex(`${owner}-api-build`) },
    { alias: `${owner}-jobs`, kind: 'queue', environment, account, tag: hex(`${owner}-jobs`) },
    { alias: `${owner}-db`, kind: 'd1', environment, account, tag: uuid(`${owner}-db`) },
    { alias: `${owner}-cache`, kind: 'kv', environment, account, tag: hex(`${owner}-cache`) },
    { alias: `${owner}-models`, kind: 'ai_gateway', environment, account, tag: 'agents' },
    { alias: `${owner}-files`, kind: 'r2', environment, account, tag: 'files' },
    { alias: `${owner}-orders`, kind: 'workflow', environment, account, tag: 'orders' },
  ];
}
export const tagOf = (grants: readonly Grant[], alias: string): string => { const g = grants.find((x) => x.alias === alias); if (!g) throw new Error(`no grant ${alias}`); return g.tag; };

export type StoredRow = { dataset: string; scope: string; at: number; dimensions: Json; values: Json };
export type DatasetSettings = { enabled: boolean; availableFields: string[] | null; maxDuration: number; maxPageSize: number; notOlderThan: number };
export type Fault = (request: WireRequest) => WireResponse | 'drop' | null;
const DAY_S = 86_400;

export class MockCloudflare implements ReadPort {
  readonly requests: WireRequest[] = [];
  readonly rows: StoredRow[] = [];
  readonly rest = new Map<string, (request: WireRequest) => unknown>();
  readonly settings = new Map<string, Partial<DatasetSettings>>();
  /** Answers a request before the service does. Return null to let it through. */
  fault: Fault = () => null;

  async exchange(request: WireRequest): Promise<WireResponse> {
    this.requests.push(structuredClone(request));
    const fault = this.fault(request);
    if (fault === 'drop') throw new Error('the connection was lost');
    if (fault) return fault;
    if (request.path === '/client/v4/graphql') return this.#graphql(asRecord(request.body));
    const handler = this.rest.get(`${request.method} ${request.path}`);
    return handler ? ok({ success: true, errors: [], messages: [], result: handler(request) }) : { status: 404, retryAfterMs: null, body: { success: false, errors: [{ code: 7003, message: 'not found' }], result: null } };
  }
  add(dataset: string, scope: string, at: number, dimensions: Json, values: Json): void { this.rows.push({ dataset, scope, at, dimensions, values }); }

  #graphql(body: Json): WireResponse {
    const query = String(body['query']); const v = asRecord(body['variables']);
    if (!query.startsWith('query ')) return ok({ data: null, errors: [{ message: 'only queries' }] });
    const parent = /viewer \{ (accounts|zones)\(filter: \{ (?:accountTag|zoneTag): \$scope \}\)/.exec(query)?.[1];
    if (!parent) return ok({ data: null, errors: [{ message: 'no scope filter' }] });
    const wants = /settings \{ (\w+)/.exec(query)?.[1];
    if (wants) return ok({ data: { viewer: { [parent]: [{ settings: { [wants]: { enabled: true, availableFields: null, maxDuration: 30 * DAY_S, maxPageSize: 10_000, notOlderThan: 31 * DAY_S, ...this.settings.get(wants) } } }] } }, errors: null });
    const [, dataset = '', field = '', rest = ''] = /rows: (\w+)\(limit: (?:\$limit|1000), filter: \{ (\w+): \$resource, datetime_geq: \$from, datetime_lt: \$to([^}]*) \}/.exec(query) ?? [];
    const where = [...rest.matchAll(/, (\w+): ("[^"]*"|\d+)/g)].map(([, name = '', value = '']) => [name, JSON.parse(value) as unknown] as const);
    const [from, to] = [Date.parse(String(v['from'])), Date.parse(String(v['to']))];
    const found = this.rows
      .filter((r) => r.dataset === dataset && r.scope === v['scope'] && r.dimensions[field] === v['resource'] && r.at >= from && r.at < to && where.every(([name, value]) => r.dimensions[name] === value))
      .sort((a, b) => a.at - b.at || (JSON.stringify(a.dimensions) < JSON.stringify(b.dimensions) ? -1 : 1))
      .slice(0, Number(v["limit"] ?? 1000));
    return ok({ data: { viewer: { [parent]: [{ rows: found.map((r) => ({ dimensions: { ...r.dimensions, datetimeHour: new Date(r.at).toISOString().replace('.000Z', 'Z') }, ...r.values })) }] } }, errors: null });
  }
}
export const ok = (body: unknown): WireResponse => ({ status: 200, retryAfterMs: null, body });
export const limited = (retryAfterMs: number | null = null): WireResponse => ({ status: 429, retryAfterMs, body: { success: false, errors: [{ code: 971 }] } });

/** One hour of a busy Worker. */
export const invocation = (requests: number, errors = 0, cpuP99 = 9_000): Json => ({ sum: { requests, errors, subrequests: requests * 2 }, quantiles: { cpuTimeP50: 1_500, cpuTimeP99: cpuP99, memoryUsageBytesP99: 40_000_000 } });
export const build = (n: number, at: number, outcome: string | null, sha = 'a'.repeat(40)): Json => ({ build_uuid: uuid(`build-${n}`), status: outcome === null ? 'running' : 'stopped', build_outcome: outcome, created_on: new Date(at).toISOString(), running_on: new Date(at + 5_000).toISOString(), stopped_on: outcome === null ? null : new Date(at + 65_000).toISOString(), build_trigger_metadata: { branch: 'main', commit_hash: sha, commit_message: 'private text', author: 'someone@example.invalid' } });
export const deployment = (n: number, at: number, versions: [string, number][]): Json => ({ id: uuid(`deployment-${n}`), created_on: new Date(at).toISOString(), source: 'api', strategy: 'percentage', author_email: 'someone@example.invalid', versions: versions.map(([name, percentage]) => ({ version_id: uuid(`version-${name}`), percentage })) });
export const charge = (account: string, day: string, service: string, usd: number, zone: string | null = null): Json => ({ BillingAccountId: account, BillingAccountName: 'private name', BillingCurrency: 'USD', ChargePeriodStart: `${day}T00:00:00Z`, ChargePeriodEnd: `${day}T23:59:59Z`, ServiceName: service, BilledCost: usd, ContractedCost: usd, ConsumedQuantity: 10, ConsumedUnit: 'Requests', ZoneId: zone });
