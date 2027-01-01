import { digestOf, nowUtc, toUtc } from '../contracts.ts';
import { asList, asNumber, asRecord, asTime, Call, type Json, type ReadContext, type UnknownReason } from '../observations/index.ts';
import type { AccessApp, AccessPolicy, Capture, DnsRecord, EventCount, Rule, Ruleset, Section, Selector, TokenInfo, WorkerBinding, WorkerConfig } from './contract.ts';

const V4 = '/client/v4';
/** API Shield lists and account tokens allow no more than 50 for each page. */
const PAGE = '50';
const PHASES = ['http_request_firewall_managed', 'http_ratelimit', 'http_request_firewall_custom', 'http_config_settings'] as const;
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const texts = (v: unknown): string[] => (asList(v) ?? []).filter((x): x is string => typeof x === 'string');
const date = (v: unknown): string | null => { const ms = asTime(v); return ms === null ? null : toUtc(ms); };
type Failed = Extract<Section<never>, { state: 'unknown' }>;
const failed = (reason: UnknownReason): Failed => ({ state: 'unknown', reason: reason === 'permission_denied' ? 'permission_denied' : reason === 'rate_limited' || reason === 'budget_exhausted' ? 'rate_limited' : reason === 'not_eligible' ? 'not_on_plan' : 'malformed' });
const MALFORMED = failed('malformed');

/**
 * Reads one zone and its Workers. Every request is a GET, except the event count, which is a query.
 * Names, authors, comments, titles and descriptions are not copied out of the answers.
 */
export async function collect(at: ReadContext, target: { zone: string; workers: readonly string[] }): Promise<Capture> {
  const zone = at.scope.resolve(target.zone, 'zone');
  const account = at.scope.account(zone);
  const names = target.workers.map((alias) => at.scope.resolve(alias, 'worker')).filter((w) => w.account === zone.account);
  const zonePath = `${V4}/zones/${zone.tag}`; const accountPath = `${V4}/accounts/${account.tag}`;
  const one = async (path: string, call = new Call(at)): Promise<{ ok: true; result: unknown; info: Json } | { ok: false; reason: UnknownReason }> => {
    const answer = await call.send('rest', { operation: 'cf.posture', method: 'GET', path, query: {}, body: null });
    return answer.ok ? { ok: true, result: answer.body['result'], info: asRecord(answer.body['result_info']) } : answer;
  };
  /** All pages, or as many as could be read with `complete` false. A page that fails first is a failed section. */
  const pages = async (path: string): Promise<{ state: 'read'; complete: boolean; items: Json[] } | Failed> => {
    const call = new Call(at); const items: Json[] = []; const known = new Set<string>();
    for (let page = 1; ; page += 1) {
      const answer = await call.send('rest', { operation: 'cf.posture', method: 'GET', path, query: { page: String(page), per_page: PAGE }, body: null });
      if (!answer.ok) return items.length ? { state: 'read', complete: false, items } : failed(answer.reason);
      const list = asList(answer.body['result']);
      if (!list) return MALFORMED;
      const fresh = list.map(asRecord).filter((x) => { const key = JSON.stringify(x); return !known.has(key) && known.add(key); });
      items.push(...fresh);
      const total = asNumber(asRecord(answer.body['result_info'])['total_count']);
      // The service may give smaller pages than were asked for. So the end is the total, or a page with nothing new.
      if (fresh.length === 0 || items.length >= (total ?? Infinity)) return { state: 'read', complete: total === null || items.length >= total, items };
    }
  };
  const map = <T>(p: Awaited<ReturnType<typeof pages>>, parse: (item: Json) => T | null): Section<T[]> => {
    if (p.state === 'unknown') return p;
    const all = p.items.map(parse);
    return all.includes(null) ? MALFORMED : { state: 'read', complete: p.complete, value: all as T[] };
  };

  const info = await one(zonePath);
  const plan = info.ok ? text(asRecord(asRecord(info.result)['plan'])['legacy_id']) : '';
  const name = info.ok ? text(asRecord(info.result)['name']) : '';

  const dns = async (): Promise<Capture['dns']> => {
    const records = map<DnsRecord>(await pages(`${zonePath}/dns_records`), (r) => (typeof r['type'] === 'string' && typeof r['name'] === 'string' && typeof r['proxied'] === 'boolean' ? { id: text(r['id']), type: r['type'], name: r['name'], content: text(r['content']), proxied: r['proxied'] } : null));
    const sec = await one(`${zonePath}/dnssec`); const account_ = await one(`${accountPath}/dns_settings`);
    if (records.state === 'unknown') return records;
    if (!sec.ok) return failed(sec.reason);
    if (!account_.ok) return failed(account_.reason);
    const status = asRecord(sec.result)['status'];
    return { ...records, value: { records: records.value, dnssec: status === 'active' ? 'active' : typeof status === 'string' && status.startsWith('pending') ? 'pending' : 'disabled', enforceDnsOnly: asRecord(account_.result)['enforce_dns_only'] === true } };
  };
  const settings = async (): Promise<Capture['settings']> => {
    const values: Record<string, unknown> = {};
    for (const id of ['ssl', 'min_tls_version', 'always_use_https', 'security_header']) { const r = await one(`${zonePath}/settings/${id}`); if (!r.ok) return failed(r.reason); values[id] = asRecord(r.result)['value']; }
    const hsts = asRecord(asRecord(values['security_header'])['strict_transport_security']);
    return { state: 'read', complete: true, value: { ssl: text(values['ssl']), min_tls_version: text(values['min_tls_version']), always_use_https: values['always_use_https'] === 'on' ? 'on' : 'off', hsts: { enabled: hsts['enabled'] === true, max_age: asNumber(hsts['max_age']) ?? 0, include_subdomains: hsts['include_subdomains'] === true } } };
  };
  const rulesets = async (): Promise<Capture['rulesets']> => {
    const value: Ruleset[] = []; let complete = true;
    for (const [kind, path] of [['root', accountPath], ['zone', zonePath]] as const) for (const phase of PHASES) {
      const r = await one(`${path}/rulesets/phases/${phase}/entrypoint`);
      if (!r.ok) { if (r.reason === 'not_eligible') continue; return failed(r.reason); } // 404: this phase has no rules
      const rules = asList(asRecord(r.result)['rules'])?.map((x) => ruleOf(asRecord(x))) ?? [];
      if (rules.includes(null)) return MALFORMED;
      // Rules inside a custom ruleset are not read, so what is absent here can still exist there.
      if (phase !== 'http_request_firewall_managed' && rules.some((x) => x?.action === 'execute' && x.enabled)) complete = false;
      value.push({ kind, phase, rules: rules as Rule[] });
    }
    return { state: 'read', complete, value };
  };
  const apiShield = async (): Promise<Capture['apiShield']> => {
    const operations = map(await pages(`${zonePath}/api_gateway/operations`), (o) => ({ method: text(o['method']), host: text(o['host']), endpoint: text(o['endpoint']) }));
    const schemas = map(await pages(`${zonePath}/schema_validation/schemas`), (s) => ({ id: text(s['schema_id']), validation_enabled: s['validation_enabled'] === true }));
    const action = await one(`${zonePath}/schema_validation/settings`);
    if (operations.state === 'unknown') return operations;
    if (schemas.state === 'unknown') return schemas;
    if (!action.ok) return failed(action.reason);
    const said = asRecord(action.result)['validation_default_mitigation_action'];
    return { state: 'read', complete: operations.complete && schemas.complete, value: { operations: operations.value, schemas: schemas.value, defaultAction: said === 'block' || said === 'log' ? said : 'none' } };
  };
  const workers = async (): Promise<Capture['workers']> => {
    const value: WorkerConfig[] = [];
    for (const worker of names) {
      const s = await one(`${accountPath}/workers/scripts/${worker.tag}/settings`); const d = await one(`${accountPath}/workers/scripts/${worker.tag}/subdomain`);
      if (!s.ok) return failed(s.reason); if (!d.ok) return failed(d.reason);
      const bindings = asList(asRecord(s.result)['bindings'])?.map((b) => bindingOf(asRecord(b)));
      if (!bindings || bindings.includes(null)) return MALFORMED;
      const o = asRecord(asRecord(s.result)['observability']);
      value.push({ script: worker.tag, workers_dev: asRecord(d.result)['enabled'] === true, preview_urls: asRecord(d.result)['previews_enabled'] === true, observability: o['enabled'] === true || asRecord(o['logs'])['enabled'] === true, bindings: bindings as WorkerBinding[] });
    }
    return { state: 'read', complete: names.length > 0, value };
  };
  const events = async (): Promise<Capture['events']> => {
    const to = Math.floor(at.clock.nowMs() / 3_600_000) * 3_600_000;
    const query = 'query posture_events($scope: string!, $from: Time!, $to: Time!) { viewer { zones(filter: { zoneTag: $scope }) { rows: firewallEventsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $from, datetime_lt: $to }, orderBy: [count_DESC]) { count avg { sampleInterval } dimensions { action source } } } } }';
    const answer = await new Call(at).send('graphql', { operation: 'cf.posture.events', method: 'POST', path: `${V4}/graphql`, query: {}, body: { query, variables: { scope: zone.tag, from: toUtc(to - 86_400_000), to: toUtc(to) } } });
    if (!answer.ok) return failed(answer.reason);
    const zones = asList(asRecord(asRecord(answer.body['data'])['viewer'])['zones']);
    const rows = zones?.length === 1 ? asList(asRecord(zones[0])['rows'])?.map(asRecord) : undefined;
    const parsed = rows?.map((r): EventCount | null => { const count = asNumber(r['count']); const interval = asNumber(asRecord(r['avg'])['sampleInterval']); const d = asRecord(r['dimensions']); return count === null || interval === null ? null : { action: text(d['action']), source: text(d['source']), count, sampleInterval: interval }; });
    if (!parsed || parsed.includes(null)) return MALFORMED;
    // No events at all can also mean that the dataset is not collected.
    return parsed.length === 0 ? { state: 'unknown', reason: 'not_collected' } : { state: 'read', complete: parsed.length < 1_000, value: parsed as EventCount[] };
  };
  const known = ['free', 'pro', 'business', 'enterprise'] as const;
  const planValue = known.find((p) => p === plan);
  return {
    readAt: nowUtc(at.clock), zone: name, scope: digestOf({ project: at.scope.project, account: account.tag, zone: zone.tag, environment: zone.environment }),
    plan: planValue ? { state: 'read', complete: true, value: planValue } : info.ok ? MALFORMED : failed(info.reason),
    dns: await dns(), settings: await settings(), rulesets: await rulesets(),
    access: map<AccessApp>(await pages(`${accountPath}/access/apps`), appOf),
    apiShield: await apiShield(), workers: await workers(),
    // Tokens that belong to a person are not in this list. Only that person can read them.
    tokens: map<TokenInfo>(await pages(`${accountPath}/tokens`), tokenOf),
    events: await events(),
  };
}

function ruleOf(r: Json): Rule | null {
  if (typeof r['action'] !== 'string' || typeof r['expression'] !== 'string') return null;
  const p = asRecord(r['action_parameters']); const o = p['overrides'] === undefined ? null : asRecord(p['overrides']);
  return {
    id: text(r['id']), ref: text(r['ref']) || text(r['id']), action: r['action'], enabled: r['enabled'] !== false, expression: r['expression'],
    ...(r['action_parameters'] === undefined ? {} : { action_parameters: {
      ...(typeof p['id'] === 'string' ? { id: p['id'] } : {}), ...(typeof p['ruleset'] === 'string' ? { ruleset: p['ruleset'] } : {}), ...(typeof p['ssl'] === 'string' ? { ssl: p['ssl'] } : {}), phases: texts(p['phases']), products: texts(p['products']),
      ...(o ? { overrides: { ...(typeof o['action'] === 'string' ? { action: o['action'] } : {}), ...(typeof o['enabled'] === 'boolean' ? { enabled: o['enabled'] } : {}) } } : {}),
    } }),
  };
}
function appOf(a: Json): AccessApp | null {
  const policies = (asList(a['policies']) ?? []).map(asRecord).map((p): AccessPolicy | null => {
    const decision = (['allow', 'deny', 'bypass', 'non_identity'] as const).find((d) => d === p['decision']);
    const rules = (k: string): Selector[] => (asList(p[k]) ?? []).map((s) => asRecord(s) as Selector);
    return decision ? { id: text(p['id']), decision, precedence: asNumber(p['precedence']) ?? 0, include: rules('include'), exclude: rules('exclude'), require: rules('require') } : null;
  });
  // Applications without a domain, such as the login of a desktop client, protect no host.
  return policies.includes(null) ? null : { id: text(a['id']), domain: text(a['domain']), session_duration: text(a['session_duration']) || '24h', policies: policies as AccessPolicy[] };
}
function bindingOf(b: Json): WorkerBinding | null {
  if (typeof b['type'] !== 'string' || typeof b['name'] !== 'string') return null;
  const out: WorkerBinding = { type: b['type'], name: b['name'] };
  const id = [b['database_id'], b['namespace_id'], b['id'], b['index_name'], b['dataset'], b['workflow_name']].find((x) => typeof x === 'string');
  if (typeof id === 'string') out.id = id;
  const json = b['json'];
  if (typeof b['text'] === 'string') out.text = b['text']; else if (json !== undefined) out.text = JSON.stringify(json);
  for (const k of ['script_name', 'service', 'bucket_name', 'queue_name'] as const) { const v = b[k]; if (typeof v === 'string') out[k] = v; }
  return out;
}
function tokenOf(t: Json): TokenInfo | null {
  const issued = date(t['issued_on']); const status = (['active', 'disabled', 'expired'] as const).find((s) => s === t['status']);
  const policies = asList(t['policies'])?.map(asRecord).map((p) => ({ effect: p['effect'] === 'deny' ? 'deny' as const : 'allow' as const, resources: asRecord(p['resources']), permission_groups: (asList(p['permission_groups']) ?? []).map((g) => ({ name: text(asRecord(g)['name']) })) }));
  if (issued === null || !status || !policies || policies.some((p) => p.permission_groups.some((g) => g.name === ''))) return null;
  // The API calls this condition `request_ip` in its schema and `request.ip` in its guide.
  const ip = asRecord(asRecord(t['condition'])['request_ip'] ?? asRecord(t['condition'])['request.ip']);
  return { id: text(t['id']), status, issued_on: issued, expires_on: date(t['expires_on']), last_used_on: date(t['last_used_on']), policies, condition: Object.keys(ip).length ? { request_ip: { in: texts(ip['in']), not_in: texts(ip['not_in']) } } : null };
}
