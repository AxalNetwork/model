import assert from 'node:assert/strict';
import test from 'node:test';
import { json, type Account, type Fault } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, entriesOf, targetOf } from '../testing/world.ts';
import { JURISDICTIONS, type Item, type Jurisdiction } from '../architecture/types.ts';
import { RESOURCE_KINDS, type Connector, type ResourceKind } from '../index.ts';
import { readInventory, reconcile, staleSources, type Inventory } from './inventory.ts';

const whole = (w: ConnectorWorld, s: Parameters<ConnectorWorld['connect']>[0] = {}) => w.connect({ targets: (a) => [targetOf(a, 'main', 'alpha-read', '*')], ...s }).connector;
/** What the fixtures contain, taken from the fixtures and not through the connector. */
const oracle = (a: Account, names: readonly string[]): string[] => RESOURCE_KINDS.flatMap((k: ResourceKind) => entriesOf(a, k, names).map((e) => `main/${k}/${e.name}`)).sort();
const resources = (i: Inventory): string[] => i.nodes.filter((n) => n.kind !== 'account' && n.kind !== 'dns_record').map((n) => n.id).sort();

test('an inventory has every resource of the account once, and its size does not depend on the page size', async () => {
  const w = new ConnectorWorld({ extra: 12 });
  const all = w.alpha.workers.map((x) => String(x['id']));
  const full = await readInventory(whole(w));
  assert.deepEqual(resources(full), oracle(w.alpha, all));
  assert.deepEqual([full.gaps, full.conflicts, full.complete], [[], [], true]);
  for (const pageSize of [1, 7, 1000]) assert.equal((await readInventory(whole(w), { pageSize })).contentDigest, full.contentDigest, String(pageSize));
  assert.ok(full.sources.every((s) => s.receipts.length > 0));
  assert.deepEqual(staleSources(full, w.clock, 0), []);
  w.clock.advance(60_001);
  assert.equal(staleSources(full, w.clock, 60_000).length, full.sources.length);
  const edge = (from: string, type: string, to: string | null) => assert.ok(full.edges.some((e) => e.from === from && e.type === type && e.to === to), `${from} ${type} ${to}`);
  for (const [kind, name] of [['d1', 'api'], ['kv', 'api'], ['r2', 'api'], ['queue', 'api'], ['vectorize', 'api'], ['workflow', 'api'], ['durable_object', 'api_Room']]) edge('main/worker/api', 'binds', `main/${kind}/${name}`);
  edge('main/zone/shared.example', 'routes_to', 'main/worker/api'); edge('main/zone/alpha.example', 'serves', 'main/worker/api'); edge('main/queue/api', 'consumed_by', 'main/worker/api'); edge('main/queue/api', 'dead_letters_to', 'main/queue/only-alpha');
  edge('main/durable_object/api_Room', 'implemented_by', 'main/worker/api'); edge('main/container/api', 'implemented_by', 'main/durable_object/api_Room');
});

test('100 generated scopes over two accounts recover every authorized resource once and nothing else', async (t) => {
  let checked = 0;
  let requests = 0;
  for (let i = 0; i < 100; i += 1) {
    const w = new ConnectorWorld({ extra: i % 4 });
    const beta = i % 2 === 1;
    const account = beta ? w.beta : w.alpha;
    const all = account.workers.map((x) => String(x['id']));
    // Every combination of names comes up: the bits of the case number pick them.
    const names = all.filter((_, n) => ((i >> 1) + 1) >> (n % 5) & 1);
    const { connector } = w.connect({ project: beta ? 'project-b' : 'project-a', targets: () => [targetOf(account, 'main', beta ? 'beta-read' : 'alpha-read', names)] });
    const inventory = await readInventory(connector, { pageSize: 1 + (i % 9) });
    assert.deepEqual(resources(inventory), oracle(account, names), `case ${i}`);
    const text = JSON.stringify(inventory);
    for (const other of all.filter((n) => !names.includes(n) && n.length > 3)) assert.ok(!text.includes(other), `case ${i} names ${other}`);
    assert.ok(!text.includes((beta ? w.alpha : w.beta).id) && !text.includes(account.id));
    assert.deepEqual(w.mock.writes, []);
    checked += resources(inventory).length;
    requests += w.mock.sent.length;
  }
  assert.ok(checked > 1000);
  t.diagnostic(JSON.stringify({ cases: 100, authorizedResourcesRecoveredOnce: checked, unauthorizedResources: 0, writes: 0, providerRequests: requests }));
});

test('what cannot be read is a gap, and not an empty list', async () => {
  const w = new ConnectorWorld();
  const connector = whole(w, { operations: ['workers.list', 'd1.list', 'kv.list', 'workers.settings.get'] });
  w.mock.fault = ((r) => ('path' in r && r.path.endsWith('/d1/database') ? json({ success: false, errors: [{ code: 1 }] }, 500) : undefined)) as Fault;
  const i = await readInventory(connector);
  assert.equal(i.complete, false);
  assert.ok(i.gaps.some((g) => g.operation === 'd1.list' && g.code === 'PROVIDER_UNAVAILABLE'));
  assert.ok(i.gaps.some((g) => g.operation === 'queues.list' && g.code === 'NOT_DISCOVERED'));
  assert.deepEqual(i.conflicts, [], 'a binding to an unread kind is no conflict');
  const r = reconcile([{ target: 'main', kind: 'worker', name: 'api' }, { target: 'main', kind: 'worker', name: 'gone' }, { target: 'main', kind: 'd1', name: 'api' }], i);
  assert.deepEqual(r, { present: ['main/worker/api'], missing: ['main/worker/gone'], unavailable: ['main/d1/api'], unexpected: ['main/worker/only-alpha', 'main/worker/web'] });
});

test('a missing resource, a broken reference and a duplicate are conflicts', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect({ targets: (a) => { const t = targetOf(a, 'main', 'alpha-read', ['api', 'web']); (t.resources.r2 as object[]).push({ name: 'deleted', id: 'deleted' }); return [t]; } });
  const drop = w.alpha.vectorize.findIndex((v) => v['name'] === 'web');
  w.alpha.vectorize.splice(drop, 1);
  w.alpha.workers.push(structuredClone(w.alpha.workers[0]!));
  const i = await readInventory(connector);
  assert.deepEqual(i.conflicts.map((c) => [c.code, c.node]), [['DUPLICATE', 'main/worker/api'], ['MISSING_FROM_PROVIDER', 'main/r2/deleted'], ['MISSING_FROM_PROVIDER', 'main/vectorize/web'], ['DANGLING_REFERENCE', 'main/worker/web']].sort((a, b) => (`${a[1]} ${a[0]}` < `${b[1]} ${b[0]}` ? -1 : 1)));
});

test('an inventory stops when its authority ends', async () => {
  const w = new ConnectorWorld();
  const { connector, grant } = w.connect();
  let n = 0;
  w.mock.fault = () => { n += 1; if (n === 3) w.security.revoke({ type: 'grant', id: grant.id }); return undefined; };
  const i = await readInventory(connector);
  assert.equal(w.mock.sent.length, 3);
  assert.ok(!i.complete && i.gaps.some((g) => g.code === 'AUTHORITY_ENDED'));
});

test('an edge says whether its resource was read, belongs to somebody else, or is only named in the settings', async () => {
  const w = new ConnectorWorld(); const states = (i: Inventory) => Object.fromEntries(i.edges.filter((e) => e.from === 'main/worker/api' && e.type === 'binds').map((e) => [e.label, [e.state, e.to === null]]));
  const { FILES, ...others } = states(await readInventory(whole(w))); assert.ok(Object.values(others).every(([state, open]) => state === 'resolved' && open === false)); assert.deepEqual(FILES, ['configured', false], 'only the default jurisdiction was read');
  const unread = states(await readInventory(whole(w, { operations: ['workers.list', 'workers.settings.get'] }))); assert.deepEqual(unread['DB'], ['configured', true]); assert.deepEqual(unread['FILES'], ['configured', true]);
  const narrow = states(await readInventory(w.connect({ targets: (a) => [targetOf(a, 'main', 'alpha-read', ['api'])] }).connector)); assert.deepEqual(narrow['OTHER'], ['outside', true]); assert.deepEqual(narrow['DB'], ['resolved', false]);
});

test('a page that comes a second time ends the read as a gap', async () => {
  const w = new ConnectorWorld(); const inner = whole(w); let asked = 0;
  const loop: Connector = { ...inner, targets: () => inner.targets(), discover: () => inner.discover(), async invoke(id, input, options) { const a = await inner.invoke(id, id === 'kv.list' ? { target: 'main', pageSize: 1 } : input, options); if (id === 'kv.list') asked += 1; assert.ok(asked < 5); return a; } };
  const i = await readInventory(loop); assert.deepEqual(i.gaps.map((g) => [g.operation, g.code]), [['kv.list', 'RESPONSE_MALFORMED']]); assert.equal(asked, 2); assert.equal(i.complete, false); assert.ok(!i.nodes.some((n) => n.kind === 'kv'));
});

test('a bucket binding without a jurisdiction is certain only when every jurisdiction was read and one bucket has the name', async () => {
  const read = async (places: Jurisdiction[], fault = false) => {
    const w = new ConnectorWorld(); (w.alpha.settings['web']!['bindings'] as object[]).push({ type: 'r2_bucket', name: 'EU', bucket_name: 'api', jurisdiction: 'eu' }, { type: 'r2_bucket', name: 'GONE', bucket_name: 'deleted' });
    if (fault) w.mock.fault = (r) => ('headers' in r && r.headers?.['cf-r2-jurisdiction'] === 'us' ? json({ success: false, errors: [] }, 500) : undefined);
    const i = await readInventory(whole(w, { targets: (a) => [{ ...targetOf(a, 'main', 'alpha-read', '*'), r2Jurisdictions: places }] }));
    return { i, at: (worker: string, label: string) => i.edges.filter((e) => e.from === `main/worker/${worker}` && e.label === label).map((e) => [e.to, e.state])[0] };
  };
  const all = await read([...JURISDICTIONS]);
  assert.deepEqual([all.at('api', 'FILES'), all.at('web', 'FILES'), all.at('web', 'EU'), all.at('web', 'GONE')], [[null, 'configured'], ['main/r2/web', 'resolved'], ['main/r2/eu:api', 'resolved'], undefined], 'two buckets are called api');
  assert.deepEqual(all.i.conflicts.map((c) => [c.code, c.node]), [['DANGLING_REFERENCE', 'main/worker/web']]); assert.equal(all.i.complete, true);
  for (const part of [await read(['default', 'eu']), await read([...JURISDICTIONS], true)]) { assert.deepEqual([part.at('web', 'FILES'), part.at('web', 'EU'), part.at('web', 'GONE')], [['main/r2/web', 'configured'], ['main/r2/eu:api', 'resolved'], [null, 'configured']]); assert.deepEqual(part.i.conflicts, []); }
});

test('an overlapping page leaves the entire list unread', async () => {
  const w = new ConnectorWorld({ extra: 6 });
  const connector = whole(w);
  const invoke = connector.invoke.bind(connector);
  let page = 0;
  let previous: Item | undefined;
  const snapshot = await readInventory({ ...connector, invoke: async (operation, input, options) => {
    const result = await invoke(operation, input, options);
    if (!result.ok || operation !== 'kv.list') return result;
    page += 1;
    if (page === 1) previous = result.data.items[0];
    if (page === 2) {
      assert.ok(previous && result.data.items.length > 0);
      result.data.items[0] = previous;
    }
    return result;
  } }, { pageSize: 2 });
  assert.ok(page >= 2);
  assert.equal(snapshot.sources.some((s) => s.operation === 'kv.list'), false);
  assert.equal(snapshot.nodes.some((n) => n.kind === 'kv'), false);
  assert.ok(snapshot.gaps.some((g) => g.operation === 'kv.list' && g.code === 'RESPONSE_MALFORMED'));
});

test('intent outside the authorized names or bucket jurisdiction remains unavailable', async () => {
  const w = new ConnectorWorld();
  const i = await readInventory(w.connect({ targets: (a) => [targetOf(a, 'main', 'alpha-read', ['api'])] }).connector);
  const planned = reconcile([
    { target: 'main', kind: 'kv', name: 'outside' },
    { target: 'main', kind: 'r2', name: 'api', jurisdiction: 'eu' },
  ], i);
  assert.deepEqual(planned, { present: [], missing: [], unavailable: ['main/kv/outside', 'main/r2/eu:api'], unexpected: ['main/kv/api'] });
});
