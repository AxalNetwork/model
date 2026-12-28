import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toUtc } from '#shared';
import { coreOperations, createRegistry } from '../../index.ts';
import { json } from '../../testing/mock-cloudflare.ts';
import { ConnectorWorld, READ_GROUPS, targetOf } from '../../testing/world.ts';
import { build, charge, invocation, MockCloudflare } from '../../testing/cloudflare.ts';
import { connectorPort, observationOperations, openReader, queryText, sessionOf, OBSERVATION_SCHEMA, toReading, toReadings, GRAPH_TEMPLATES, type Observation } from '../index.ts';

const HOUR = 3_600_000;
const registry = createRegistry(coreOperations, observationOperations);
const names = (list: { name: string }[] | '*' | undefined): string[] => (list === undefined || list === '*' ? [] : list.map((e) => e.name));
/** The connector, its policy engine and its provider mock are the real ones of #58. Only analytics answers come from here. */
function open(setup: { groups?: string[]; operations?: string[] } = {}) {
  const w = new ConnectorWorld(); const data = new MockCloudflare(); const sent: string[] = [];
  for (const [ref, account] of [['alpha-read', w.alpha], ['beta-read', w.beta]] as const) w.credentials.add(ref, `synthetic-credential-${ref.slice(0, -5)}`, { accountId: account.id, permissionGroups: setup.groups ?? [...READ_GROUPS, 'Account Analytics Read', 'Billing Read', 'Queues Read'] });
  const all = (a: typeof w.alpha): string[] => [...a.workers, ...a.d1, ...a.kv, ...a.queues, ...a.gateways, ...a.r2, ...a.workflows].flatMap((x) => ['id', 'name', 'title', 'queue_name'].map((k) => String((x as Record<string, unknown>)[k])));
  const { connector, profile } = w.connect({ registry, targets: (alpha) => [targetOf(alpha, 'main', 'alpha-read', all(alpha))], ...(setup.operations ? { operations: setup.operations } : {}) });
  w.mock.fault = (r) => {
    if (r.protocol === 'graphql') { sent.push('graphql'); return data.exchange({ operation: '', method: 'POST', path: '/client/v4/graphql', query: {}, body: { query: r.document, variables: r.variables }, timeoutMs: 1, maxBytes: 1 }).then((a) => json(a.body, a.status)); }
    sent.push(r.path); const own = data.rest.get(`${r.method} /client/v4${r.path}`); return own ? json({ success: true, errors: [], messages: [], result: own({ operation: '', method: r.method, path: r.path, query: r.query, body: null, timeoutMs: 1, maxBytes: 1 }) }) : undefined;
  };
  const target = profile.targets[0]!; const zone = names(target.resources.zone)[0]!;
  const session = sessionOf(profile, 'main', { hosts: { [`app.${zone}`]: zone }, isCurrent: () => true });
  const reader = openReader({ session, port: connectorPort(connector, profile, 'main'), clock: w.clock });
  const end = Math.floor(w.clock.nowMs() / HOUR) * HOUR - HOUR;
  return { w, data, sent, connector, profile, target, session, reader, end, window: (h: number, to = end) => ({ from: toUtc(to - h * HOUR), to: toUtc(to) }) };
}
const total = (list: Observation[], metric: string): Observation => list.find((o) => o.metric === metric && Object.keys(o.labels).length === 0)!;

test('every observation read passes the registry of the connector', () => {
  assert.equal(registry.operations.length, coreOperations.length + observationOperations.length);
  for (const t of GRAPH_TEMPLATES) assert.ok(registry.get(t.id) && registry.get(`${t.id}.settings`), t.id);
  for (const o of observationOperations) assert.equal(o.effect, 'read');
});

test('metrics come through the connector with the same result as over the plain port', async () => {
  const c = open(); const worker = names(c.target.resources.worker)[0]!;
  for (let h = 1; h <= 6; h += 1) { c.data.add('workersInvocationsAdaptive', c.w.alpha.id, c.end - h * HOUR, { scriptName: worker, status: 'success' }, invocation(100, h)); c.data.add('workersInvocationsAdaptive', c.w.beta.id, c.end - h * HOUR, { scriptName: worker, status: 'success' }, invocation(7_777, 7_777)); }
  const list = await c.reader.graph.read('cf.worker.invocations', `main-worker-${worker}`, c.window(6));
  assert.deepEqual(total(list, 'requests').value, { state: 'observed', value: 600 }, 'nothing of the other account, which has the same Worker name'); assert.deepEqual(total(list, 'errors').value, { state: 'observed', value: 21 });
  assert.ok(c.sent.length >= 2); assert.deepEqual(c.w.mock.writes, []);
  const text = JSON.stringify(list); assert.ok(!text.includes(c.w.alpha.id) && !text.includes('synthetic-credential'));
});

test('a resource by identifier and a hostname work, and a row of another resource spoils the answer', async () => {
  const c = open(); const queue = c.session.grants().find((g) => g.kind === 'queue')!; const host = c.session.grants().find((g) => g.kind === 'hostname')!; const zone = c.session.grants().find((g) => g.kind === 'zone')!;
  c.data.add('queueMessageOperationsAdaptiveGroups', c.w.alpha.id, c.end - HOUR, { queueId: queue.tag, outcome: 'dlq', actionType: 'DeleteMessage' }, { count: 4 });
  c.data.add('httpRequestsAdaptiveGroups', zone.tag, c.end - HOUR, { clientRequestHTTPHost: host.tag, edgeResponseStatus: 503, requestSource: 'eyeball' }, { count: 9, sum: { edgeResponseBytes: 1 }, avg: { sampleInterval: 1 } });
  const read = async () => total(await c.reader.graph.read('cf.queue.delivery', queue.alias, c.window(1)), 'messages').value;
  assert.deepEqual(await read(), { state: 'observed', value: 4 });
  const http = await c.reader.graph.read('cf.http.status', host.alias, c.window(1)); assert.deepEqual(http.find((o) => o.labels['class'] === '5xx')?.value, { state: 'observed', value: 9 });
  const plain = c.data.exchange.bind(c.data);
  c.data.exchange = async (r) => { const a = await plain(r); return { ...a, body: JSON.parse(JSON.stringify(a.body).replaceAll(queue.tag, 'f'.repeat(32))) }; };
  assert.deepEqual(await read(), { state: 'unknown', reason: 'foreign_rows', lowerBound: null });
});

test('deployments, builds, the backlog and the bill use the connector too', async () => {
  const c = open(); const worker = names(c.target.resources.worker)[0]!; const alias = `main-worker-${worker}`; const long = { from: '2026-12-01T00:00:00.000Z', to: toUtc(c.end) };
  // Two deployments at one instant: nobody can say which one is live.
  const list = c.w.alpha.deployments[worker]!; list[1]!['created_on'] = list[0]!['created_on'];
  assert.deepEqual((await c.reader.rest.deployments(alias, long)).history, { state: 'unknown', reason: 'inconsistent' });
  list.forEach((d, i) => { d['created_on'] = toUtc(c.end - (i + 1) * 3_600_000); });
  const { history } = await c.reader.rest.deployments(alias, long); assert.equal(history.state, 'read'); assert.equal(history.state === 'read' && history.readAt, toUtc(c.w.clock.nowMs()));
  const { runs } = await c.reader.rest.builds(alias, long); assert.ok(Array.isArray(runs));
  const queue = c.session.grants().find((g) => g.kind === 'queue')!;
  c.data.rest.set(`GET /client/v4/accounts/${c.w.alpha.id}/queues/${queue.tag}/metrics`, () => ({ backlog_count: 3, backlog_bytes: 30, oldest_message_timestamp_ms: c.w.clock.nowMs() - 5_000 }));
  assert.deepEqual((await c.reader.rest.backlog(queue.alias)).map((o) => o.value), [3, 30, 5_000].map((value) => ({ state: 'observed', value })));
  let account = c.w.alpha.id; c.data.rest.set(`GET /client/v4/accounts/${c.w.alpha.id}/billable-usage`, () => ['2026-12-19', '2026-12-20'].map((d) => charge(account, d, 'Workers', 1.5)));
  const days = { from: '2026-12-19T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' };
  assert.deepEqual((await c.reader.rest.billing('main', days)).observations[0]?.value, { state: 'observed', value: 3_000_000 });
  account = c.w.beta.id; assert.equal((await c.reader.rest.billing('main', days)).bill.state, 'unknown', 'a bill of another account is refused');
});

test('long lists are read page by page, and a shorter list later leaves nothing behind', async () => {
  const c = open(); const worker = c.session.grants().find((g) => g.kind === 'worker')!; const long = { from: '2026-12-01T00:00:00.000Z', to: toUtc(c.end) };
  const make = (count: number) => Array.from({ length: count }, (_, n) => build(n, c.end - (n + 1) * 60_000, n % 10 === 0 ? 'failure' : 'success')) as (typeof c.w.alpha.builds)[string];
  const read = async () => (await c.reader.rest.builds(worker.alias, long)).runs;
  c.w.alpha.builds[worker.buildTag!] = make(130); assert.equal((await read()).length, 130); assert.equal(c.sent.filter((p) => p.endsWith('/builds')).length, 3);
  c.w.alpha.builds[worker.buildTag!] = make(50); const short = await read(); assert.equal(short.length, 50); assert.equal(short.filter((r) => r.outcome === 'failure').length, 5);
  assert.equal(c.sent.filter((p) => p.endsWith('/builds')).length, 4, 'the end is known, so no old cursor is used');
});

test('a cut list of fields is no list, and a connector of another project is refused', async () => {
  const c = open(); const worker = names(c.target.resources.worker)[0]!; c.data.add('workersInvocationsAdaptive', c.w.alpha.id, c.end - HOUR, { scriptName: worker, status: 'success' }, invocation(5));
  c.data.settings.set('workersInvocationsAdaptive', { availableFields: [...Array.from({ length: 200 }, (_, i) => `sum_other${i}`), 'sum_requests'] });
  assert.deepEqual(total(await c.reader.graph.read('cf.worker.invocations', `main-worker-${worker}`, c.window(1)), 'requests').value, { state: 'observed', value: 5 });
  assert.throws(() => connectorPort({ ...c.connector, project: 'project-b' }, c.profile, 'main'), (e: { code?: string }) => e.code === 'SCOPE_INVALID');
  assert.throws(() => sessionOf(c.profile, 'other', { isCurrent: () => true }), (e: { code?: string }) => e.code === 'SCOPE_INVALID');
});

test('refusals of the connector become unknown values, and nothing is sent', async () => {
  const denied = open({ operations: ['workers.list'] }); const worker = names(denied.target.resources.worker)[0]!;
  assert.deepEqual(total(await denied.reader.graph.read('cf.worker.invocations', `main-worker-${worker}`, denied.window(1)), 'requests').value, { state: 'unknown', reason: 'permission_denied', lowerBound: null }); assert.deepEqual(denied.sent, []);
  const weak = open({ groups: ['Workers Scripts Read'] }); assert.equal((total(await weak.reader.graph.read('cf.worker.invocations', `main-worker-${worker}`, weak.window(1)), 'requests').value as { reason: string }).reason, 'permission_denied'); assert.deepEqual(weak.sent, []);
  const slow = open(); slow.w.mock.fault = () => json({ errors: [] }, 429, { 'retry-after': '60' });
  assert.equal((total(await slow.reader.graph.read('cf.worker.invocations', `main-worker-${worker}`, slow.window(1)), 'requests').value as { reason: string }).reason, 'rate_limited'); assert.equal(slow.reader.budget.blocked(), true);
  const small = open(); small.data.settings.set('workersInvocationsAdaptive', { maxPageSize: 100 }); assert.equal((total(await small.reader.graph.read('cf.worker.invocations', `main-worker-${worker}`, small.window(1)), 'requests').value as { reason: string }).reason, 'not_eligible');
});

test('log and trace counts come through the typed reads of the connector, and a gap in them is unknown', async () => {
  const c = open(); const worker = names(c.target.resources.worker)[0]!; const alias = `main-worker-${worker}`; const value = async (kind: 'logErrors' | 'traces') => (await c.reader.rest[kind](alias, c.window(1))).map((o) => o.value);
  const seen = (n: number) => ({ state: 'observed', value: n }); const lost = (reason: string) => ({ state: 'unknown', reason, lowerBound: null });
  assert.deepEqual([await value('logErrors'), await value('traces')], [[seen(120), seen(3)], [seen(120), seen(7)]]); assert.deepEqual(c.w.mock.writes, []);
  const w = c.window(1); const bodies = c.w.mock.sent.filter((s) => s.path?.endsWith('/telemetry/query')).map((s) => s.body as { timeframe: object; dry: boolean }); assert.ok(bodies.length === 4 && bodies.every((b) => b.dry)); assert.deepEqual(bodies[0]?.timeframe, { from: Date.parse(w.from), to: Date.parse(w.to) });
  const change = (edit: (result: Record<string, any>) => void) => { c.w.mock.fault = (_r, _o, answer) => { const b = JSON.parse(Buffer.from(answer().body).toString()); edit(b.result); return json(b); }; };
  change((r) => { r['run'].status = 'STARTED'; }); assert.deepEqual(await value('logErrors'), [lost('truncated'), lost('truncated')], 'an unfinished run has counted a part');
  change((r) => { r['calculations'][0].aggregates = []; }); assert.deepEqual(await value('logErrors'), [lost('no_rows'), lost('no_rows')], 'a Worker without logs has no zero errors');
  change((r) => { r['calculations'][0].aggregates[0].sampleInterval = 10; }); assert.deepEqual((await c.reader.rest.logErrors(alias, c.window(1)))[1]?.sampling, { state: 'sampled', interval: 10 });
  change((r) => { r['run'].accountId = c.w.beta.id; }); assert.ok((await value('traces')).every((v) => v.state === 'unknown'), 'an answer of another account');
  const port = connectorPort(c.connector, c.profile, 'main'); const ask = (filters: object[]) => port.exchange({ operation: 'cf.worker.log_errors', method: 'POST', path: '', query: {}, body: { timeframe: { from: 1, to: 2 }, parameters: { filters: [{ value: worker }, ...filters] } }, timeoutMs: 1, maxBytes: 1 }); const before = c.w.mock.sent.length;
  for (const filters of [[{ key: '$metadata.message' }], [{ key: '$metadata.error' }, { key: 'x' }]]) assert.equal((await ask(filters)).status, 404); assert.equal(c.w.mock.sent.length, before, 'no other filter is sent');
});

test('the documents of the connector are the ones of the reader, with a fixed row limit', () => {
  for (const t of GRAPH_TEMPLATES) { const r = registry.get(t.id)!.request; assert.ok(r.protocol === 'graphql'); assert.equal(r.document.replace('limit: 1000', 'limit: $limit').replace('$to: Time!)', '$to: Time!, $limit: uint64!)'), queryText(t)); }
});

test('a reading for the incident engine keeps unknown values and mixed versions unknown', () => {
  const at = (metric: string, value: Observation['value'], environment = 'production', signal = 'worker.invocations') => ({ schemaVersion: OBSERVATION_SCHEMA, signal, metric, value, labels: {}, sampling: { state: 'unknown' }, resource: { alias: 'site', kind: 'worker', environment, account: 'main' }, window: { from: '2026-12-24T10:00:00.000Z', to: '2026-12-24T11:00:00.000Z' }, freshness: { readAt: '2026-12-24T11:20:00.000Z' } }) as unknown as Observation;
  const facts = { repository: 'AxalNetwork/StudioOS', service: 'studioos', host: 'app.example.test', releaseSha: 'a'.repeat(40), servedSha: 'a'.repeat(40) };
  const seen = (value: number) => ({ state: 'observed' as const, value }); const requests = at('requests', seen(1_000));
  const bad = toReading(at('errors', seen(50)), facts, 0.02, requests)!; assert.deepEqual([bad.status, bad.measure.value, bad.measure.samples, bad.gap], ['failed', 0.05, 1_000, null]);
  assert.equal(toReading(at('errors', seen(5)), facts, 0.02, requests)?.status, 'passed');
  for (const [gap, r] of [['partial-read', toReading(at('errors', { state: 'unknown', reason: 'gaps', lowerBound: 3 }), facts, 0.02, requests)], ['result-unusable', toReading(at('errors', seen(5)), facts, 0.02)], ['result-unusable', toReading(at('errors', seen(5)), { ...facts, servedSha: null }, 0.02, requests)], ['not-collected', toReading(at('errors', seen(0)), facts, 0.02, at('requests', seen(0)))], ['result-unusable', toReading(at('errors', seen(5)), facts, 0.02, { ...requests, window: { ...requests.window, from: '2026-12-24T09:00:00.000Z' } })]] as const) assert.deepEqual([r?.status, r?.measure.value, r?.measure.samples, r?.gap], ['unknown', null, 0, gap]);
  assert.equal(toReading(at('errors', seen(5), 'development'), facts, 0.02, requests), null); assert.equal(toReading(at('cpu_p99', seen(5)), facts, 1), null);
  assert.equal(toReading(at('backlog_messages', seen(500), 'staging', 'queue.backlog'), facts, 100)?.status, 'failed');
  const list = [at('errors', seen(5)), at('errors', seen(5), 'development'), at('errors', seen(5), 'shared'), at('cpu_p99', seen(5))].map((observation) => ({ observation, facts, threshold: 0.02, requests }));
  const { readings, dropped } = toReadings(list); assert.deepEqual([readings.length, dropped], [1, { environment: 2, metric: 1 }], 'nothing disappears without a count');
});

test('storage and Workflows come through the connector, and a bucket of a jurisdiction is left out instead of mixed up', async () => {
  const c = open(); const r2 = c.session.grants().filter((g) => g.kind === 'r2'); const bucket = names(c.target.resources.r2)[0]!;
  assert.ok(c.w.alpha.r2.some((b) => b['name'] === 'api' && b['jurisdiction'] === 'eu')); assert.equal(new Set(r2.map((g) => g.tag)).size, r2.length); assert.ok(r2.length > 0 && !r2.some((g) => g.tag.startsWith('eu')));
  const main = c.profile.targets[0]!; const both = sessionOf({ ...c.profile, targets: [{ ...main, r2Jurisdictions: ['default', 'eu'], resources: { ...main.resources, r2: [{ name: 'api', id: 'api' }, { name: 'api', id: 'api', jurisdiction: 'eu' }, { name: 'only-eu', id: 'only-eu', jurisdiction: 'eu' }] } }] }, 'main', { isCurrent: () => true });
  assert.deepEqual(both.grants().filter((g) => g.kind === 'r2').map((g) => g.alias), ['main-r2-api']);
  c.data.add('r2StorageAdaptiveGroups', c.w.alpha.id, c.end - HOUR, { bucketName: bucket }, { max: { payloadSize: 500, metadataSize: 5, objectCount: 7, uploadCount: 0 } }); c.data.add('r2StorageAdaptiveGroups', c.w.alpha.id, c.end - HOUR, { bucketName: `eu_${bucket}` }, { max: { payloadSize: 9e9, metadataSize: 5, objectCount: 7, uploadCount: 0 } });
  const list = await c.reader.graph.read('cf.r2.storage', `main-r2-${bucket}`, c.window(1)); assert.deepEqual(['payload_bytes', 'objects', 'unfinished_uploads'].map((m) => total(list, m).value), [500, 7, 0].map((value) => ({ state: 'observed', value })));
  const flow = c.session.grants().find((g) => g.kind === 'workflow')!; for (const [eventType, count] of [['WORKFLOW_START', 20], ['WORKFLOW_FAILURE', 6], ['STEP_SUCCESS', 90]]) c.data.add('workflowsAdaptiveGroups', c.w.alpha.id, c.end - HOUR, { workflowName: flow.tag, eventType }, { count });
  const events = await c.reader.graph.read('cf.workflow.events', flow.alias, c.window(1)); assert.deepEqual(['WORKFLOW_FAILURE', 'other'].map((event) => events.find((o) => o.labels['event'] === event)?.value), [6, 90].map((value) => ({ state: 'observed', value })));
});
test('a bucket of a jurisdiction can be named over a plain port, and only with a real jurisdiction', () => {
  const grants = (tag: string) => [{ alias: 'acc', kind: 'account' as const, environment: 'shared' as const, account: 'acc', tag: 'a'.repeat(32) }, { alias: 'files', kind: 'r2' as const, environment: 'production' as const, account: 'acc', tag }];
  const make = (tag: string) => () => openReader({ session: { project: 'p', grants: () => grants(tag), isCurrent: () => true }, port: new MockCloudflare(), clock: new ConnectorWorld().clock });
  for (const good of ['files', 'eu_files', 'fedramp-high_files']) assert.doesNotThrow(make(good)); for (const bad of ['mars_files', 'eu_', '_files', 'Files', 'a']) assert.throws(make(bad), { code: 'SCOPE_INVALID' }, bad);
});
