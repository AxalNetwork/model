/**
 * A deterministic Cloudflare with two accounts. Written from the API contract and not from the
 * registry, so a wrong path or parameter in an operation fails here. Every id and credential is synthetic.
 */
import { createHash } from 'node:crypto';
import { AxalError } from '../contracts.ts';
import type { GraphqlRequest, GraphqlTransport, ProviderResponse, RestRequest, RestTransport, TransportOptions } from '../architecture/types.ts';

type Json = Record<string, unknown>;
const hex = (...parts: string[]): string => createHash('sha256').update(`synthetic:${parts.join(':')}`).digest('hex');
export const id32 = (...parts: string[]): string => hex(...parts).slice(0, 32);
export const uuid = (...parts: string[]): string => hex(...parts).slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const T = '2026-12-01T10:00:00Z';

export type Account = {
  id: string; name: string; zones: Json[]; workers: Json[]; settings: Record<string, Json>; schedules: Record<string, Json[]>; routes: Record<string, Json[]>; domains: Json[]; versions: Record<string, Json[]>; deployments: Record<string, Json[]>;
  builds: Record<string, Json[]>; triggers: Record<string, Json[]>; d1: Json[]; tables: Record<string, Record<string, Json[]>>; r2: Json[]; kv: Json[]; queues: Json[]; consumers: Record<string, Json[]>; durableObjects: Json[]; vectorize: Json[]; gateways: Json[]; workflows: Json[]; containers: Json[]; dns: Record<string, Json[]>;
};

/** Both accounts use the same names. Only the ids, the owner and `marker` tell them apart. */
export function buildAccount(label: string, extra = 0): Account {
  const id = id32(label, 'account');
  const marker = `only-${label}`;
  const names = ['api', 'web', marker, ...Array.from({ length: extra }, (_, i) => `extra-${String(i).padStart(3, '0')}`)];
  const dates = { created_on: T, modified_on: T };
  const zones = ['shared.example', `${label}.example`].map((name) => ({ id: id32(label, 'zone', name), name, status: 'active', type: 'full', paused: false, plan: { id: 'free', name: 'Free Website' }, name_servers: ['a.ns.example', 'b.ns.example'], account: { id, name: `Account ${label}` }, owner: { email: `owner@${label}.example` }, ...dates }));
  const by = <V>(keys: string[], make: (k: string) => V): Record<string, V> => Object.fromEntries(keys.map((k) => [k, make(k)]));
  const workers = names.map((name) => ({ id: name, tag: id32(label, 'worker', name), compatibility_date: '2026-11-01', compatibility_flags: ['nodejs_compat'], handlers: ['fetch'], usage_model: 'standard', logpush: false, last_deployed_from: 'wrangler', etag: hex(label, name), ...dates }));
  const d1 = names.map((name) => ({ uuid: uuid(label, 'd1', name), name, version: 'production', num_tables: 2, file_size: 4096, jurisdiction: null, created_at: T }));
  const kv = names.map((name) => ({ id: id32(label, 'kv', name), title: name, supports_url_encoding: true }));
  const queues = names.map((name) => ({ queue_id: id32(label, 'queue', name), queue_name: name, consumers_total_count: 1, producers_total_count: 1, settings: { delivery_delay: 0, delivery_paused: false, message_retention_period: 345600 }, consumers: [], producers: [], ...dates }));
  const durableObjects = names.map((name) => ({ id: id32(label, 'do', name), name: `${name}_Room`, class: 'Room', script: name, use_sqlite: true }));
  const idOf = (list: Json[], key: string, name: string, out: string): string => String(list.find((x) => x[key] === name)?.[out]);
  return {
    id, name: `Account ${label}`, zones, workers, d1, kv, queues, durableObjects,
    settings: by(names, (name) => ({
      compatibility_date: '2026-11-01', compatibility_flags: ['nodejs_compat'], usage_model: 'standard', logpush: false, limits: { cpu_ms: 50 }, observability: { enabled: true }, tail_consumers: [{ service: marker }],
      bindings: [
        { type: 'd1', name: 'DB', id: idOf(d1, 'name', name, 'uuid'), database_id: idOf(d1, 'name', name, 'uuid') }, { type: 'kv_namespace', name: 'CACHE', namespace_id: idOf(kv, 'title', name, 'id') }, { type: 'r2_bucket', name: 'FILES', bucket_name: name },
        { type: 'queue', name: 'JOBS', queue_name: name }, { type: 'durable_object_namespace', name: 'ROOMS', namespace_id: idOf(durableObjects, 'script', name, 'id'), class_name: 'Room', script_name: name }, { type: 'vectorize', name: 'INDEX', index_name: name },
        { type: 'service', name: 'OTHER', service: marker }, { type: 'workflow', name: 'FLOW', workflow_name: name, class_name: 'Flow', script_name: name },
        { type: 'plain_text', name: 'MODE', text: `plain-value-${label}` }, { type: 'secret_text', name: 'API_KEY' }, { type: 'json', name: 'CONFIG', json: { internal: `json-value-${label}` } }, { type: 'ratelimit', name: 'LIMIT', namespace_id: '1001', simple: { limit: 10, period: 60 } }, { type: 'ai', name: 'AI' },
      ],
    })),
    schedules: by(names, () => [{ cron: '*/5 * * * *', ...dates }]),
    routes: Object.fromEntries(zones.map((z) => [z.id, [{ id: id32(label, 'route', z.name, 'a'), pattern: `${z.name}/api/*`, script: 'api' }, { id: id32(label, 'route', z.name, 'b'), pattern: `${z.name}/hidden/*`, script: marker }, { id: id32(label, 'route', z.name, 'c'), pattern: `${z.name}/off/*` }]])),
    domains: ['api', marker].map((name) => ({ id: id32(label, 'domain', name), hostname: `${name}.${label}.example`, service: name, environment: 'production', enabled: true, previews_enabled: false, cert_id: uuid(label, 'cert', name), zone_id: zones[1]?.id, zone_name: zones[1]?.name })),
    versions: by(names, (name) => Array.from({ length: 23 }, (_, i) => ({ id: uuid(label, 'version', name, String(i)), number: 23 - i, metadata: { author_email: `dev@${label}.example`, author_id: id32(label, 'author'), source: 'wrangler', created_on: T, modified_on: T } }))),
    // The newest comes first, and no two share a time. Otherwise nobody could say which one is live.
    deployments: by(names, (name) => Array.from({ length: 12 }, (_, i) => ({ id: uuid(label, 'deployment', name, String(i)), source: 'wrangler', strategy: 'percentage', author_email: `dev@${label}.example`, annotations: { 'workers/message': 'release' }, versions: [{ version_id: uuid(label, 'version', name, String(i)), percentage: 100 }], created_on: new Date(Date.parse(T) - i * 3_600_000).toISOString() }))),
    builds: Object.fromEntries(workers.map((w) => [w.tag, Array.from({ length: 3 }, (_, i) => ({ build_uuid: uuid(label, 'build', w.id, String(i)), status: 'stopped', build_outcome: 'success', created_on: T, stopped_on: T, build_trigger_metadata: { branch: 'main', commit_hash: hex(label, w.id).slice(0, 40), commit_message: 'change', build_trigger_source: 'push', author: 'dev', build_command: 'npm run build', environment_variables: { TOKEN: { value: 'x', is_secret: true } } } }))])),
    triggers: Object.fromEntries(workers.map((w) => [w.tag, [{ trigger_uuid: uuid(label, 'trigger', w.id), trigger_name: 'Deploy', branch_includes: ['main'], branch_excludes: [], path_includes: ['*'], path_excludes: [], root_directory: '/', build_command: 'npm run build', build_token_uuid: uuid(label, 'token'), external_script_id: w.tag, repo_connection: { repo_name: 'app' }, created_on: T }]])),
    tables: Object.fromEntries(d1.map((d) => [d.uuid, { users: [{ cid: 0, name: 'id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 1 }, { cid: 1, name: 'email', type: 'TEXT', notnull: 1, dflt_value: "'nobody@example'", pk: 0 }], orders: [{ cid: 0, name: 'id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 1 }] }])),
    // `api` exists in two jurisdictions: two buckets with one name.
    r2: [...names.map((name) => ({ name, creation_date: T, location: 'weur', storage_class: 'Standard', jurisdiction: 'default' })), ...['api', `eu-${label}`].map((name) => ({ name, creation_date: T, location: 'eeur', storage_class: 'InfrequentAccess', jurisdiction: 'eu' }))],
    consumers: Object.fromEntries(queues.map((q) => [q.queue_id, [{ consumer_id: id32(label, 'consumer', q.queue_name), type: 'worker', script_name: q.queue_name, queue_name: q.queue_name, dead_letter_queue: marker, settings: { batch_size: 10, max_retries: 3, retry_delay: 0, max_wait_time_ms: 5000 }, created_on: T }]])),
    vectorize: names.map((name) => ({ name, description: '', config: { dimensions: 768, metric: 'cosine' }, ...dates })),
    gateways: names.map((name) => ({ id: name, internal_id: uuid(label, 'gateway', name), authentication: true, cache_invalidate_on_update: false, cache_ttl: 0, collect_logs: true, logpush: false, rate_limiting_interval: 60, rate_limiting_limit: 100, rate_limiting_technique: 'fixed', otel: [{ authorization: 'otel-value', url: 'https://otel.example' }], created_at: T, modified_at: T })),
    workflows: names.map((name) => ({ id: uuid(label, 'workflow', name), name, class_name: 'Flow', script_name: name, instances: {}, triggered_on: null, ...dates })),
    containers: names.map((name) => ({ id: uuid(label, 'container', name), name, account_id: id, scheduling_policy: 'default', instances: 1, max_instances: 3, version: 1, configuration: { image: 'registry.example/app:1', environment_variables: [{ name: 'MODE', value: `env-value-${label}` }], command: ['run'] }, durable_objects: { namespace_id: idOf(durableObjects, 'script', name, 'id') }, health: { summary: 'healthy', instances: {} }, created_at: T, updated_at: T })),
    dns: Object.fromEntries(zones.map((z) => [z.id, [
      { id: id32(label, 'dns', z.name, '1'), name: z.name, type: 'A', content: label === 'alpha' ? '192.0.2.1' : '198.51.100.1', ttl: 1, proxied: true, proxiable: true, comment: `comment-${label}`, meta: {}, ...dates },
      { id: id32(label, 'dns', z.name, '2'), name: `www.${z.name}`, type: 'CNAME', content: z.name, ttl: 300, proxied: false, proxiable: true, meta: {}, ...dates },
      { id: id32(label, 'dns', z.name, '3'), name: z.name, type: 'TXT', content: 'v=spf1 -all', ttl: 300, proxied: false, proxiable: false, meta: {}, ...dates },
    ]])),
  };
}

/** Replaces the answer to one request, or returns undefined to leave it alone. */
export type Fault = (request: RestRequest | GraphqlRequest, options: TransportOptions, answer: () => ProviderResponse) => Promise<ProviderResponse> | ProviderResponse | undefined;
export type Sent = { method: string; path: string; query: Record<string, string>; accounts: string[]; jurisdiction?: string; body?: Record<string, unknown> };
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): ProviderResponse => ({ status, headers, body: Buffer.from(JSON.stringify(body)) });
const failure = (status: number, code: number, message: string): ProviderResponse => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);

export class MockCloudflare implements RestTransport, GraphqlTransport {
  readonly accounts: Account[];
  /** Which accounts each credential can read. A real token can cover several, so the connector must not rely on it. */
  readonly #credentials: Map<string, Set<string>>;
  readonly sent: Sent[] = [];
  /** Requests that would have changed something. Must stay empty. */
  readonly writes: string[] = [];
  fault: Fault | null = null;
  /** What the verification says about a token, by credential. */
  readonly tokens = new Map<string, Json>();
  constructor(accounts: Account[], credentials: Record<string, readonly string[]>) { this.accounts = accounts; this.#credentials = new Map(Object.entries(credentials).map(([c, ids]) => [c, new Set(ids)])); }

  async send(r: RestRequest, o: TransportOptions): Promise<ProviderResponse> {
    this.sent.push({ method: r.method, path: r.path, query: r.query, accounts: [...(this.#credentials.get(o.credential) ?? [])], ...(r.headers ? { jurisdiction: r.headers['cf-r2-jurisdiction'] } : {}), ...(r.body ? { body: r.body } : {}) });
    return this.#answer(r, o, () => this.#rest(r, o.credential));
  }
  async query(r: GraphqlRequest, o: TransportOptions): Promise<ProviderResponse> {
    this.sent.push({ method: 'POST', path: '/graphql', query: r.variables, accounts: [...(this.#credentials.get(o.credential) ?? [])] });
    return this.#answer(r, o, () => {
      const zone = this.#zone(String(r.variables['zoneTag'] ?? r.variables['scope']), o.credential);
      if (!zone) return json({ data: null, errors: [{ message: 'zone does not have access to the path', path: ['viewer', 'zones'] }] });
      if (r.variables['scope'] !== undefined) return json({ data: { viewer: { zones: [{ rows: [{ count: 40, avg: { sampleInterval: 1 }, dimensions: { action: 'block', source: 'firewallCustom' } }, { count: 2, avg: { sampleInterval: 10 }, dimensions: { action: 'log', source: 'ratelimit' } }] }] } }, errors: null });
      const set = { enabled: true, maxDuration: 86400, maxPageSize: 10000, notOlderThan: 691200 };
      return json({ data: { viewer: { zones: [{ settings: { httpRequestsAdaptive: set, firewallEventsAdaptive: { ...set, enabled: false } } }] } }, errors: null });
    });
  }
  async #answer(r: RestRequest | GraphqlRequest, o: TransportOptions, make: () => ProviderResponse): Promise<ProviderResponse> {
    const response = (await this.fault?.(r, o, make)) ?? make();
    if (response.body.byteLength > o.maxBytes) throw new AxalError('RESPONSE_TOO_LARGE', 'too large');
    return response;
  }
  #zone(id: string, credential: string): { zone: Json; account: Account } | null {
    for (const account of this.accounts) for (const zone of account.zones) if (zone['id'] === id && this.#credentials.get(credential)?.has(account.id)) return { zone, account };
    return null;
  }

  #rest(r: RestRequest, credential: string): ProviderResponse {
    const allowed = this.#credentials.get(credential);
    if (!allowed) return failure(401, 1000, 'Invalid API Token');
    const parts = r.path.split('/').slice(1).map(decodeURIComponent);
    if (r.method !== 'GET' && !(parts[2] === 'd1' && parts[5] === 'query') && !(parts.slice(2).join('/') === 'workers/observability/telemetry/query' && r.body?.['dry'] === true)) { this.writes.push(r.path); return failure(405, 10405, 'Method not allowed'); }
    const one = (v: unknown): ProviderResponse => (v === undefined ? failure(404, 7003, 'Could not find the resource') : json({ success: true, errors: [], messages: [], result: v }));
    const page = (all: Json[] | undefined, wrap: (items: Json[]) => unknown = (x) => x, info = true, size = 20): ProviderResponse => {
      if (!all) return one(undefined);
      const n = Number(r.query['page'] ?? 1), per = Number(r.query['per_page'] ?? size);
      const items = all.slice((n - 1) * per, n * per);
      return json({ success: true, errors: [], messages: [], result: wrap(items), ...(info ? { result_info: { page: n, per_page: per, count: items.length, total_count: all.length, total_pages: Math.ceil(all.length / per) } } : {}) });
    };
    const cursor = (all: Json[], from: string, to: string, wrap: (items: Json[]) => unknown = (x) => x): ProviderResponse => {
      const start = r.query[from] === undefined ? 0 : Number(Buffer.from(String(r.query[from]), 'base64').toString()), per = Number(r.query['per_page'] ?? 20);
      const next = start + per < all.length ? { [to]: Buffer.from(String(start + per)).toString('base64') } : {};
      return json({ success: true, errors: [], messages: [], result: wrap(all.slice(start, start + per)), result_info: { per_page: per, total_count: all.length, ...next } });
    };
    const find = (all: Json[], key: string, value: string | undefined): Json | undefined => all.find((x) => x[key] === value);

    if (r.path === '/user/tokens/verify') return this.tokens.has(credential) ? one(this.tokens.get(credential)) : failure(401, 1000, 'Invalid API Token');
    if (parts[0] === 'zones') {
      if (parts.length === 1) return page(this.accounts.filter((a) => allowed.has(a.id) && (r.query['account.id'] === undefined || r.query['account.id'] === a.id)).flatMap((a) => a.zones));
      const found = this.#zone(String(parts[1]), credential);
      if (!found) return failure(403, 9109, 'Unauthorized to access requested resource');
      const rest = parts.slice(2).join('/');
      if (rest === '') return one(found.zone);
      if (rest === 'workers/routes') return one(found.account.routes[String(parts[1])]);
      if (rest === 'dns_records') return page((found.account.dns[String(parts[1])] ?? []).filter((d) => r.query['type'] === undefined || d['type'] === r.query['type']), undefined, true, 100);
      const posture = this.#zonePosture(rest, String(found.zone['name']));
      if (Array.isArray(posture)) return page(posture);
      return posture === null ? failure(404, 7000, 'No route for that URI') : one(posture);
    }
    const a = this.accounts.find((x) => x.id === parts[1]);
    if (parts[0] !== 'accounts' || !a || !allowed.has(a.id)) return failure(403, 10000, 'Authentication error');
    const own = parts.slice(2);
    const place = r.headers?.['cf-r2-jurisdiction'] ?? 'default';
    const routes: Record<string, (x: string, y: string) => ProviderResponse> = {
      '': () => one({ id: a.id, name: a.name, type: 'standard', created_on: T, settings: { abuse_contact_email: 'abuse@example' } }),
      'workers/scripts': () => one(a.workers),
      'workers/scripts/:/settings': (x) => one(a.settings[x]),
      'workers/scripts/:/schedules': (x) => one(a.schedules[x] && { schedules: a.schedules[x] }),
      'workers/scripts/:/subdomain': (x) => one(a.settings[x] && { enabled: false, previews_enabled: true }),
      'workers/scripts/:/versions': (x) => page(a.versions[x], (items) => ({ items }), false, 10),
      'workers/scripts/:/versions/:': (x, y) => { const v = find(a.versions[x] ?? [], 'id', y); return one(v && { ...v, resources: { bindings: a.settings[x]?.['bindings'], script: { etag: 'e', handlers: ['fetch'] }, script_runtime: { compatibility_date: '2026-11-01', compatibility_flags: [], usage_model: 'standard' } } }); },
      'workers/scripts/:/deployments': (x) => page(a.deployments[x], (deployments) => ({ deployments }), true, 10),
      'workers/domains': () => one(a.domains),
      'workers/durable_objects/namespaces': () => page(a.durableObjects),
      'builds/workers/:/builds': (x) => page(a.builds[x], undefined, true, 50),
      'builds/workers/:/triggers': (x) => one(a.triggers[x]),
      'd1/database': () => page(a.d1, undefined, true, 1000),
      'd1/database/:': (x) => { const d = find(a.d1, 'uuid', x); return one(d && { ...d, read_replication: { mode: 'disabled' } }); },
      'd1/database/:/query': (x) => this.#sql(a.tables[x], String(r.body?.['sql'])),
      'r2/buckets': () => cursor(a.r2.filter((b) => b['jurisdiction'] === place), 'cursor', 'cursor', (buckets) => ({ buckets })),
      'r2/buckets/:': (x) => one(a.r2.find((b) => b['name'] === x && b['jurisdiction'] === place)),
      'workers/observability/telemetry/query': () => this.#telemetry(a, r.body ?? {}),
      'tokens/verify': () => (this.tokens.has(credential) ? one(this.tokens.get(credential)) : failure(401, 1000, 'Invalid API Token')),
      tokens: () => page([{ id: id32(a.id, 'token'), name: 'deploy', status: 'active', issued_on: T, last_used_on: T, policies: [{ effect: 'allow', permission_groups: [{ id: id32('group'), name: 'Workers Scripts Write' }], resources: { [`com.cloudflare.api.account.${a.id}`]: '*' } }], condition: {} }]),
      dns_settings: () => one({ enforce_dns_only: false, zone_defaults: {} }),
      'access/apps': () => page([{ id: uuid(a.id, 'app'), domain: `admin.${String(a.zones[0]?.['name'])}`, session_duration: '24h', policies: [{ decision: 'allow', include: [{ email: { email: 'person@example' } }] }] }]),
      'rulesets/phases/:/entrypoint': (x) => (x === 'http_request_firewall_managed' ? one({ id: id32('ruleset'), phase: x, rules: [] }) : failure(404, 10003, 'could not find entrypoint ruleset')),
      'storage/kv/namespaces': () => page(a.kv),
      'storage/kv/namespaces/:': (x) => one(find(a.kv, 'id', x)),
      queues: () => page(a.queues, undefined, true, 100),
      'queues/:/consumers': (x) => one(a.consumers[x]),
      'vectorize/v2/indexes': () => one(a.vectorize),
      'vectorize/v2/indexes/:/info': (x) => one(find(a.vectorize, 'name', x) && { dimensions: 768, vectorCount: 42, processedUpToDatetime: T, processedUpToMutation: uuid('mutation') }),
      'ai/models/search': () => page(['@cf/meta/model-a', '@cf/meta/model-b'].map((name) => ({ id: uuid('model', name), name, description: 'A model.', task: { id: uuid('task'), name: 'Text Generation' } })), undefined, false, 100),
      'ai-gateway/gateways': () => page(a.gateways, undefined, false),
      'ai-gateway/gateways/:': (x) => one(find(a.gateways, 'id', x)),
      workflows: () => page(a.workflows, undefined, true, 10),
      'workflows/:': (x) => one(find(a.workflows, 'name', x)),
      'workflows/:/versions': (x) => page(find(a.workflows, 'name', x) && [{ id: uuid(a.id, 'flow-version', x), class_name: 'Flow', workflow_id: uuid('w'), has_dag: false, language: 'javascript', limits: { steps: 1024 }, concurrency: { limit: 100 }, created_on: T, modified_on: T }], undefined, true, 50),
      'containers/applications': () => cursor(a.containers, 'page_token', 'next_page_token'),
      'containers/applications/:': (x) => one(find(a.containers, 'id', x)),
    };
    for (const [route, handle] of Object.entries(routes)) {
      const want = route === '' ? [] : route.split('/');
      if (want.length !== own.length || !want.every((w, i) => w === ':' || w === own[i])) continue;
      const [x = '', y = ''] = own.filter((_, i) => want[i] === ':');
      return handle(x, y);
    }
    return failure(404, 7000, 'No route for that URI');
  }
  /** Records that show how a zone is protected. Null means that there is no such route. */
  #zonePosture(rest: string, name: string): Json | Json[] | null {
    const setting = /^settings\/([a-z_]+)$/.exec(rest)?.[1];
    if (setting) return { id: setting, value: setting === 'security_header' ? { strict_transport_security: { enabled: true, max_age: 31536000, include_subdomains: true } } : setting === 'ssl' ? 'full' : setting === 'min_tls_version' ? '1.0' : 'on', editable: true };
    const routes: Record<string, Json | Json[]> = {
      dnssec: { status: 'disabled', ds: 'internal' },
      'rulesets/phases/http_request_firewall_custom/entrypoint': { id: id32('ruleset'), phase: 'http_request_firewall_custom', rules: [{ id: id32('rule'), ref: 'office', action: 'skip', expression: 'ip.src eq 192.0.2.77', enabled: true, action_parameters: { ruleset: 'current' } }] },
      'api_gateway/operations': [{ operation_id: uuid('operation'), method: 'GET', host: name, endpoint: '/api/items/{var1}', last_updated: T }],
      'schema_validation/schemas': [{ schema_id: uuid('schema'), name: 'api', kind: 'openapi_v3', validation_enabled: true, created_at: T }],
      'schema_validation/settings': { validation_default_mitigation_action: 'log', validation_override_mitigation_action: null },
    };
    return routes[rest] ?? null;
  }
  /** Counts for one Worker. Like the provider, it answers with much more than was asked for. */
  #telemetry(a: Account, body: Json): ProviderResponse {
    const filters = ((body['parameters'] as { filters?: { key: string; value?: string }[] } | undefined)?.filters ?? []);
    const script = filters.find((f) => f.key === '$metadata.service')?.value;
    const value = script === undefined || !a.settings[script] ? 0 : filters.some((f) => f.key === '$metadata.error') ? 3 : filters.some((f) => f.key === '$metadata.traceId') ? 7 : 120;
    return json({ success: true, errors: [], messages: [], result: { run: { id: 'run', accountId: a.id, dry: true, status: 'COMPLETED', userId: 'person', query: body }, calculations: [{ alias: 'events', calculation: 'count', aggregates: value ? [{ value, count: value, interval: 0, sampleInterval: 1, groups: [] }] : [], series: [] }], statistics: { elapsed: 0.1, rows_read: 10, bytes_read: 100, abr_level: 1 }, events: { events: [{ $metadata: { message: 'raw-event-text' } }] } } });
  }
  /** Answers three fixed statements. Any other SQL counts as a write. */
  #sql(tables: Record<string, Json[]> | undefined, sql: string): ProviderResponse {
    const rows = (results: Json[]): ProviderResponse => json({ success: true, errors: [], messages: [], result: [{ success: true, meta: { changed_db: false, rows_written: 0 }, results }] });
    if (!tables) return failure(404, 7404, 'The database could not be found');
    if (/^SELECT name, type FROM sqlite_schema WHERE [^;]+$/.test(sql)) return rows(Object.keys(tables).sort().map((name) => ({ name, type: 'table' })));
    const pragma = /^PRAGMA (table_info|index_list)\("([A-Za-z0-9_]+)"\)$/.exec(sql);
    if (!pragma) { this.writes.push(sql); return failure(400, 7500, 'not allowed'); }
    return rows(pragma[1] === 'table_info' ? tables[String(pragma[2])] ?? [] : tables[String(pragma[2])] ? [{ seq: 0, name: `idx_${pragma[2]}`, unique: 1, origin: 'c', partial: 0 }] : []);
  }
}
