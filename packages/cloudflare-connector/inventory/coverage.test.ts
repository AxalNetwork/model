import assert from 'node:assert/strict';
import test from 'node:test';
import { json, type Account } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, targetOf } from '../testing/world.ts';
import { JURISDICTIONS, RESOURCE_KINDS, type Jurisdiction } from '../architecture/types.ts';
import { compareInventories, impactOf, readInventory, reconcileBindings, UNSUPPORTED_PRODUCTS, unreferenced, type IntendedBinding, type Inventory, type KindCoverage } from './index.ts';

const whole = (w: ConnectorWorld, s: Parameters<ConnectorWorld['connect']>[0] = {}, places?: Jurisdiction[]) => w.connect({ targets: (a) => [{ ...targetOf(a, 'main', 'alpha-read', '*'), ...(places ? { r2Jurisdictions: places } : {}) }], ...s }).connector;
const at = (i: Inventory, kind: string, about: string | null = null): KindCoverage => { const r = i.coverage.filter((c) => c.kind === kind && c.about === about); assert.equal(r.length, 1, `${kind} ${about}`); return r[0]!; };
const bindings = (a: Account, worker: string): object[] => a.settings[worker]!['bindings'] as object[];
const drop = (list: Record<string, unknown>[], field: string, value: string): void => { const n = list.findIndex((x) => x[field] === value); assert.ok(n >= 0); list.splice(n, 1); };

test('every kind has one row, also those that nobody could read', async () => {
  const w = new ConnectorWorld(); const i = await readInventory(whole(w, {}, [...JURISDICTIONS]), { deployments: true });
  assert.deepEqual([i.gaps, i.complete], [[], true]);
  const kinds = new Set(i.coverage.map((c) => c.kind));
  for (const k of [...RESOURCE_KINDS, 'account', 'dns_record', 'route', 'binding', 'schedule', 'custom_domain', 'deployment', 'queue_consumer', ...Object.keys(UNSUPPORTED_PRODUCTS)]) assert.ok(kinds.has(k), k);
  assert.equal(new Set(i.coverage.map((c) => `${c.target} ${c.kind} ${c.about}`)).size, i.coverage.length);
  for (const c of i.coverage) if (!(c.kind in UNSUPPORTED_PRODUCTS)) assert.deepEqual([c.kind, c.state, c.asked, c.codes], [c.kind, 'read', c.answered, []]);
  // Counted from the fixtures, not from the inventory.
  assert.deepEqual([at(i, 'worker').found, at(i, 'd1').found, at(i, 'r2', 'default').found, at(i, 'r2', 'eu').found, at(i, 'r2', 'us').found], [w.alpha.workers.length, w.alpha.d1.length, w.alpha.r2.filter((b) => b['jurisdiction'] === 'default').length, 2, 0]);
  const sum = (o: Record<string, unknown[]>): number => Object.values(o).reduce((n, l) => n + l.length, 0);
  assert.deepEqual([at(i, 'route').found, at(i, 'schedule').found, at(i, 'custom_domain').found, at(i, 'deployment').found], [sum(w.alpha.routes), sum(w.alpha.schedules), w.alpha.domains.length, sum(w.alpha.deployments)]);
  assert.equal(at(i, 'binding').asked, w.alpha.workers.length);
  const api = i.nodes.find((n) => n.id === 'main/worker/api')!.attributes['deployment'] as { versions: { percentage: number }[] };
  assert.equal(api.versions[0]?.percentage, 100);
});

test('deployments are read only when asked for, and the row says so', async () => {
  const w = new ConnectorWorld(); const i = await readInventory(whole(w));
  assert.deepEqual([at(i, 'deployment').state, at(i, 'deployment').found], ['not_asked', null]);
  assert.ok(!w.mock.sent.some((s) => s.path.endsWith('/deployments')) && !i.nodes.some((n) => 'deployment' in n.attributes));
});

test('a Worker without a deployment has none, and a refused read is unknown', async () => {
  const w = new ConnectorWorld(); w.alpha.deployments['web'] = [];
  w.mock.fault = (r) => ('path' in r && r.path.includes('/scripts/api/deployments') ? json({ success: false, errors: [{ code: 1 }] }, 500) : undefined);
  const i = await readInventory(whole(w), { deployments: true }); const of = (n: string) => i.nodes.find((x) => x.id === `main/worker/${n}`)!.attributes;
  assert.equal(of('web')['deployment'], null); assert.ok(!('deployment' in of('api')));
  assert.deepEqual([at(i, 'deployment').state, at(i, 'deployment').codes, at(i, 'deployment').answered + 1], ['partial', ['PROVIDER_UNAVAILABLE'], at(i, 'deployment').asked]);
});

test('denied, failed, not granted and not in the profile are four different answers', async () => {
  const w = new ConnectorWorld();
  w.mock.fault = (r) => (!('path' in r) ? undefined : r.path.endsWith('/d1/database') ? json({ success: false, errors: [{ code: 10000 }] }, 403) : r.path.endsWith('/queues') ? json({ success: false, errors: [{ code: 1 }] }, 500) : undefined);
  const operations = ['account.get', 'zones.list', 'dns.records.list', 'workers.list', 'workers.settings.get', 'd1.list', 'queues.list', 'queues.consumers.list', 'r2.list'];
  const i = await readInventory(whole(w, { operations, targets: (a) => { const t = targetOf(a, 'main', 'alpha-read', '*'); delete t.resources.vectorize; return [{ ...t, r2Jurisdictions: ['default', 'eu'] }]; } }));
  assert.deepEqual(['d1', 'queue', 'kv', 'vectorize'].map((k) => [at(i, k).state, at(i, k).found, at(i, k).codes]), [['denied', null, ['PROVIDER_AUTH']], ['failed', null, ['PROVIDER_UNAVAILABLE']], ['not_granted', null, ['NOT_DISCOVERED']], ['not_in_profile', null, []]]);
  assert.deepEqual([at(i, 'queue_consumer').state, at(i, 'queue_consumer').found], ['failed', null], 'without the queues nobody knows how many consumers there are');
  assert.deepEqual([at(i, 'r2', 'eu').state, at(i, 'r2', 'us').state], ['read', 'not_in_profile']);
  assert.deepEqual([...new Set(w.mock.sent.map((s) => s.jurisdiction))].filter(Boolean).sort(), ['default', 'eu'], 'no other jurisdiction was asked');
  assert.equal(at(await readInventory(whole(w, { operations: ['workers.list'] })), 'hyperdrive').found, null, 'without the settings nobody knows');
});

test('a rate limit in the middle leaves the finished rows and marks every other one', async () => {
  const w = new ConnectorWorld(); let n = 0;
  w.mock.fault = () => { n += 1; return n >= 4 ? json({ success: false, errors: [] }, 429, { 'retry-after': '60' }) : undefined; };
  const i = await readInventory(whole(w)); assert.equal(i.complete, false);
  const states = new Set(i.coverage.filter((c) => c.asked > 0).map((c) => c.state)); assert.deepEqual([...states].sort(), ['failed', 'read']);
  assert.ok(i.coverage.every((c) => c.state !== 'failed' || (c.found === null && c.codes.includes('RATE_LIMITED'))));
});

test('a binding of a product without an operation is counted and named, and nothing of its settings is shown', async () => {
  const w = new ConnectorWorld(); bindings(w.alpha, 'web').push({ type: 'hyperdrive', name: 'PG', id: 'private-hyperdrive-id' }, { type: 'secrets_store_secret', name: 'KEY', store_id: 'private-store-id', secret_name: 'private-secret' }, { type: 'pipelines', name: 'EVENTS', pipeline: 'private-pipeline' });
  const i = await readInventory(whole(w));
  assert.deepEqual(['hyperdrive', 'secrets_store', 'pipelines', 'mtls_certificate', 'pages'].map((k) => [at(i, k).state, at(i, k).found]), [['unsupported', 1], ['unsupported', 1], ['unsupported', 1], ['unsupported', 0], ['unsupported', null]]);
  assert.equal(i.coverageGaps.filter((g) => g.code === 'BINDING_UNSUPPORTED').length, 3); assert.ok(!JSON.stringify(i).includes('private-'));
});

test('impact follows bindings, routes, queues and Durable Objects backwards, and names what it cannot know', async () => {
  const w = new ConnectorWorld(); w.alpha.kv.push({ id: 'f'.repeat(32), title: 'lonely' }); const i = await readInventory(whole(w, {}, [...JURISDICTIONS]));
  const d1 = impactOf(i, 'main/d1/api'); assert.deepEqual(d1.open, ['ZONES_OUTSIDE_PROFILE'], 'a Worker needs the database, and a route in another zone could need the Worker');
  assert.equal(impactOf(i, 'main/kv/lonely').open, null);
  assert.deepEqual(d1.dependents.find((d) => d.id === 'main/worker/api'), { id: 'main/worker/api', distance: 1, through: 'binds' });
  assert.ok(d1.dependents.some((d) => d.id === 'main/zone/shared.example' && d.distance === 2)); assert.equal(new Set(d1.dependents.map((d) => d.id)).size, d1.dependents.length); assert.ok(!d1.dependents.some((d) => d.id === d1.node));
  assert.throws(() => impactOf(i, 'main/d1/nobody'), { code: 'NODE_UNKNOWN' });
  const narrow = await readInventory(w.connect({ targets: (a) => [targetOf(a, 'main', 'alpha-read', ['api'])] }).connector);
  assert.deepEqual(impactOf(narrow, 'main/d1/api').open, ['WORKERS_OUTSIDE_PROFILE', 'ZONES_OUTSIDE_PROFILE']); assert.equal(impactOf(narrow, 'main/zone/shared.example').open, null);
  const blind = await readInventory(whole(w, { operations: ['d1.list'] })); assert.deepEqual(impactOf(blind, 'main/d1/api'), { node: 'main/d1/api', dependents: [], open: ['WORKERS_NOT_READ'] });
});

test('a circle of dependencies ends', async () => {
  const w = new ConnectorWorld(); bindings(w.alpha, 'web').push({ type: 'service', name: 'BACK', service: 'api' }); bindings(w.alpha, 'api').push({ type: 'service', name: 'FORTH', service: 'web' });
  const i = await readInventory(whole(w)); const list = impactOf(i, 'main/worker/web').dependents.map((d) => d.id); assert.ok(list.includes('main/worker/api')); assert.ok(!list.includes('main/worker/web'));
});

test('a resource without a binding is "unreferenced" only when nothing could hide one', async () => {
  const w = new ConnectorWorld(); w.alpha.kv.push({ id: 'f'.repeat(32), title: 'orphan' }); w.alpha.settings['only-alpha']!['bindings'] = [];
  const proven = unreferenced(await readInventory(whole(w, {}, [...JURISDICTIONS]))); assert.deepEqual(proven.find((u) => u.node === 'main/kv/orphan'), { node: 'main/kv/orphan', state: 'unreferenced', doubts: [] });
  assert.ok(!proven.some((u) => u.node === 'main/kv/api')); assert.ok(!proven.some((u) => u.node === 'main/queue/only-alpha'), 'a dead letter queue is in use');
  w.mock.fault = (r) => ('path' in r && r.path.endsWith('/scripts/web/settings') ? json({ success: false, errors: [{ code: 1 }] }, 500) : undefined);
  const open = unreferenced(await readInventory(whole(w))); assert.deepEqual(open.find((u) => u.node === 'main/kv/orphan'), { node: 'main/kv/orphan', state: 'unproven', doubts: ['BINDINGS_NOT_READ'] });
  w.mock.fault = null; bindings(w.alpha, 'web').push({ type: 'r2_bucket', name: 'X', bucket_name: 'api' });
  const twice = unreferenced(await readInventory(whole(w, {}, [...JURISDICTIONS]))); assert.deepEqual(twice.find((u) => u.node === 'main/r2/eu:api'), { node: 'main/r2/eu:api', state: 'unproven', doubts: ['REFERENCE_UNRESOLVED'] }, 'the setting could mean either bucket');
  const one = unreferenced(await readInventory(whole(w))); assert.deepEqual(one.find((u) => u.node === 'main/r2/web')?.doubts, ['REFERENCE_UNRESOLVED'], 'the only candidate is not a proven one');
});

test('a comparison finds what changed, and calls an unread list unknown and not removed', async () => {
  const w = new ConnectorWorld(); const connector = whole(w); const before = await readInventory(connector);
  assert.throws(() => compareInventories(before, { ...before, project: 'other' }), { code: 'INVENTORIES_NOT_COMPARABLE' });
  w.clock.advance(1000); const same = compareInventories(before, await readInventory(connector)); assert.deepEqual([same.added, same.removed, same.changed, same.addedEdges, same.removedEdges, same.unknown, same.complete, same.before.digest === same.after.digest], [[], [], [], [], [], [], true, true]);
  drop(w.alpha.vectorize, 'name', 'only-alpha'); w.alpha.kv.push({ id: 'e'.repeat(32), title: 'fresh' }); w.alpha.settings['web']!['compatibility_date'] = '2026-12-01'; w.alpha.settings['web']!['bindings'] = bindings(w.alpha, 'web').filter((b) => (b as { type: string }).type !== 'kv_namespace');
  w.clock.advance(1000); const after = await readInventory(connector); const d = compareInventories(before, after);
  assert.deepEqual([d.added, d.removed, d.unknown, d.complete], [['main/kv/fresh'], ['main/vectorize/only-alpha'], [], true]);
  assert.deepEqual(d.changed.map((c) => [c.node, c.fields.map((f) => f.field)]), [['main/worker/web', ['bindings', 'compatibilityDate']]]); assert.ok(d.removedEdges.some((e) => e.startsWith('main/worker/web binds') && e.endsWith('main/kv/web'))); assert.deepEqual(d.addedEdges, []);
  assert.throws(() => compareInventories(after, before), { code: 'INVENTORIES_OUT_OF_ORDER' });
  w.mock.fault = (r) => ('path' in r && (r.path.endsWith('/storage/kv/namespaces') || r.path.endsWith('/scripts/web/settings')) ? json({ success: false, errors: [{ code: 1 }] }, 500) : undefined);
  w.clock.advance(1000); const part = compareInventories(after, await readInventory(connector));
  assert.deepEqual([part.added, part.removed, part.changed, part.removedEdges, part.complete], [[], [], [], [], false]); assert.ok(part.unknown.includes('main/kv/fresh') && part.unknown.includes('main/worker/web'));
  const blind = await readInventory(connector); w.clock.advance(1000); const both = compareInventories(blind, await readInventory(connector)); assert.deepEqual([both.unknown, both.complete], [[], false], 'the same gap twice is still a gap');
});

test('intended bindings are compared one by one, and what was not read is not "missing"', async () => {
  const w = new ConnectorWorld(); const web = bindings(w.alpha, 'web') as { type: string; name: string }[]; const name = (type: string): string => web.find((b) => b.type === type)!.name;
  web.push({ type: 'hyperdrive', name: 'PG' }, { type: 'kv_namespace', name: 'EXTRA', namespace_id: String(w.alpha.kv[0]!['id']) } as never);
  const want = (o: Omit<IntendedBinding, 'target' | 'worker'>, worker = 'web'): IntendedBinding => ({ target: 'main', worker, ...o });
  const list = [
    want({ name: name('d1'), type: 'd1', resource: { kind: 'd1', name: 'web' } }), want({ name: name('kv_namespace'), type: 'kv_namespace', resource: { kind: 'kv', name: 'api' } }), want({ name: name('r2_bucket'), type: 'r2_bucket', resource: { kind: 'r2', name: 'web' } }),
    want({ name: name('queue'), type: 'plain_text' }), want({ name: 'PG', type: 'hyperdrive', resource: { kind: 'd1', name: 'pg' } }), want({ name: 'NOT_THERE', type: 'd1' }), want({ name: 'DB', type: 'd1' }, 'nobody'),
  ];
  const got = reconcileBindings(list, await readInventory(whole(w, {}, [...JURISDICTIONS]))); const of = (n: string) => got.find((g) => g.name === n && g.worker === 'main/worker/web')?.state;
  assert.deepEqual([of(name('d1')), of(name('kv_namespace')), of(name('r2_bucket')), of(name('queue')), of('PG'), of('NOT_THERE'), of('EXTRA')], ['matches', 'resource_differs', 'matches', 'type_differs', 'resource_unproven', 'missing', 'unexpected']);
  assert.equal(got.find((g) => g.worker === 'main/worker/nobody')?.state, 'unavailable'); assert.ok(!got.some((g) => g.worker === 'main/worker/api'), 'a Worker that nobody named is not judged');
  assert.equal(reconcileBindings([want({ name: name('r2_bucket'), type: 'r2_bucket', resource: { kind: 'r2', name: 'web', jurisdiction: 'eu' } })], await readInventory(whole(w, {}, [...JURISDICTIONS]))).find((g) => g.name === name('r2_bucket'))?.state, 'resource_differs');
  assert.equal(reconcileBindings([list[2]!], await readInventory(whole(w))).find((g) => g.name === name('r2_bucket'))?.state, 'resource_unproven', 'only one jurisdiction was read');
  drop(w.alpha.d1, 'name', 'web'); assert.equal(reconcileBindings([list[0]!], await readInventory(whole(w)))[0]?.state === 'matches', false);
  const gone = reconcileBindings([list[0]!], await readInventory(whole(w))); assert.equal(gone.find((g) => g.name === name('d1'))?.state, 'resource_differs');
  assert.throws(() => reconcileBindings([list[0]!, list[0]!], after()), { code: 'INTENTION_AMBIGUOUS' });
  function after(): Inventory { return { nodes: [], edges: [], conflicts: [] } as unknown as Inventory; }
});

test('the request count of an inventory is known in advance, and a larger page never costs more', async (t) => {
  const w = new ConnectorWorld({ extra: 20 }); const count = async (o: object): Promise<number> => { const n = w.mock.sent.length; await readInventory(whole(w), o); return w.mock.sent.length - n; };
  const a = w.alpha; const lists = 12; const expected = lists + 2 * a.zones.length + 2 * a.workers.length + 1 + a.queues.length + 1; // The list of gateways has no total, so its end is one more request.
  const standard = await count({});
  const deployment = await count({ deployments: true });
  const smallPages = await count({ pageSize: 5 });
  assert.equal(standard, expected);
  assert.equal(deployment, expected + a.workers.length);
  assert.ok(smallPages > standard);
  t.diagnostic(JSON.stringify({ workers: a.workers.length, standard, deployment, smallPages }));
});
