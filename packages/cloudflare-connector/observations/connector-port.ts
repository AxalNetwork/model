/**
 * Runs the observation reads through the shared connector (#58). The connector checks authority,
 * credential, scope and pace, and keeps the audit log. This file only translates.
 */
import { AxalError } from '../contracts.ts';
import { parseProfile, type Connector, type Field, type Item, type Operation, type Param, type ProjectProfile, type ResourceKind as ConnectorKind } from '../index.ts';
import type { GraphTemplate } from './catalog.ts';
import { GRAPH_TEMPLATES } from './catalog.ts';
import { asList, asRecord, type Json } from './call.ts';
import { queryText, settingsText } from './graphql.ts';
import type { Environment, Grant, HostSession, ReadPort, WireRequest, WireResponse } from './port.ts';

const KINDS = { worker: ['worker', 'name'], queue: ['queue', 'id'], d1: ['d1', 'id'], kv: ['kv', 'id'], ai_gateway: ['ai_gateway', 'name'], r2: ['r2', 'name'], workflow: ['workflow', 'name'] } as const satisfies Partial<Record<Grant['kind'], readonly [ConnectorKind, 'name' | 'id']>>;
type Mapped = keyof typeof KINDS;
const PAGE = 1_000;
const TELEMETRY: ReadonlyMap<string, string> = new Map([['$metadata.error', 'telemetry.errors.count'], ['$metadata.traceId', 'telemetry.traces.count']]);
const common = { effect: 'read', idempotent: true, risk: 'metadata', approval: 'none', capability: 'cloudflare.read', pagination: { style: 'none' } } as const;
const analytics = (t: GraphTemplate): Pick<Operation, 'permission' | 'entitlement' | 'docs'> => ({ permission: { anyOf: [t.parent === 'accounts' ? 'Account Analytics Read' : 'Analytics Read'], basis: 'documentation' }, entitlement: 'The settings of the dataset say what the plan includes.', docs: t.documentation });
const scoped = (t: GraphTemplate): { scope: 'account' | 'zone'; id: string } => (t.parent === 'accounts' ? { scope: 'account', id: '{account_id}' } : { scope: 'zone', id: '{zone_id}' });
const time = (param: string, what: string): Param => ({ type: 'pattern', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$', maxLength: 24, param, description: what });
const date = (param: string, what: string): Param => ({ type: 'pattern', pattern: '^\\d{4}-\\d{2}-\\d{2}$', maxLength: 10, param, description: what });
const metricField = (i: number): string => `m${i}`;
const labelField = (i: number): string => `l${i}`;

function rowsOperation(t: GraphTemplate): Operation {
  const mapped = t.resource in KINDS ? KINDS[t.resource as Mapped] : null;
  const resource: Param = mapped ? { type: 'resource', kind: mapped[0], as: mapped[1], param: 'resource', description: 'The resource to read.' }
    : { type: 'pattern', pattern: '^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$', maxLength: 253, param: 'resource', description: 'A hostname of the zone.' };
  const fields: Record<string, Field> = {
    bucket: { type: 'string', from: `dimensions.${t.bucket.field}`, required: true, max: 40 },
    resource: mapped ? { type: 'ref', from: `dimensions.${t.field}`, kind: mapped[0], by: mapped[1] } : { type: 'string', from: `dimensions.${t.field}`, required: true, max: 253 },
    ...Object.fromEntries(t.labels.map((l, i) => [labelField(i), l.classify ? { type: 'integer', from: `dimensions.${l.dimension}` } : { type: 'string', from: `dimensions.${l.dimension}`, max: 80 }])),
    ...Object.fromEntries(t.metrics.map((m, i) => [metricField(i), { type: 'number', from: m.select }])),
    ...(t.sampleInterval ? { interval: { type: 'number', from: 'avg.sampleInterval' } as const } : {}),
  };
  return {
    ...common, ...analytics(t), id: t.id, product: 'Analytics', title: `Read ${t.signal}`, description: `Reads hourly totals of ${t.signal} for one resource. No request, address or content is returned.`, scope: scoped(t).scope,
    // The connector sends text variables only, so the row limit is part of the fixed document.
    request: { protocol: 'graphql', document: queryText(t).replace(', $limit: uint64!', '').replace('limit: $limit', `limit: ${PAGE}`), variables: { scope: scoped(t).id, resource: '{resource}', from: '{from}', to: '{to}' } },
    input: { resource, from: time('from', 'Start of the window, included.'), to: time('to', 'End of the window, not included.') },
    result: { shape: 'list', at: `data.viewer.${t.parent}.0.rows`, fields },
  };
}
const settingsOperation = (t: GraphTemplate): Operation => ({
  ...common, ...analytics(t), id: `${t.id}.settings`, product: 'Analytics', title: `Read the limits of ${t.signal}`, description: 'Reads whether the dataset is available, how far back it goes and how many rows it returns. No traffic is read.', scope: scoped(t).scope,
  request: { protocol: 'graphql', document: settingsText(t), variables: { scope: scoped(t).id } }, input: {},
  result: { shape: 'one', at: `data.viewer.${t.parent}.0.settings.${t.dataset}`, fields: { enabled: { type: 'boolean', from: 'enabled' }, fields: { type: 'strings', from: 'availableFields' }, maxDuration: { type: 'integer', from: 'maxDuration' }, maxPageSize: { type: 'integer', from: 'maxPageSize' }, notOlderThan: { type: 'integer', from: 'notOlderThan' } } },
});

/** Pass these to `createRegistry(coreOperations, observationOperations)`. Builds and deployments use the core operations. */
export const observationOperations: readonly Operation[] = [
  ...GRAPH_TEMPLATES.flatMap((t) => [rowsOperation(t), settingsOperation(t)]),
  {
    ...common, id: 'cf.queue.backlog', product: 'Queues', title: 'Read queue backlog', description: 'Reads how many messages wait in a queue now, and the age of the oldest. No message is read.', scope: 'account', permission: { anyOf: ['Queues Read'], basis: 'documentation' }, entitlement: 'Free and Paid Workers plans.', docs: 'https://developers.cloudflare.com/queues/observability/metrics/',
    request: { protocol: 'rest', method: 'GET', path: '/accounts/{account_id}/queues/{queue_id}/metrics', operationId: 'queues-get-metrics' }, input: { queue: { type: 'resource', kind: 'queue', as: 'id', param: 'queue_id', description: 'The queue.' } },
    result: { shape: 'one', at: 'result', fields: { count: { type: 'number', from: 'backlog_count' }, bytes: { type: 'number', from: 'backlog_bytes' }, oldest: { type: 'number', from: 'oldest_message_timestamp_ms' } } },
  },
  {
    ...common, id: 'cf.account.billing', product: 'Billing', title: 'Read billable usage', description: 'Reads usage charges by day and product. No plan fee, invoice or payment method.', scope: 'account', permission: { anyOf: ['Billing Read'], basis: 'documentation' }, entitlement: 'Pay-as-you-go accounts only. The endpoint is an alpha.', docs: 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/',
    request: { protocol: 'rest', method: 'GET', path: '/accounts/{account_id}/billable-usage', query: { from: '{since}', to: '{until}' }, operationId: 'billable-usage' }, input: { from: date('since', 'First day.'), to: date('until', 'Last day.') },
    result: { shape: 'list', at: 'result', account: 'BillingAccountId', fields: { day: { type: 'string', from: 'ChargePeriodStart', required: true, max: 40 }, service: { type: 'string', from: 'ServiceName', max: 80 }, cost: { type: 'number', from: 'BilledCost' }, currency: { type: 'string', from: 'BillingCurrency', max: 3 }, quantity: { type: 'number', from: 'ConsumedQuantity' }, unit: { type: 'string', from: 'ConsumedUnit', max: 40 }, zone: { type: 'ref', from: 'ZoneId', kind: 'zone', by: 'id' } } },
  },
];

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
/**
 * The session for one target of a connector profile. Kinds that the profile opens with `*` are left
 * out: without a list there is no name to give an alias to. `hosts` adds hostnames of its zones.
 */
export function sessionOf(profile: ProjectProfile, targetAlias: string, at: { hosts?: Readonly<Record<string, string>>; isCurrent: () => boolean }): HostSession {
  const target = parseProfile(profile).targets.find((t) => t.alias === targetAlias);
  if (!target) throw new AxalError('SCOPE_INVALID', 'the profile has no such target');
  const environment: Environment = target.environment; const account = target.alias;
  // The connector finds a bucket by name in the default jurisdiction only. Another one is left out, so that nobody reads its namesake.
  const entries = (kind: ConnectorKind): readonly { name: string; id: string }[] => { const list = target.resources[kind]; if (list === undefined || list === '*') return []; return list.filter((e) => (e.jurisdiction ?? 'default') === 'default'); };
  const alias = (kind: string, name: string): string => `${account}-${kind}-${slug(name)}`;
  const grants: Grant[] = [
    { alias: account, kind: 'account', environment: 'shared', account, tag: target.accountId },
    ...entries('zone').map((z): Grant => ({ alias: alias('zone', z.name), kind: 'zone', environment, account, tag: z.id })),
    ...Object.entries(at.hosts ?? {}).map(([host, zone]): Grant => ({ alias: alias('host', host), kind: 'hostname', environment, account, zone: alias('zone', zone), tag: host })),
    ...(Object.keys(KINDS) as Mapped[]).flatMap((kind) => entries(KINDS[kind][0]).map((e): Grant => ({ alias: alias(kind.replace('_', '-'), e.name), kind, environment, account, tag: KINDS[kind][1] === 'name' ? e.name : e.id, ...(kind === 'worker' && /^[0-9a-f]{32}$/.test(e.id) ? { buildTag: e.id } : {}) }))),
  ];
  return { project: profile.project, grants: () => grants, isCurrent: at.isCurrent };
}

const templates = new Map(GRAPH_TEMPLATES.map((t) => [t.id, t]));
const ok = (body: Json): WireResponse => ({ status: 200, retryAfterMs: null, body });
const rest = (result: unknown): WireResponse => ok({ success: true, errors: [], result });

/** A read port over the connector, for one target of the same profile as `sessionOf`. */
export function connectorPort(connector: Connector, profile: ProjectProfile, targetAlias: string): ReadPort {
  const target = parseProfile(profile).targets.find((t) => t.alias === targetAlias);
  if (!target || connector.project !== profile.project) throw new AxalError('SCOPE_INVALID', 'the connector does not belong to this profile and target');
  /** The name that the connector expects for an identifier that this module uses. */
  const nameOf = (kind: ConnectorKind, by: 'name' | 'id', tag: string): string => { const list = target.resources[kind]; return (list === undefined || list === '*' ? undefined : list.find((e) => e[by] === tag)?.name) ?? tag; };
  const cursors = new Map<string, string>();

  async function invoke(operation: string, input: Json, make: (items: Item[], flags: string[], next: string | null) => WireResponse): Promise<WireResponse> {
    const answer = await connector.invoke(operation, { target: targetAlias, ...input });
    if (answer.ok) return make(answer.data.items, answer.data.flags, answer.data.page.nextCursor);
    switch (answer.code) {
      case 'RATE_LIMITED': case 'BUSY': return { status: 429, retryAfterMs: answer.retryAfterMs, body: null };
      case 'PROVIDER_AUTH': case 'CREDENTIAL_SCOPE': case 'CREDENTIAL_UNAVAILABLE': case 'AUTHORITY_ENDED': case 'NOT_AVAILABLE': case 'APPROVAL_REQUIRED': return { status: 403, retryAfterMs: null, body: null };
      case 'NOT_FOUND': case 'NOT_ENTITLED': case 'OPERATION_UNKNOWN': return { status: 404, retryAfterMs: null, body: null };
      case 'PROVIDER_REFUSED': case 'RESPONSE_DRIFT': case 'RESPONSE_MALFORMED': case 'RESPONSE_SCOPE': case 'RESPONSE_UNSAFE': case 'RESPONSE_TOO_LARGE': return ok({ errors: [{ code: 0 }] });
      default: throw new AxalError(answer.code, 'the connector did not get an answer', { retryable: answer.retryable });
    }
  }
  /** One page. The connector uses cursors, so page n needs the cursor that page n - 1 returned. */
  async function page(operation: string, request: WireRequest, input: Json, make: (item: Item) => Json, wrap: (list: Json[]) => unknown): Promise<WireResponse> {
    const n = Number(request.query['page'] ?? 1); const cursor = n > 1 ? cursors.get(`${request.path}#${n}`) : undefined;
    if (n > 1 && cursor === undefined) return rest(wrap([]));
    return invoke(operation, { ...input, pageSize: Number(request.query['per_page'] ?? 50), ...(cursor === undefined ? {} : { cursor }) }, (items, _flags, next) => {
      // A shorter list than last time must not leave an old cursor behind.
      if (next === null) cursors.delete(`${request.path}#${n + 1}`); else cursors.set(`${request.path}#${n + 1}`, next);
      return rest(wrap(items.map(make)));
    });
  }

  return { async exchange(request) {
    const part = request.path.split('/'); const variables = asRecord(asRecord(request.body)['variables']);
    const t = templates.get(request.operation.replace(/\.settings$/, ''));
    if (t) {
      const zone = t.parent === 'zones' ? { zone: nameOf('zone', 'id', String(variables['scope'])) } : {};
      const wrap = (parent: Json): WireResponse => ok({ data: { viewer: { [t.parent]: [parent] } }, errors: null });
      if (request.operation.endsWith('.settings')) return invoke(request.operation, zone, ([s], flags) => wrap({ settings: { [t.dataset]: { enabled: s?.['enabled'], availableFields: flags.includes('TRUNCATED') ? null : s?.['fields'], maxDuration: s?.['maxDuration'], maxPageSize: s?.['maxPageSize'], notOlderThan: s?.['notOlderThan'] } } }));
      // The document asks for 1,000 rows. An account with a lower limit cannot be read this way.
      if (variables['limit'] !== PAGE) return { status: 404, retryAfterMs: null, body: null };
      const mapped = t.resource in KINDS ? KINDS[t.resource as Mapped] : null; const tag = String(variables['resource']);
      return invoke(t.id, { ...zone, resource: mapped ? nameOf(mapped[0], mapped[1], tag) : tag, from: variables['from'], to: variables['to'] }, (items) => wrap({ rows: items.map((item) => rowOf(t, item)) }));
    }
    switch (request.operation) {
      case 'cf.worker.deployments': return page('workers.deployments.list', request, { worker: nameOf('worker', 'name', part[7] ?? '') }, (d) => ({ id: d['id'], created_on: d['createdOn'], versions: (d['versions'] as Item[] | null)?.map((v) => ({ version_id: v['versionId'], percentage: v['percentage'] })) }), (deployments) => ({ deployments }));
      case 'cf.worker.builds': return page('builds.list', request, { worker: nameOf('worker', 'id', part[7] ?? '') }, (b) => ({ build_uuid: b['id'], build_outcome: b['outcome'], created_on: b['createdOn'], stopped_on: b['stoppedOn'], build_trigger_metadata: { commit_hash: b['commit'] } }), (list) => list);
      case 'cf.queue.backlog': return invoke('cf.queue.backlog', { queue: nameOf('queue', 'id', part[6] ?? '') }, ([m]) => rest({ backlog_count: m?.['count'], backlog_bytes: m?.['bytes'], oldest_message_timestamp_ms: m?.['oldest'] }));
      // The connector has already refused an answer that names another account.
      case 'cf.account.billing': return invoke('cf.account.billing', { from: request.query['from'], to: request.query['to'] }, (items) => rest(items.map((c) => ({ BillingAccountId: target.accountId, ChargePeriodStart: c['day'], ServiceName: c['service'], BilledCost: c['cost'], BillingCurrency: c['currency'], ConsumedQuantity: c['quantity'], ConsumedUnit: c['unit'], ZoneId: c['zone'] }))));
      case 'cf.worker.log_errors': case 'cf.worker.traces': {
        // Three fixed counts exist: all events, those with an error and those of a trace. Any other filter is not eligible.
        const frame = asRecord(asRecord(request.body)['timeframe']); const [of, extra, ...others] = (asList(asRecord(asRecord(request.body)['parameters'])['filters']) ?? []).map(asRecord);
        const operation = extra === undefined ? 'telemetry.events.count' : TELEMETRY.get(String(extra['key']));
        if (operation === undefined || others.length > 0) return { status: 404, retryAfterMs: null, body: null };
        return invoke(operation, { worker: nameOf('worker', 'name', String(of?.['value'])), from: frame['from'], to: frame['to'] }, ([c]) => rest({ run: { status: c?.['status'] }, statistics: { abr_level: c?.['sampleLevel'] }, calculations: [{ alias: 'n', aggregates: c?.['counts'] }] }));
      }
      default: return { status: 404, retryAfterMs: null, body: null };
    }
  } };
}

function rowOf(t: GraphTemplate, item: Item): Json {
  const groups: Record<string, unknown> = {};
  t.metrics.forEach(({ select }, i) => { const [group = '', field] = select.split('.'); const value = item[metricField(i)] ?? null; if (field === undefined) groups[group] = value; else groups[group] = { ...asRecord(groups[group]), [field]: value }; });
  if (t.sampleInterval) groups['avg'] = { ...asRecord(groups['avg']), sampleInterval: item['interval'] };
  return { dimensions: { [t.bucket.field]: item['bucket'], [t.field]: item['resource'], ...Object.fromEntries(t.labels.map((l, i) => [l.dimension, item[labelField(i)]])) }, ...groups };
}
