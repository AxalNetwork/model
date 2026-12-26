import assert from 'node:assert/strict';
import test from 'node:test';
import { json, type Account, type Fault } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, entriesOf, targetOf } from '../testing/world.ts';
import { RESOURCE_KINDS, type ResourceKind } from '../index.ts';
import { withJurisdictions, type BucketStore, type JurisdictionFault } from '../testing/jurisdictions.ts';
import { R2_JURISDICTIONS, readInventory, reconcile, staleSources, type Inventory, type R2Jurisdiction } from './inventory.ts';

const whole = (w: ConnectorWorld, s: Parameters<ConnectorWorld['connect']>[0] = {}) => w.connect({ targets: (a) => [targetOf(a, 'main', 'alpha-read', '*')], ...s }).connector;
/** What the fixtures contain, taken from the fixtures and not through the connector. */
const oracle = (a: Account, names: readonly string[]): string[] => RESOURCE_KINDS.flatMap((k: ResourceKind) => entriesOf(a, k, names).map((e) => `main/${k}/${k === 'r2' ? 'default/' : ''}${e.name}`)).sort();
/** What no read allows: R2 outside the default jurisdiction. */
const CLOSED = R2_JURISDICTIONS.slice(1).map((about) => ({ operation: 'r2.list', target: 'main', about, code: 'NOT_AUTHORIZED' })).sort((a, b) => (a.about < b.about ? -1 : 1));
const resources = (i: Inventory): string[] => i.nodes.filter((n) => n.kind !== 'account' && n.kind !== 'dns_record').map((n) => n.id).sort();

test('an inventory has every resource of the account once, and its size does not depend on the page size', async () => {
  const w = new ConnectorWorld({ extra: 12 });
  const all = w.alpha.workers.map((x) => String(x['id']));
  const full = await readInventory(whole(w));
  assert.deepEqual(resources(full), oracle(w.alpha, all));
  assert.deepEqual([full.gaps, full.conflicts, full.complete], [CLOSED, [], false], 'buckets can exist where nobody looked');
  for (const pageSize of [1, 7, 1000]) assert.equal((await readInventory(whole(w), { pageSize })).contentDigest, full.contentDigest, String(pageSize));
  assert.ok(full.sources.every((s) => s.receipts.length > 0));
  assert.deepEqual(staleSources(full, w.clock, 0), []);
  w.clock.advance(60_001);
  assert.equal(staleSources(full, w.clock, 60_000).length, full.sources.length);
  const edge = (from: string, type: string, to: string | null) => assert.ok(full.edges.some((e) => e.from === from && e.type === type && e.to === to), `${from} ${type} ${to}`);
  for (const [kind, name] of [['d1', 'api'], ['kv', 'api'], ['r2', 'default/api'], ['queue', 'api'], ['vectorize', 'api'], ['workflow', 'api'], ['durable_object', 'api_Room']]) edge('main/worker/api', 'binds', `main/${kind}/${name}`);
  edge('main/zone/shared.example', 'routes_to', 'main/worker/api'); edge('main/zone/alpha.example', 'serves', 'main/worker/api'); edge('main/queue/api', 'consumed_by', 'main/worker/api'); edge('main/queue/api', 'dead_letters_to', 'main/queue/only-alpha');
  edge('main/durable_object/api_Room', 'implemented_by', 'main/worker/api'); edge('main/container/api', 'implemented_by', 'main/durable_object/api_Room');
});

test('100 generated scopes over two accounts recover every authorized resource once and nothing else', async () => {
  let checked = 0;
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
  }
  assert.ok(checked > 1000);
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
  const { connector } = w.connect({ targets: (a) => { const t = targetOf(a, 'main', 'alpha-read', ['api', 'web']); (t.resources.r2 as object[]).push({ name: 'deleted', id: 'deleted' }); (t.resources.kv as object[]).push({ name: 'deleted', id: 'deleted' }); return [t]; } });
  const drop = w.alpha.vectorize.findIndex((v) => v['name'] === 'web');
  w.alpha.vectorize.splice(drop, 1);
  w.alpha.workers.push(structuredClone(w.alpha.workers[0]!));
  const i = await readInventory(connector);
  assert.deepEqual(i.conflicts.map((c) => [c.code, c.node]), [['DUPLICATE', 'main/worker/api'], ['MISSING_FROM_PROVIDER', 'main/kv/deleted'], ['MISSING_FROM_PROVIDER', 'main/vectorize/web'], ['DANGLING_REFERENCE', 'main/worker/web']].sort((a, b) => (`${a[1]} ${a[0]}` < `${b[1]} ${b[0]}` ? -1 : 1)));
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

const five = (over: Partial<BucketStore> = {}): BucketStore => ({ default: ['api', 'only-alpha', 'web'], eu: ['api', 'reports'], us: [], fedramp: [], 'fedramp-high': [], ...over });
const store = (buckets: BucketStore, faults: Partial<Record<R2Jurisdiction, JurisdictionFault>> = {}, w = new ConnectorWorld()) => withJurisdictions(whole(w), buckets, faults);
const buckets = (i: Inventory): string[] => i.nodes.filter((n) => n.kind === 'r2').map((n) => n.name);
const gapsOf = (i: Inventory): (string | null)[][] => i.gaps.filter((g) => g.operation === 'r2.list').map((g) => [g.about, g.code]);
const every = { r2Jurisdictions: { main: R2_JURISDICTIONS } };

test('buckets with one name in two jurisdictions stay apart, and a binding to them is not guessed', async () => {
  const { connector, asked } = store(five()); const i = await readInventory(connector, every);
  assert.deepEqual(buckets(i), ['default/api', 'default/only-alpha', 'default/web', 'eu/api', 'eu/reports']);
  assert.deepEqual([i.gaps, i.complete], [[], true]); assert.deepEqual([...new Set(asked)].sort(), [...R2_JURISDICTIONS].sort());
  const bound = (from: string) => i.edges.filter((e) => e.from === from && e.label === 'FILES').map((e) => [e.to, e.state]);
  assert.deepEqual(bound('main/worker/api'), [[null, 'configured']], 'two buckets fit, and the settings do not say which');
  assert.deepEqual(bound('main/worker/web'), [['main/r2/default/web', 'resolved']]);
  assert.deepEqual(reconcile([{ target: 'main', kind: 'r2', name: 'eu/api' }, { target: 'main', kind: 'r2', name: 'eu/web' }], i).missing, ['main/r2/eu/web']);
});

test('only allowed jurisdictions are asked, and each other one is a gap', async () => {
  const { connector, asked } = store(five()); const i = await readInventory(connector, { r2Jurisdictions: { main: ['eu'] } });
  assert.deepEqual([...new Set(asked)], ['eu']); assert.deepEqual(buckets(i), ['eu/api', 'eu/reports']);
  assert.deepEqual(gapsOf(i), [['default', 'NOT_AUTHORIZED'], ['fedramp', 'NOT_AUTHORIZED'], ['fedramp-high', 'NOT_AUTHORIZED'], ['us', 'NOT_AUTHORIZED']]);
  assert.deepEqual(i.edges.filter((e) => e.from === 'main/worker/api' && e.label === 'FILES').map((e) => [e.to, e.state]), [['main/r2/eu/api', 'configured']], 'the only candidate, but not proven');
  assert.deepEqual(i.edges.filter((e) => e.from === 'main/worker/web' && e.label === 'FILES').map((e) => [e.to, e.state]), [[null, 'configured']]); assert.deepEqual(i.conflicts, []);
  const r = reconcile([{ target: 'main', kind: 'r2', name: 'eu/gone' }, { target: 'main', kind: 'r2', name: 'us/logs' }], i); assert.deepEqual([r.missing, r.unavailable], [['main/r2/eu/gone'], ['main/r2/us/logs']]);
});

test('a refused, late, broken or ignored jurisdiction never looks empty or like another one', async () => {
  for (const [fault, code] of [['PROVIDER_AUTH', 'PROVIDER_AUTH'], ['PROVIDER_UNAVAILABLE', 'PROVIDER_UNAVAILABLE'], ['FAILS_ON_PAGE_2', 'PROVIDER_UNAVAILABLE'], ['IGNORED', 'RESPONSE_DRIFT'], ['SAME_CURSOR', 'RESPONSE_MALFORMED']] as const) {
    const i = await readInventory(store(five({ eu: ['a', 'b', 'c'] }), { eu: fault }).connector, every);
    assert.deepEqual(gapsOf(i), [['eu', code]], fault); assert.deepEqual(buckets(i), ['default/api', 'default/only-alpha', 'default/web'], fault);
    assert.equal(i.complete, false); assert.ok(!i.sources.some((s) => s.about === 'eu'), fault);
    assert.deepEqual(reconcile([{ target: 'main', kind: 'r2', name: 'eu/a' }], i).unavailable, ['main/r2/eu/a'], fault);
  }
  const slow = store(five(), { eu: 'RATE_LIMITED' }); const i = await readInventory(slow.connector, every);
  assert.deepEqual(slow.asked.slice(-1), ['eu'], 'nothing is asked after a rate limit'); assert.deepEqual(gapsOf(i).map(([, code]) => code), Array(4).fill('RATE_LIMITED'));
});

test('a connector that cannot choose a jurisdiction reads the default one and says so for the others', async () => {
  const w = new ConnectorWorld(); const i = await readInventory(whole(w), every);
  assert.deepEqual(gapsOf(i).map(([, code]) => code), Array(4).fill('NOT_DISCOVERED')); assert.ok(buckets(i).every((n) => n.startsWith('default/')) && buckets(i).length > 0);
});

test('a bucket of the profile is missing only after every jurisdiction was read', async () => {
  const w = new ConnectorWorld(); const named = w.connect({ targets: (a) => { const t = targetOf(a, 'main', 'alpha-read', ['api']); (t.resources.r2 as object[]).push({ name: 'deleted', id: 'deleted' }); return [t]; } }).connector;
  const conflicts = async (r2: readonly R2Jurisdiction[]) => (await readInventory(withJurisdictions(named, five()).connector, { r2Jurisdictions: { main: r2 } })).conflicts.map((c) => [c.code, c.node]);
  assert.deepEqual(await conflicts(['default']), []); assert.deepEqual(await conflicts(R2_JURISDICTIONS), [['MISSING_FROM_PROVIDER', 'main/r2/deleted']]);
});

test('a binding that this graph cannot read is a gap with its type, and a type without a resource is not', async () => {
  const w = new ConnectorWorld(); const bindings = w.alpha.settings['api']!['bindings'] as object[];
  bindings.push({ type: 'hyperdrive', name: 'PG', id: 'a'.repeat(32) }, { type: 'pipelines', name: 'EVENTS', pipeline: 'p' }, { type: 'secrets_store_secret', name: 'SHARED', store_id: 's', secret_name: 'n' }, { type: 'brand_new', name: 'LATER' });
  const i = await readInventory(whole(w)); const gaps = i.gaps.filter((g) => g.code === 'UNSUPPORTED_BINDING').map((g) => g.about);
  assert.deepEqual(gaps, ['api/EVENTS', 'api/LATER', 'api/PG', 'api/SHARED']); assert.equal(i.complete, false);
  assert.deepEqual(i.edges.filter((e) => e.state === 'configured' && e.to === null).map((e) => e.label), ['EVENTS (pipelines)', 'LATER (unknown type)', 'PG (hyperdrive)', 'SHARED (secrets_store_secret)']);
  assert.ok(!JSON.stringify(i).includes('a'.repeat(32)) && !i.gaps.some((g) => /MODE|API_KEY|LIMIT/.test(String(g.about))));
});

test('a binding to a kind that was not read stays visible as configured, and one of another project as outside', async () => {
  const w = new ConnectorWorld(); const i = await readInventory(whole(w, { operations: ['workers.list', 'workers.settings.get'] }));
  const of = (label: string) => i.edges.find((e) => e.from === 'main/worker/api' && e.label === label); assert.deepEqual([of('DB')?.to, of('DB')?.state], [null, 'configured']);
  const narrow = await readInventory(w.connect({ targets: (a) => [targetOf(a, 'main', 'alpha-read', ['api'])] }).connector); assert.ok(narrow.edges.some((e) => e.label === 'OTHER' && e.state === 'outside' && e.to === null));
});
