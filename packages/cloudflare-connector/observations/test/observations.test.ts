import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, scanValue, toUtc } from '#shared';
import { attribute, bindVersion, costAnomalies, DEFAULT_LIMITS, GRAPH_TEMPLATES, isStale, openReader, QueryBudget, queryText, Scope, toEvidence, validatesCurrent, type BudgetLimits, type Observation, type ReleaseHistory } from '../index.ts';
import { build, charge, deployment, grantsOf, HOUR, invocation, limited, MockCloudflare, ok, session, tagOf } from '../../testing/cloudflare.ts';

const END = Date.parse('2026-12-20T12:00:00.000Z');
const NOW = END + HOUR;
const span = (hours: number, end = END) => ({ from: toUtc(end - hours * HOUR), to: toUtc(end) });
const alpha = grantsOf('alpha');
const A = tagOf(alpha, 'alpha-account');
function open(limits?: BudgetLimits, grants = alpha) {
  const port = new MockCloudflare(); const clock = new ManualClock(NOW); const host = session(grants);
  return { port, clock, host, ...openReader({ session: host, port, clock, budget: new QueryBudget(clock, limits ?? { ...DEFAULT_LIMITS, maxRequestsPerRead: 60 }) }) };
}
const fill = (port: MockCloudflare, hours: number, each = (_h: number) => invocation(100, 1), end = END) => { for (let h = 1; h <= hours; h += 1) port.add('workersInvocationsAdaptive', A, end - h * HOUR, { scriptName: 'api', status: 'success' }, each(h)); };
const pick = (list: Observation[], metric: string, labels: Record<string, string> = {}): Observation => { const o = list.find((x) => x.metric === metric && JSON.stringify(x.labels) === JSON.stringify(labels)); assert.ok(o, `${metric} ${JSON.stringify(labels)}`); return o; };
const refuses = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

test('a complete window gives totals, the worst hour of a percentile, and no identifiers', async () => {
  const { port, graph } = open(); fill(port, 6, (h) => invocation(100, h === 3 ? 7 : 0, 2_000 * h));
  const all = await graph.read('cf.worker.invocations', 'alpha-api', span(6));
  assert.deepEqual(pick(all, 'requests').value, { state: 'observed', value: 600 });
  assert.deepEqual(pick(all, 'errors').value, { state: 'observed', value: 7 });
  assert.deepEqual(pick(all, 'cpu_p99').value, { state: 'observed', value: 12_000 });
  assert.equal(pick(all, 'cpu_p99').aggregate, 'max_of_buckets');
  assert.equal(pick(all, 'requests').completeness.state, 'complete');
  assert.deepEqual(pick(all, 'requests').sampling, { state: 'unknown' }, 'the dataset documents no sample interval');
  const text = JSON.stringify(all);
  for (const g of alpha) if (g.tag.length > 8) assert.ok(!text.includes(g.tag), g.alias);
  assert.deepEqual(scanValue(all), []);
});

test('nothing returned is unknown, never zero', async () => {
  const { graph } = open();
  for (const t of GRAPH_TEMPLATES) {
    const alias = { worker: 'alpha-api', hostname: 'alpha-site', queue: 'alpha-jobs', d1: 'alpha-db', kv: 'alpha-cache', ai_gateway: 'alpha-models', r2: 'alpha-files', workflow: 'alpha-orders' }[t.resource as string] ?? '';
    for (const o of await graph.read(t.id, alias, span(3))) assert.deepEqual(o.value, { state: 'unknown', reason: 'no_rows', lowerBound: null }, `${t.id} ${o.metric}`);
  }
});

test('a missing hour makes the total a lower bound', async () => {
  const { port, graph } = open(); fill(port, 6); port.rows.splice(2, 1);
  const o = pick(await graph.read('cf.worker.invocations', 'alpha-api', span(6)), 'requests');
  assert.deepEqual(o.value, { state: 'unknown', reason: 'gaps', lowerBound: 500 });
  assert.deepEqual(o.completeness, { state: 'partial', expectedBuckets: 6, seenBuckets: 5 });
  assert.equal(o.series.length, 5);
});

test('a window that has just ended is not settled', async () => {
  const { port, graph, clock } = open(); fill(port, 2, undefined, END + HOUR);
  assert.deepEqual(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(2, END + HOUR)), 'requests').value, { state: 'unknown', reason: 'unsettled', lowerBound: 200 });
  clock.advance(10 * 60_000);
  const o = pick(await graph.read('cf.worker.invocations', 'alpha-api', span(2, END + HOUR)), 'requests');
  assert.equal(o.value.state, 'observed');
  assert.equal(isStale(o, clock), false); clock.advance(30 * 60_000); assert.equal(isStale(o, clock), true);
});

test('sampled rows are estimates, and a rare label that is absent stays unknown', async () => {
  const site = (interval: number) => { const o = open(); for (let h = 1; h <= 4; h += 1) o.port.add('httpRequestsAdaptiveGroups', tagOf(alpha, 'alpha-zone'), END - h * HOUR, { clientRequestHTTPHost: 'app.overlap.example', edgeResponseStatus: 200, requestSource: 'eyeball' }, { count: 500, sum: { edgeResponseBytes: 9 }, avg: { sampleInterval: h === 1 ? interval : 1 } }); return o.graph.read('cf.http.status', 'alpha-site', span(4)); };
  const sampled = await site(10);
  assert.deepEqual(pick(sampled, 'requests').sampling, { state: 'sampled', interval: 10 });
  assert.deepEqual(pick(sampled, 'requests', { class: '5xx' }).value, { state: 'unknown', reason: 'no_rows', lowerBound: null });
  assert.match(toEvidence(pick(sampled, 'requests')).statement, /about 2000 requests/);
  assert.deepEqual(pick(await site(1), 'requests', { class: '5xx' }).value, { state: 'observed', value: 0 }, 'other rows of an unsampled hour prove a zero');
});

test('status codes become classes, and unlisted labels become other', async () => {
  const { port, graph } = open(); const zone = tagOf(alpha, 'alpha-zone');
  for (const [status, count] of [[200, 90], [500, 4], [503, 3], [999, 1]] as const) port.add('httpRequestsAdaptiveGroups', zone, END - HOUR, { clientRequestHTTPHost: 'app.overlap.example', edgeResponseStatus: status, requestSource: 'eyeball' }, { count, sum: { edgeResponseBytes: 1 }, avg: { sampleInterval: 1 } });
  const all = await graph.read('cf.http.status', 'alpha-site', span(1));
  assert.deepEqual(pick(all, 'requests', { class: '5xx' }).value, { state: 'observed', value: 7 });
  assert.deepEqual(pick(all, 'requests', { class: 'other' }).value, { state: 'observed', value: 1 });
});

test('a full page is cut in half until every row is read exactly once', async () => {
  const { port, graph } = open(); fill(port, 48); port.settings.set('workersInvocationsAdaptive', { maxPageSize: 5 });
  const o = pick(await graph.read('cf.worker.invocations', 'alpha-api', span(48)), 'requests');
  assert.deepEqual(o.value, { state: 'observed', value: 4_800 });
  assert.equal(o.series.length, 48);
});

test('one hour with more rows than a page is reported as truncated', async () => {
  const { port, graph } = open(); port.settings.set('workersInvocationsAdaptive', { maxPageSize: 2 });
  for (const status of ['success', 'internalError', 'exceededResources']) port.add('workersInvocationsAdaptive', A, END - HOUR, { scriptName: 'api', status }, invocation(1));
  assert.deepEqual(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(1)), 'requests').value, { state: 'unknown', reason: 'truncated', lowerBound: null });
});

test('a large window is split by the limits of the account', async () => {
  const { port, graph } = open(); fill(port, 72); port.settings.set('workersInvocationsAdaptive', { maxDuration: 86_400 });
  assert.deepEqual(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(72)), 'requests').value, { state: 'observed', value: 7_200 });
  assert.equal(port.requests.length, 4, 'one for the settings and one for each day');
});

test('data older than the account keeps is not asked for', async () => {
  const { port, graph } = open(); fill(port, 72); port.settings.set('workersInvocationsAdaptive', { notOlderThan: 86_400 });
  assert.deepEqual(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(72)), 'requests').value, { state: 'unknown', reason: 'out_of_retention', lowerBound: null });
  assert.equal(port.requests.length, 1);
});

test('a dataset or field that is not available is unknown', async () => {
  const off = open(); off.port.settings.set('workersInvocationsAdaptive', { enabled: false });
  assert.equal(pick(await off.graph.read('cf.worker.invocations', 'alpha-api', span(1)), 'requests').value.state, 'unknown');
  const some = open(); fill(some.port, 1); some.port.settings.set('workersInvocationsAdaptive', { availableFields: ['sum_requests'] });
  const all = await some.graph.read('cf.worker.invocations', 'alpha-api', span(1));
  assert.deepEqual(pick(all, 'requests').value, { state: 'observed', value: 100 });
  assert.deepEqual(pick(all, 'errors').value, { state: 'unknown', reason: 'not_eligible', lowerBound: null });
});

test('a rate limit stops every read until it ends, and nothing is retried', async () => {
  for (const answer of [limited(60_000), ok({ data: null, errors: [{ message: 'x', extensions: { code: 'budget' } }] })]) {
    const { port, graph, rest, clock } = open(); fill(port, 2);
    port.fault = () => answer;
    assert.deepEqual(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(2)), 'requests').value, { state: 'unknown', reason: 'rate_limited', lowerBound: null });
    port.fault = () => null;
    await rest.backlog('alpha-jobs');
    assert.equal(port.requests.length, 1, 'the block also holds for REST');
    clock.advance(300_000);
    assert.equal(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(2)), 'requests').value.state, 'observed');
  }
});

test('our own ceiling refuses before the first row request', async () => {
  const { port, graph, budget } = open({ graphql: { requests: 3, perMs: 300_000 }, rest: { requests: 1, perMs: 300_000 }, maxRequestsPerRead: 24 });
  fill(port, 72); port.settings.set('workersInvocationsAdaptive', { maxDuration: 86_400 });
  assert.deepEqual(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(72)), 'requests').value, { state: 'unknown', reason: 'budget_exhausted', lowerBound: null });
  assert.equal(port.requests.length, 1); assert.equal(budget.usage().sent, 1);
});

test('a failure in the middle keeps what was read as a lower bound', async () => {
  const { port, graph } = open(); fill(port, 48); port.settings.set('workersInvocationsAdaptive', { maxDuration: 86_400 });
  port.fault = () => (port.requests.length === 3 ? 'drop' : null);
  assert.deepEqual(pick(await graph.read('cf.worker.invocations', 'alpha-api', span(48)), 'requests').value, { state: 'unknown', reason: 'transport_failed', lowerBound: 2_400 });
});

test('rows of another resource, malformed rows and duplicates spoil the answer', async () => {
  const cases: [string, unknown][] = [
    ['foreign_rows', { dimensions: { datetimeHour: toUtc(END - HOUR), scriptName: 'other', status: 'success' }, ...invocation(1) }],
    ['malformed', { dimensions: { datetimeHour: 'yesterday', scriptName: 'api', status: 'success' }, ...invocation(1) }],
    ['malformed', { dimensions: { datetimeHour: toUtc(END), scriptName: 'api', status: 'success' }, ...invocation(1) }],
    ['malformed', { dimensions: { datetimeHour: toUtc(END - HOUR), scriptName: 'api', status: 'success' }, sum: { requests: '5' } }],
    ['malformed', null],
  ];
  for (const [reason, row] of cases) {
    const { port, graph } = open();
    port.fault = () => (port.requests.length === 2 ? ok({ data: { viewer: { accounts: [{ rows: [row] }] } } }) : null);
    const { value } = pick(await graph.read('cf.worker.invocations', 'alpha-api', span(1)), 'requests');
    assert.equal(value.state === 'unknown' && value.reason, row === null ? 'foreign_rows' : reason);
  }
  const twice = open(); fill(twice.port, 1); fill(twice.port, 1);
  assert.deepEqual(pick(await twice.graph.read('cf.worker.invocations', 'alpha-api', span(1)), 'requests').value, { state: 'unknown', reason: 'malformed', lowerBound: 100 });
  const many = open(); many.port.fault = () => (many.port.requests.length === 2 ? ok({ data: { viewer: { accounts: [{ rows: [] }, { rows: [] }] } } }) : null);
  const { value } = pick(await many.graph.read('cf.worker.invocations', 'alpha-api', span(1)), 'requests');
  assert.equal(value.state === 'unknown' && value.reason, 'malformed');
});

test('scope comes from the host: aliases outside it, wrong kinds and ended sessions are refused alike', async () => {
  const { graph, rest, host, port } = open();
  for (const alias of ['beta-api', 'nothing', A, 'alpha-jobs']) await assert.rejects(graph.read('cf.worker.invocations', alias, span(1)), refuses('SCOPE_DENIED'));
  await assert.rejects(graph.read('cf.worker.delete', 'alpha-api', span(1)), refuses('TEMPLATE_UNKNOWN'));
  host.live = false;
  await assert.rejects(rest.backlog('alpha-jobs'), refuses('SCOPE_REVOKED'));
  assert.equal(port.requests.length, 0);
});

test('a session that ends during a read stops it', async () => {
  const { graph, host, port } = open(); fill(port, 2);
  port.fault = () => { host.live = false; return null; };
  await assert.rejects(graph.read('cf.worker.invocations', 'alpha-api', span(2)), refuses('SCOPE_REVOKED'));
  assert.equal(port.requests.length, 1);
});

test('malformed grants are refused', () => {
  const [account, zone, site, worker] = alpha as [typeof alpha[0], typeof alpha[0], typeof alpha[0], typeof alpha[0]];
  for (const bad of [
    [{ ...account!, tag: 'x' }], [account!, account!], [account!, { ...account!, alias: 'again' }], [account!, { ...worker!, account: 'missing' }], [account!, { ...worker!, tag: 'a"b' }],
    [account!, { ...worker!, alias: 'x-api' }, { ...worker!, alias: 'y-api' }], [account!, zone!, { ...site!, zone: 'alpha-account' }], [account!, { ...worker!, zone: 'alpha-zone' }], [account!, { ...worker!, buildTag: 'x' }], [{ ...account!, alias: `a-${account!.tag}`, account: `a-${account!.tag}` }],
  ]) assert.throws(() => new Scope(session(bad)), refuses('SCOPE_INVALID'));
});

test('windows must be aligned, in the past and not empty', async () => {
  const { graph } = open();
  for (const w of [{ from: 'x', to: 'y' }, span(0), { from: toUtc(END), to: toUtc(END - HOUR) }, span(1, END + 5 * HOUR), { from: toUtc(END - HOUR + 1), to: toUtc(END) }, span(24 * 40)]) await assert.rejects(graph.read('cf.worker.invocations', 'alpha-api', w), refuses('WINDOW_INVALID'));
});

test('every query is a read, has a scope filter and holds no value', () => {
  for (const t of GRAPH_TEMPLATES) {
    const text = queryText(t);
    assert.match(text, /^query cf_\w+\(/); assert.match(text, /Tag: \$scope/); assert.match(text, /datetime_geq: \$from, datetime_lt: \$to/);
    assert.doesNotMatch(text, /mutation|subscription/); assert.match(t.documentation, /^https:\/\/developers\.cloudflare\.com\//);
  }
});

test('AI Gateway usage without a price is not free', async () => {
  const { port, graph } = open();
  const add = (h: number, count: number, cost: number) => port.add('aiGatewayRequestsAdaptiveGroups', A, END - h * HOUR, { gateway: 'agents' }, { count, sum: { cost } });
  add(1, 10, 0.25); add(2, 4, 0);
  const cost = pick(await graph.read('cf.ai_gateway.usage', 'alpha-models', span(2)), 'estimated_cost');
  assert.deepEqual(cost.value, { state: 'unknown', reason: 'cost_not_available', lowerBound: 250_000 });
  assert.ok(cost.caveats.includes('COST_IS_AN_ESTIMATE_NOT_A_BILL'));
  assert.deepEqual(pick(await graph.read('cf.ai_gateway.usage', 'alpha-models', span(1)), 'estimated_cost').value, { state: 'observed', value: 250_000 });
});

test('queue delivery failures and the backlog of now', async () => {
  const { port, graph, rest } = open(); const queue = tagOf(alpha, 'alpha-jobs');
  for (const [outcome, count] of [['success', 50], ['dlq', 3]] as const) port.add('queueMessageOperationsAdaptiveGroups', A, END - HOUR, { queueId: queue, outcome, actionType: 'DeleteMessage' }, { count });
  port.add('queueMessageOperationsAdaptiveGroups', A, END - HOUR, { queueId: queue, outcome: '', actionType: 'WriteMessage' }, { count: 999 });
  const all = await graph.read('cf.queue.delivery', 'alpha-jobs', span(1));
  assert.deepEqual(pick(all, 'messages').value, { state: 'observed', value: 53 });
  assert.deepEqual(pick(all, 'messages', { outcome: 'dlq' }).value, { state: 'observed', value: 3 });
  assert.deepEqual(pick(all, 'messages', { outcome: 'fail' }).value, { state: 'unknown', reason: 'no_rows', lowerBound: null });
  let result: unknown = { backlog_count: 7, backlog_bytes: 700, oldest_message_timestamp_ms: NOW - 90_000 };
  port.rest.set(`GET /client/v4/accounts/${A}/queues/${queue}/metrics`, () => result);
  assert.deepEqual(pick(await rest.backlog('alpha-jobs'), 'oldest_message_age').value, { state: 'observed', value: 90_000 });
  result = { backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: 0 };
  const empty = await rest.backlog('alpha-jobs');
  assert.deepEqual(pick(empty, 'backlog_messages').value, { state: 'observed', value: 0 }); assert.deepEqual(pick(empty, 'oldest_message_age').value, { state: 'unknown', reason: 'not_applicable', lowerBound: null });
  result = {}; assert.deepEqual(pick(await rest.backlog('alpha-jobs'), 'backlog_messages').value, { state: 'unknown', reason: 'malformed', lowerBound: null });
});

test('builds are counted by outcome, once, and keep neither author nor message', async () => {
  const { port, rest } = open(); const tag = alpha.find((g) => g.alias === 'alpha-api')?.buildTag;
  const list = [build(1, END - 1_000, null), build(2, END - 2 * HOUR, 'success'), build(3, END - 3 * HOUR, 'failure'), build(4, END - 3 * HOUR, 'cancelled'), build(5, END - 30 * HOUR, 'success')];
  port.rest.set(`GET /client/v4/accounts/${A}/builds/workers/${tag}/builds`, () => list);
  const { runs, observations } = await rest.builds('alpha-api', span(24));
  assert.deepEqual(runs.map((r) => r.outcome), ['success', 'failure', 'canceled']); assert.equal(runs[0]?.durationMs, 60_000);
  assert.deepEqual(pick(observations, 'builds', { outcome: 'failure' }).value, { state: 'observed', value: 1 }); assert.deepEqual(observations[0]?.caveats, ['BUILDS_STILL_RUNNING']);
  assert.doesNotMatch(JSON.stringify([runs, observations]), /private text|example\.invalid/);
  const { observations: denied } = await open(undefined, alpha.map(({ buildTag: _, ...g }) => g)).rest.builds('alpha-api', span(24));
  assert.deepEqual(denied[0]?.value, { state: 'unknown', reason: 'not_eligible', lowerBound: null });
});

test('only a window with one version from start to end says something about that version', async () => {
  const { port, rest } = open(); const path = `GET /client/v4/accounts/${A}/workers/scripts/api/deployments`;
  let list = [deployment(3, END - 2 * HOUR, [['c', 100]]), deployment(2, END - 10 * HOUR, [['c', 10], ['b', 90]]), deployment(1, END - 90 * HOUR, [['b', 100], ['c', 0]])];
  port.rest.set(path, () => ({ deployments: list }));
  const { history } = await rest.deployments('alpha-api', span(80));
  const bind = (from: number, to: number) => bindVersion({ from: toUtc(END - from * HOUR), to: toUtc(END - to * HOUR) }, history);
  const old = bind(80, 12); const live = bind(2, 0);
  assert.ok(old.state === 'bound' && live.state === 'bound' && old.ref !== live.ref);
  assert.deepEqual(bind(9, 3), { state: 'unbound', reason: 'split_traffic' }); assert.deepEqual(bind(12, 0), { state: 'unbound', reason: 'mixed_versions' });
  assert.equal(validatesCurrent(span(2), history), true);
  assert.equal(validatesCurrent({ from: toUtc(END - 80 * HOUR), to: toUtc(END - 12 * HOUR) }, history), false, 'a stale run never validates the current version');
  // The same version again after a rollback: evidence from its first time is not about now.
  list = [deployment(4, END - HOUR, [['b', 100]]), ...list];
  const again = (await rest.deployments('alpha-api', span(80))).history;
  assert.equal(validatesCurrent({ from: toUtc(END - 80 * HOUR), to: toUtc(END - 12 * HOUR) }, again), false);
});

test('a deployment during the read, or a short history, leaves the version unknown', async () => {
  const { port, rest } = open(); let n = 0;
  port.rest.set(`GET /client/v4/accounts/${A}/workers/scripts/api/deployments`, () => { n += 1; return { deployments: [...(n > 1 ? [deployment(2, END - HOUR, [['b', 100]])] : []), deployment(1, END - 9 * HOUR, [['a', 100]])] }; });
  const { history, observations } = await rest.deployments('alpha-api', span(4));
  assert.deepEqual(history, { state: 'unknown', reason: 'unsettled' }); assert.equal(observations[0]?.value.state, 'unknown');
  const young = (await rest.deployments('alpha-api', span(20))).history as Extract<ReleaseHistory, { state: 'read' }>;
  assert.equal(young.complete, false); assert.deepEqual(bindVersion(span(20), young), { state: 'unbound', reason: 'history_unknown' });
});

test('no log errors is a zero only when other events were stored', async () => {
  const { port, rest } = open(); let all = 40; let errors: number | null = null; let interval = 1;
  const answer = (n: number | null) => ({ calculations: [{ alias: 'n', aggregates: n === null ? [] : [{ value: n, count: n, sampleInterval: interval }] }], statistics: {} });
  port.rest.set(`POST /client/v4/accounts/${A}/workers/observability/telemetry/query`, (r) => answer(JSON.stringify(r.body).includes('metadata.error') ? errors : all || null));
  const value = async () => pick(await rest.logErrors('alpha-api', span(2)), 'error_events').value;
  assert.deepEqual(await value(), { state: 'observed', value: 0 });
  interval = 20; assert.deepEqual(await value(), { state: 'unknown', reason: 'no_rows', lowerBound: null }, 'one in twenty events was kept, so an error can be missing');
  interval = 1; all = 0; assert.deepEqual(await value(), { state: 'unknown', reason: 'no_rows', lowerBound: null }, 'logs may be off');
  all = 40; errors = 5; assert.deepEqual(await value(), { state: 'observed', value: 5 });
  for (const r of port.requests) assert.equal((r.body as { dry?: boolean }).dry, true);
  assert.equal((await rest.traces('alpha-api', span(2))).length, 2);
});

test('a bill stays with the account, and shared cost is never given to a resource silently', async () => {
  const { port, rest, clock } = open(); const zone = tagOf(alpha, 'alpha-zone'); clock.advance(3 * 24 * HOUR);
  const days = Array.from({ length: 9 }, (_, i) => toUtc(Date.parse('2026-12-11T00:00:00.000Z') + i * 24 * HOUR).slice(0, 10));
  const list = days.flatMap((day, i) => [charge(A, day, 'Workers Requests', i === 8 ? 9 : 2), charge(A, day, 'Argo', 1, zone)]);
  port.rest.set(`GET /client/v4/accounts/${A}/billable-usage`, () => list);
  const window = { from: '2026-12-11T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' };
  const { bill, observations } = await rest.billing('alpha-account', window);
  assert.deepEqual(pick(observations, 'billed_cost').value, { state: 'observed', value: 34_000_000 });
  assert.deepEqual(observations[0]?.attribution, { state: 'shared', across: 'alpha-account' });
  const plain = attribute(bill);
  assert.deepEqual(plain, { state: 'complete', totalMicros: 34_000_000, direct: [{ zone: 'alpha-zone', costMicros: 9_000_000 }], shared: [{ service: 'Workers Requests', costMicros: 25_000_000 }], outsideMicros: 0, rejected: [], allocated: [] });
  const rule = { service: 'Workers Requests', resource: 'alpha-api', share: 0.6, approvedBy: 'human:owner-1' };
  const split = attribute(bill, [rule]);
  assert.deepEqual(split.allocated.map((x) => x.costMicros), [15_000_000]); assert.deepEqual(split.shared.map((x) => x.costMicros), [10_000_000]);
  for (const [reason, bad] of [['NOT_APPROVED', [{ ...rule, approvedBy: 'agent:me' }]], ['SHARES_INVALID', [rule, { ...rule, resource: 'x', share: 0.5 }]], ['SHARES_INVALID', [{ ...rule, share: -1 }]], ['NO_SUCH_COST', [{ ...rule, service: 'R2' }]]] as const) assert.deepEqual(attribute(bill, bad), { ...plain, rejected: [{ service: bad[0].service, reason }] });
  const check = costAnomalies(bill);
  assert.ok(check.state === 'checked'); assert.deepEqual(check.anomalies.map((x) => [x.service, x.ratio]), [['Workers Requests', 4.5]]);
  assert.doesNotMatch(JSON.stringify([bill, observations]), new RegExp(`${A}|${zone}|private name`));
});

test('an incomplete or unreadable bill has no total and no anomalies', async () => {
  const window = { from: '2026-12-11T00:00:00.000Z', to: '2026-12-13T00:00:00.000Z' };
  for (const [list, reason] of [[[charge(A, '2026-12-11', 'R2', 1)], 'gaps'], [[], 'no_rows'], [[charge('0'.repeat(32), '2026-12-11', 'R2', 1)], 'foreign_rows'], [[{ ...charge(A, '2026-12-11', 'R2', 1), BilledCost: null }], 'malformed'], [[{ ...charge(A, '2026-12-11', 'R2', 1), BillingCurrency: 'EUR' }], 'cost_not_available']] as const) {
    const { port, rest } = open(); port.rest.set(`GET /client/v4/accounts/${A}/billable-usage`, () => list);
    const { bill, observations } = await rest.billing('alpha-account', window);
    assert.equal(observations[0]?.value.state === 'unknown' && observations[0].value.reason, reason);
    assert.equal(attribute(bill).totalMicros, null); assert.equal(costAnomalies(bill).state, 'unknown');
  }
  const { rest } = open(); assert.equal((await rest.billing('alpha-account', window)).bill.state, 'unknown');
});

test('small guards: a disabled dataset, an incomplete history, zero events, late billing, short baselines, a sliding budget', async () => {
  const off = open(); fill(off.port, 1); off.port.settings.set('workersInvocationsAdaptive', { enabled: false });
  assert.deepEqual(pick(await off.graph.read('cf.worker.invocations', 'alpha-api', span(1)), 'requests').value, { state: 'unknown', reason: 'not_eligible', lowerBound: null });
  assert.equal(off.port.requests.length, 1);

  const partial: ReleaseHistory = { state: 'read', complete: false, deployments: [{ at: toUtc(END - 9 * HOUR), versions: [{ ref: 'ver_a', percentage: 100 }] }] };
  assert.deepEqual(bindVersion(span(1), partial), { state: 'unbound', reason: 'history_unknown' });

  const logs = open();
  logs.port.rest.set(`POST /client/v4/accounts/${A}/workers/observability/telemetry/query`, (r) => ({ calculations: [{ alias: 'n', aggregates: JSON.stringify(r.body).includes('metadata.error') ? [] : [{ value: 0, count: 0, sampleInterval: 1 }] }] }));
  assert.equal(pick(await logs.rest.logErrors('alpha-api', span(1)), 'error_events').value.state, 'unknown');

  const late = open(); late.port.rest.set(`GET /client/v4/accounts/${A}/billable-usage`, () => [charge(A, '2026-12-19', 'R2', 1)]);
  const { bill, observations } = await late.rest.billing('alpha-account', { from: '2026-12-19T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' });
  assert.deepEqual(observations[0]?.value, { state: 'unknown', reason: 'unsettled', lowerBound: 1_000_000 }); assert.equal(attribute(bill).state, 'partial');

  const charges = [1, 2, 3].map((d) => ({ day: `2026-12-0${d}`, service: 'R2', costMicros: d === 3 ? 90_000_000 : 1, currency: 'USD', zone: null, outside: false, quantity: 1, unit: 'x' }));
  assert.deepEqual(costAnomalies({ state: 'read', complete: true, charges }), { state: 'checked', anomalies: [], skipped: [{ service: 'R2', reason: 'TOO_FEW_DAYS' }] });

  const clock = new ManualClock(NOW); const budget = new QueryBudget(clock, { graphql: { requests: 1, perMs: 1_000 }, rest: { requests: 1, perMs: 1_000 }, maxRequestsPerRead: 1 });
  assert.deepEqual([budget.take('rest'), budget.take('rest')], [true, false]); clock.advance(1_000); assert.equal(budget.take('rest'), true);
});

test('a service that gives smaller pages than asked for, or ignores pages, changes no count', async () => {
  const builds = Array.from({ length: 60 }, (_, i) => build(i, END - (i + 1) * 60_000, 'success')); const deployments = Array.from({ length: 60 }, (_, i) => deployment(i, END - (i + 1) * 60_000, [[`v${i}`, 100]]));
  for (const cap of [25, 7, 1_000]) {
    const { port, rest } = open(); const part = (r: { query: Record<string, string> }, all: unknown[]) => (cap === 1_000 ? all : all.slice((Number(r.query['page']) - 1) * cap, Number(r.query['page']) * cap));
    port.rest.set(`GET /client/v4/accounts/${A}/builds/workers/${alpha.find((g) => g.alias === 'alpha-api')?.buildTag}/builds`, (r) => part(r, builds)); port.rest.set(`GET /client/v4/accounts/${A}/workers/scripts/api/deployments`, (r) => ({ deployments: part(r, deployments) }));
    const b = await rest.builds('alpha-api', span(3)); assert.deepEqual(b.observations.find((o) => o.labels['outcome'] === 'success')?.value, { state: 'observed', value: 60 }, `builds, pages of ${cap}`);
    const d = await rest.deployments('alpha-api', span(3)); assert.deepEqual(d.observations[0]?.value, { state: 'observed', value: 60 }, `deployments, pages of ${cap}`); assert.equal(d.history.state === 'read' && d.history.deployments.length, 60);
  }
});
test('a list that never ends is unknown and not a count', async () => {
  const { port, rest } = open(); port.rest.set(`GET /client/v4/accounts/${A}/workers/scripts/api/deployments`, (r) => { const n = Number(r.query['page']); return { deployments: [deployment(n, END - n * 60_000, [[`v${n}`, 100]])] }; });
  const d = await rest.deployments('alpha-api', span(3)); assert.deepEqual(d.observations[0]?.value, { state: 'unknown', reason: 'gaps', lowerBound: 20 }); assert.equal(d.history.state, 'unknown');
});

test('distinct deployment occurrences with identical traffic at one instant remain ambiguous', async () => {
  const { port, rest } = open();
  const first = deployment(31, END - 4 * HOUR, [['a', 100]]);
  const sameTraffic = deployment(32, END - 4 * HOUR, [['a', 100]]);
  const path = `GET /client/v4/accounts/${A}/workers/scripts/api/deployments`;
  for (const list of [[first, sameTraffic], [sameTraffic, first]]) {
    port.rest.set(path, () => ({ deployments: list }));
    const { history } = await rest.deployments('alpha-api', span(2));
    assert.deepEqual(history, { state: 'unknown', reason: 'inconsistent' });
  }
  port.rest.set(path, () => ({ deployments: [first, first] }));
  const { history } = await rest.deployments('alpha-api', span(2));
  assert.ok(history.state === 'read' && history.deployments.length === 1);
  assert.ok(!JSON.stringify(history).includes(String(first['id'])));
});
