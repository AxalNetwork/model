import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf } from '../contracts.ts';
import { json, type Account, type Fault } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, targetOf, type Setup } from '../testing/world.ts';
import { syntheticInventory } from '../testing/inventory-pair.ts';
import { JURISDICTIONS, type Target } from '../architecture/types.ts';
import { assessChanges, changeRecords, compareInventories, impactOf, readInventory, reconcileBindings, unreferenced, type Change, type ChangeReport, type Inventory } from './index.ts';

const MINUTE = 60_000;
const all = (o: Partial<Target> = {}) => (a: Account): Target[] => [{ ...targetOf(a, 'main', 'alpha-read', '*'), ...o }];
const bad = (part: string, status = 500, code = 1): Fault => (r) => ('path' in r && r.path.includes(part) ? json({ success: false, errors: [{ code }] }, status) : undefined);
/** A namespace that nothing names. Its removal is the clean case. */
const lonely = (w: ConnectorWorld): void => { w.alpha.kv.push({ id: 'f'.repeat(32), title: 'lonely' }); };
const drop = (list: Record<string, unknown>[], field: string, value: string): void => { const n = list.findIndex((x) => x[field] === value); assert.ok(n >= 0); list.splice(n, 1); };
const of = (r: ChangeReport, node: string): Change | undefined => r.changes.find((c) => c.node === node);
const say = (r: ChangeReport, node: string): [string, string[]] | null => { const c = of(r, node); return c ? [c.class, c.reasons] : null; };

type Step = { setup?: Setup; act?: (w: ConnectorWorld) => void; fault?: Fault | null; /** Time before the read. */ wait?: number; bindAccount?: false };
/** Reads the synthetic account several times. Every step may change the account, the session or the answers. */
async function reads(steps: Step[], start: (w: ConnectorWorld) => void = lonely): Promise<{ w: ConnectorWorld; list: Inventory[] }> {
  const w = new ConnectorWorld(); start(w); const list: Inventory[] = [];
  for (const s of steps) { w.clock.advance(s.wait ?? 2 * MINUTE); s.act?.(w); w.mock.fault = s.fault ?? null; list.push(await readInventory(w.connect({ targets: all(), ...s.setup }).connector, s.bindAccount === false ? {} : { accountBindings: { main: digestOf(['synthetic account', w.alpha.id]) } })); }
  w.mock.fault = null; return { w, list };
}
const remove = (w: ConnectorWorld): void => drop(w.alpha.kv, 'title', 'lonely');
const LONELY = 'main/kv/lonely';

test('unchanged counts only complete comparable observations', async () => {
  const clean = await reads([{}, {}]);
  const stable = assessChanges(clean.list[0]!, clean.list[1]!, { clock: clean.w.clock });
  assert.equal(stable.status, 'complete');
  assert.equal(stable.unchanged, clean.list[0]!.nodes.length);
  const blind = await reads([{}, { fault: bad('/storage/kv/namespaces') }]);
  assert.equal(assessChanges(blind.list[0]!, blind.list[1]!, { clock: blind.w.clock }).status, 'partial');
});

test('one denied R2 jurisdiction hides its names while another failed jurisdiction remains unknown', async () => {
  const setup = { targets: all({ r2Jurisdictions: ['default', 'eu'] }) };
  const faults: Fault = (r) => {
    if (!('path' in r) || !r.path.endsWith('/r2/buckets')) return undefined;
    return r.headers?.['cf-r2-jurisdiction'] === 'eu'
      ? json({ success: false, errors: [{ code: 10000 }] }, 403)
      : json({ success: false, errors: [{ code: 1 }] }, 500);
  };
  const { w, list } = await reads([{ setup }, { setup, fault: faults }]);
  const report = assessChanges(list[0]!, list[1]!, { clock: w.clock });
  assert.equal(report.counts.confirmed_missing, 0);
  assert.equal(say(report, 'main/r2/api')?.[0], 'coverage_lost');
  assert.ok(report.changes.some((c) => c.node === null && c.kind === 'r2' && c.reasons.includes('NOT_GRANTED')));
  assert.ok(!JSON.stringify(report).includes('main/r2/eu:api'));
  assert.ok(!JSON.stringify(compareInventories(list[0]!, list[1]!)).includes('main/r2/eu:api'));
});

test('one read makes a candidate, and only a second complete read confirms that a resource is missing', async () => {
  const { w, list } = await reads([{}, { act: remove }, {}]); const [a, b, c] = list as [Inventory, Inventory, Inventory];
  const one = assessChanges(a, b, { clock: w.clock }); assert.deepEqual(say(one, LONELY), ['removal_candidate', ['NO_SECOND_READ']]); assert.deepEqual(of(one, LONELY)?.next, { do: 'read_again', operation: 'kv.list' });
  const two = assessChanges(a, b, { clock: w.clock, second: c }); assert.deepEqual(two.changes.map((x) => [x.node, x.class, x.reasons, x.confidence, x.next]), [[LONELY, 'confirmed_missing', [], 'high', null]]);
  assert.ok(Object.values(of(two, LONELY)!.evidence).every((d) => /^sha256:/.test(d ?? ''))); assert.deepEqual(two.counts, { added: 0, changed: 0, removal_candidate: 0, confirmed_missing: 1, coverage_lost: 0, conflicting: 0, unknown: 0 });
});

const deploy = (w: ConnectorWorld): void => { w.alpha.workers[0]!['modified_on'] = new Date(w.clock.nowMs() + 1).toISOString(); };
/** Cases in which nothing may be confirmed. `at` is the read that is disturbed. The resource is really gone in all of them. */
const DISTURBED: [string, Step, Step, string][] = [
  ['the list fails in the second read', { act: remove }, { fault: bad('/storage/kv/namespaces') }, 'SECOND_READ_COULD_NOT_LOOK'],
  ['another list fails in the first read', { act: remove, fault: bad('/d1/database') }, {}, 'READ_INCOMPLETE'],
  ['another list fails in the second read', { act: remove }, { fault: bad('/d1/database') }, 'READ_INCOMPLETE'],
  ['the settings of one Worker are refused', { act: remove, fault: bad('/scripts/web/settings', 403, 10000) }, {}, 'READ_INCOMPLETE'],
  ['a rate limit ends the read', { act: remove }, { fault: bad('/queues', 429) }, 'READ_INCOMPLETE'],
  ['the second read comes at once', { act: remove }, { wait: 1000 }, 'SECOND_READ_TOO_SOON'],
  ['the account was not read before', { act: remove, setup: { targets: all() }, fault: bad('/accounts/') }, {}, 'coverage_lost'],
  ['the second session may only ask for names', { act: remove }, { setup: { targets: (a) => { const t = targetOf(a, 'main', 'alpha-read', '*'); t.resources.kv = [{ name: 'lonely', id: 'f'.repeat(32) }]; return [t]; } } }, 'SECOND_READ_COULD_NOT_LOOK'],
  ['a Worker is deployed during the second read', { act: remove }, { act: deploy }, 'CHANGED_DURING_READ'],
  ['a Worker is deployed during the first read', { act: (w) => { remove(w); deploy(w); } }, {}, 'CHANGED_DURING_READ'],
];
for (const [name, first, second, reason] of DISTURBED) test(`nothing is confirmed when ${name}`, async () => {
  const { w, list } = await reads([{}, first, second]); const r = assessChanges(list[0]!, list[1]!, { clock: w.clock, second: list[2]! });
  assert.equal(r.counts.confirmed_missing, 0); if (reason === 'coverage_lost') { assert.ok(r.counts.coverage_lost > 0); return; }
  assert.equal(of(r, LONELY)?.class, 'removal_candidate'); assert.ok(of(r, LONELY)?.reasons.includes(reason as never), of(r, LONELY)?.reasons.join());
});

test('a list that was not read says nothing about its resources, and names what to read again', async () => {
  const { w, list } = await reads([{}, { fault: bad('/storage/kv/namespaces') }]); const r = assessChanges(list[0]!, list[1]!, { clock: w.clock });
  assert.deepEqual(say(r, LONELY), ['coverage_lost', ['LIST_NOT_READ']]); assert.deepEqual(of(r, LONELY)?.next, { do: 'read_again', operation: 'kv.list' }); assert.equal(r.counts.removal_candidate + r.counts.confirmed_missing, 0);
});

test('a failed last page is no shorter list', async () => {
  const w = new ConnectorWorld({ extra: 6 }); lonely(w); const read = () => readInventory(w.connect({ targets: all() }).connector, { pageSize: 2, accountBindings: { main: digestOf(['synthetic account', w.alpha.id]) } }); const a = await read(); w.clock.advance(2 * MINUTE);
  let pages = 0; w.mock.fault = (r) => ('path' in r && r.path.includes('/storage/kv/namespaces') ? ((pages += 1) >= 3 ? json({ success: false, errors: [{ code: 1 }] }, 500) : undefined) : undefined);
  const b = await read(); assert.ok(pages >= 3); w.mock.fault = null; w.clock.advance(2 * MINUTE); const r = assessChanges(a, b, { clock: w.clock, second: await read() });
  assert.deepEqual([r.counts.removal_candidate, r.counts.confirmed_missing], [0, 0]); assert.equal(of(r, LONELY)?.class, 'coverage_lost');
});

test('an ambiguous list cannot corroborate a missing row', async () => {
  const { w, list } = await reads([{}, { act: remove }, { act: (x) => { x.alpha.kv.push(structuredClone(x.alpha.kv[0]!)); } }]);
  const r = assessChanges(list[0]!, list[1]!, { clock: w.clock, second: list[2]! });
  assert.deepEqual(say(r, LONELY), ['conflicting', ['LISTED_TWICE']]);
  assert.equal(r.counts.confirmed_missing, 0);
});

test('old evidence confirms nothing', async () => {
  const { w, list } = await reads([{}, { act: remove }, {}]); w.clock.advance(61 * MINUTE);
  assert.deepEqual(say(assessChanges(list[0]!, list[1]!, { clock: w.clock, second: list[2]! }), LONELY), ['removal_candidate', ['READ_STALE']]);
  assert.deepEqual(say(assessChanges(list[0]!, list[1]!, { clock: w.clock, second: list[2]!, maxAgeMs: 62 * MINUTE }), LONELY), ['removal_candidate', ['READ_STALE']], 'one of the two is too old');
  assert.equal(assessChanges(list[0]!, list[1]!, { clock: w.clock, second: list[2]!, maxAgeMs: 120 * MINUTE }).counts.confirmed_missing, 1);
});

test('after a revoked grant or a smaller profile the report has a number, and no name that is out of scope', async () => {
  const operations = ['account.get', 'workers.list', 'workers.settings.get'];
  const cases: [Setup, string][] = [[{ operations }, 'NOT_GRANTED'], [{ targets: (a) => [targetOf(a, 'main', 'alpha-read', ['api'])] }, 'OUT_OF_SCOPE'], [{ targets: all({ alias: 'other' }) }, 'TARGET_NOT_IN_SCOPE']];
  for (const [setup, reason] of cases) {
    const { w, list } = await reads([{}, { setup }, { setup }]); const [a, b, c] = list as [Inventory, Inventory, Inventory]; const r = assessChanges(a, b, { clock: w.clock, second: c }); const d = compareInventories(a, b);
    assert.equal(r.counts.confirmed_missing + r.counts.removal_candidate, 0, reason); const lost = r.changes.filter((x) => x.class === 'coverage_lost'); assert.ok(lost.length > 0 && lost.every((x) => x.node === null && x.next?.do === 'ask_for_access' && x.evidence.before === null)); assert.ok(lost.some((x) => x.reasons.includes(reason as never)));
    const seen = new Set(b.nodes.map((n) => n.id)); const outside = a.nodes.filter((n) => !seen.has(n.id)).map((n) => n.id); assert.ok(outside.length > 3); assert.deepEqual(d.removed, []); assert.ok(Object.values(d.hidden).reduce((x, y) => x + y, 0) >= outside.length); assert.equal(d.complete, false);
    // Names that b itself holds, such as `main/worker/api`, are allowed. All others must be absent, also inside references.
    for (const text of [JSON.stringify({ changes: r.changes, references: r.references }), JSON.stringify(d)]) for (const id of outside) assert.ok(!text.includes(`"${id}"`) && !text.includes(`${id} `) && !text.includes(` ${id}"`), `${reason} names ${id}`);
  }
});

test('the DNS records of a zone that left the profile are hidden with it', async () => {
  const { w, list } = await reads([{}, { setup: { targets: (a) => { const t = targetOf(a, 'main', 'alpha-read', '*'); delete t.resources.zone; return [t]; } } }]); const r = assessChanges(list[0]!, list[1]!, { clock: w.clock });
  const dns = r.changes.filter((c) => c.kind === 'dns_record'); assert.ok(dns.length > 0 && dns.every((c) => c.class === 'coverage_lost' && c.node === null && c.reasons.includes('OUT_OF_SCOPE')), JSON.stringify(dns)); assert.ok(!JSON.stringify(r.changes).includes('.example'));
});

test('a removed zone hides all its DNS records when another zone remains in scope', async () => {
  const { w, list } = await reads([{}, { setup: { targets: (a) => {
    const target = targetOf(a, 'main', 'alpha-read', '*');
    target.resources.zone = [{ name: String(a.zones[1]!['name']), id: String(a.zones[1]!['id']) }];
    return [target];
  } } }]);
  const [before, after] = list as [Inventory, Inventory];
  const hidden = before.nodes.filter((n) => n.kind === 'dns_record' && !after.nodes.some((other) => other.id === n.id));
  assert.ok(hidden.length > 0);
  const assessed = assessChanges(before, after, { clock: w.clock });
  const compared = compareInventories(before, after);
  for (const n of hidden) {
    assert.ok(!JSON.stringify(assessed).includes(n.id));
    assert.ok(!JSON.stringify(compared).includes(n.id));
  }
  assert.equal(assessed.changes.filter((c) => c.kind === 'dns_record' && c.node === null).reduce((sum, c) => sum + c.count, 0), hidden.length);
});

test('the last read limits which historical names can leave the drift report', async () => {
  const { w, list } = await reads([{}, { act: remove }, { setup: { operations: ['account.get', 'workers.list', 'workers.settings.get'] } }]);
  const r = assessChanges(list[0]!, list[1]!, { clock: w.clock, second: list[2]! });
  assert.equal(r.counts.confirmed_missing, 0);
  assert.ok(!JSON.stringify(r).includes(LONELY));
  assert.ok(r.changes.some((c) => c.kind === 'kv' && c.class === 'coverage_lost' && c.node === null));
});

test('incident consumers get times and digests, and no name that they do not know', async () => {
  const { w, list } = await reads([{}, { act: remove }, {}]); const [a, b, c] = list as [Inventory, Inventory, Inventory]; const r = assessChanges(a, b, { clock: w.clock, second: c }); const alias = (n: string) => (n === LONELY ? { account: 'dev', resource: 'cache', environment: 'development' as const, node: n } : null);
  const out = changeRecords(r, alias); assert.deepEqual([out.from, out.to, out.unnamed, out.changes.map((x) => [x.account, x.resource, x.environment, x.what, x.notBefore, x.notAfter])], [a.finishedAt, b.startedAt, 0, [['dev', 'cache', 'development', 'missing', a.startedAt, b.finishedAt]]]);
  assert.deepEqual(Object.keys(out.changes[0]!).sort(), ['account', 'environment', 'evidence', 'notAfter', 'notBefore', 'resource', 'what'], 'no name of a node');
  // A read takes time. The pair sees changes from the end of the first one, and one change can be as old as its start.
  const slow = { ...a, startedAt: new Date(Date.parse(a.startedAt) - 5_000).toISOString() }; const own = changeRecords(assessChanges(slow, b, { clock: w.clock, second: c }), alias); assert.deepEqual([own.from, own.changes[0]?.notBefore], [a.finishedAt, slow.startedAt]);
  assert.equal(changeRecords(assessChanges(a, b, { clock: w.clock }), alias).changes[0]?.what, 'unproven'); assert.deepEqual([changeRecords(r, () => null).changes, changeRecords(r, () => null).unnamed], [[], 1]); assert.throws(() => changeRecords({ ...r, after: { ...r.after, finishedAt: c.finishedAt } }, alias), { code: 'REPORT_INVALID' });
});

test('a permission that ends in the middle of a read hides names as well', async () => {
  const { w, list } = await reads([{}, { fault: bad('/storage/kv/namespaces', 403, 10000) }]); const r = assessChanges(list[0]!, list[1]!, { clock: w.clock });
  assert.ok(!JSON.stringify(r.changes).includes('lonely')); assert.deepEqual(r.changes.filter((x) => x.kind === 'kv').map((x) => [x.class, x.node, x.count]), [['coverage_lost', null, w.alpha.kv.length]]);
});

test('buckets of one name in two jurisdictions are two resources, and a place that was not asked is not empty', async () => {
  const wide = { targets: all({ r2Jurisdictions: [...JURISDICTIONS] }) };
  const gone = await reads([{ setup: wide }, { setup: wide, act: (w) => { w.alpha.r2 = w.alpha.r2.filter((b) => !(b['name'] === 'api' && b['jurisdiction'] === 'eu')); } }, { setup: wide }]); const r = assessChanges(gone.list[0]!, gone.list[1]!, { clock: gone.w.clock, second: gone.list[2]! });
  assert.deepEqual(r.changes.filter((c) => c.kind === 'r2').map((c) => [c.node, c.class]), [['main/r2/eu:api', 'confirmed_missing']]);
  const less = await reads([{ setup: wide }, {}, {}]); const s = assessChanges(less.list[0]!, less.list[1]!, { clock: less.w.clock, second: less.list[2]! }); assert.equal(s.counts.confirmed_missing + s.counts.removal_candidate, 0); assert.ok(s.changes.some((c) => c.kind === 'r2' && c.class === 'coverage_lost' && c.reasons.includes('OUT_OF_SCOPE')));
  const more = await reads([{}, { setup: wide }]); const t = assessChanges(more.list[0]!, more.list[1]!, { clock: more.w.clock }); assert.equal(say(t, 'main/r2/eu:api')?.[0], 'unknown'); assert.ok(of(t, 'main/r2/eu:api')?.reasons.includes('NOT_ASKED_BEFORE')); assert.equal(t.counts.added, 0);
});

test('matching display metadata cannot establish that two reads covered the same account', async () => {
  const unknown = await reads([{ bindAccount: false }, { bindAccount: false, act: remove }, { bindAccount: false }]);
  const r = assessChanges(unknown.list[0]!, unknown.list[1]!, { clock: unknown.w.clock, second: unknown.list[2]! });
  assert.equal(r.status, 'incomparable');
  assert.equal(r.counts.confirmed_missing, 0);
  assert.ok(r.changes.some((c) => c.kind === 'kv' && c.node === null && c.reasons.includes('ACCOUNT_NOT_PROVEN')));
  assert.ok(!JSON.stringify(r).includes(LONELY));

  const w = new ConnectorWorld();
  lonely(w);
  const a = await readInventory(w.connect({ targets: all() }).connector, { accountBindings: { main: digestOf(['synthetic account', w.alpha.id]) } });
  w.clock.advance(2 * MINUTE);
  const b = await readInventory(w.connect({ targets: (_, beta) => [targetOf(beta, 'main', 'beta-read', '*')] }).connector, { accountBindings: { main: digestOf(['synthetic account', w.beta.id]) } });
  const drift = assessChanges(a, b, { clock: w.clock });
  assert.equal(drift.status, 'incomparable');
  assert.equal(drift.counts.removal_candidate + drift.counts.confirmed_missing + drift.counts.changed + drift.counts.added + drift.unchanged, 0);
  assert.ok(!JSON.stringify(drift).includes(LONELY));
});

test('another environment is unknown and not a change', async () => {
  const { w, list } = await reads([{}, { act: (x) => { remove(x); x.alpha.settings['web']!['compatibility_date'] = '2026-12-01'; }, setup: { targets: all({ environment: 'staging' } as Partial<Target>) } }]); const r = assessChanges(list[0]!, list[1]!, { clock: w.clock });
  assert.deepEqual([r.counts.removal_candidate, r.counts.changed, r.counts.added], [0, 0, 0]); assert.deepEqual(say(r, LONELY), ['unknown', ['ENVIRONMENT_CHANGED']]); assert.deepEqual(say(r, 'main/worker/web'), ['unknown', ['ENVIRONMENT_CHANGED']]);
});

test('reads that contradict each other stay a contradiction', async () => {
  const back = await reads([{}, { act: remove }, { act: lonely }]); assert.deepEqual(say(assessChanges(back.list[0]!, back.list[1]!, { clock: back.w.clock, second: back.list[2]! }), LONELY), ['conflicting', ['CAME_BACK']]);
  const once = await reads([{ act: remove }, { act: lonely }, { act: remove }]); assert.deepEqual(say(assessChanges(once.list[0]!, once.list[1]!, { clock: once.w.clock, second: once.list[2]! }), LONELY), ['conflicting', ['ONLY_IN_ONE_READ']]);
  const cut = (w: ConnectorWorld): void => drop(w.alpha.vectorize, 'name', 'web'); const named = await reads([{}, { act: cut }, {}]); const r = assessChanges(named.list[0]!, named.list[1]!, { clock: named.w.clock, second: named.list[2]! });
  assert.deepEqual(say(r, 'main/vectorize/web'), ['conflicting', ['STILL_REFERENCED']], 'a Worker still binds the index'); assert.deepEqual(of(r, 'main/vectorize/web')?.next, { do: 'look_at_both_reads', operation: 'vectorize.list' });
  const twice = await reads([{}, { act: (w) => { w.alpha.kv.push(structuredClone(w.alpha.kv.find((k) => k['title'] === 'lonely')!)); } }]); assert.deepEqual(say(assessChanges(twice.list[0]!, twice.list[1]!, { clock: twice.w.clock }), LONELY), ['conflicting', ['LISTED_TWICE']]);
});

test('a new name for the same id is a rename, and the same name with a new id is another resource', async () => {
  const kv = (w: ConnectorWorld) => w.alpha.kv.find((k) => k['title'] === 'lonely')!; const name = await reads([{}, { act: (w) => { kv(w)['title'] = 'renamed'; } }]); const r = assessChanges(name.list[0]!, name.list[1]!, { clock: name.w.clock });
  assert.deepEqual(r.changes.map((c) => [c.node, c.class, c.reasons, c.previous]), [['main/kv/renamed', 'changed', ['RENAMED'], LONELY]]);
  const id = await reads([{}, { act: (w) => { kv(w)['id'] = 'e'.repeat(32); } }]); assert.deepEqual(say(assessChanges(id.list[0]!, id.list[1]!, { clock: id.w.clock }), LONELY), ['changed', ['REPLACED']]);
});

test('added and changed resources keep their fields, and references say whether they are resolved', async () => {
  const { w, list } = await reads([{}, { act: (x) => { x.alpha.kv.push({ id: 'd'.repeat(32), title: 'fresh' }); x.alpha.settings['web']!['compatibility_date'] = '2026-12-01'; (x.alpha.settings['web']!['bindings'] as object[]).push({ type: 'kv_namespace', name: 'FRESH', namespace_id: 'd'.repeat(32) }, { type: 'r2_bucket', name: 'OPEN', bucket_name: 'web' }, { type: 'hyperdrive', name: 'PG', id: 'private-id' }); } }]);
  const r = assessChanges(list[0]!, list[1]!, { clock: w.clock }); assert.deepEqual(say(r, 'main/kv/fresh'), ['added', []]); assert.deepEqual(of(r, 'main/worker/web')?.fields.map((f) => f.field), ['bindings', 'compatibilityDate']);
  const edges = Object.fromEntries(r.references.filter((e) => e.from === 'main/worker/web').map((e) => [e.label, [e.change, e.state]])); assert.deepEqual([edges['FRESH'], edges['OPEN']], [['added', 'resolved'], ['unknown', 'configured']]);
  assert.deepEqual(r.unsupported, [{ product: 'hyperdrive', bindings: 1 }]); assert.ok(!JSON.stringify(r).includes('private-id'));
});

test('the order of the lists cannot change the report', async () => {
  const { w, list } = await reads([{}, { act: remove }, {}]); const turn = (i: Inventory): Inventory => ({ ...i, nodes: [...i.nodes].reverse(), edges: [...i.edges].reverse(), sources: [...i.sources].reverse(), gaps: [...i.gaps].reverse(), conflicts: [...i.conflicts].reverse(), coverageGaps: [...i.coverageGaps].reverse(), scopes: [...i.scopes].reverse() });
  const [a, b, c] = list as [Inventory, Inventory, Inventory]; assert.deepEqual(assessChanges(turn(a), turn(b), { clock: w.clock, second: turn(c) }), assessChanges(a, b, { clock: w.clock, second: c })); assert.deepEqual(compareInventories(turn(a), turn(b)), compareInventories(a, b));
});

test('an inventory that was changed, repeated or taken from the future is refused', async () => {
  const { w, list } = await reads([{}, { act: remove }, {}]); const [a, b, c] = list as [Inventory, Inventory, Inventory]; const fail = (x: Inventory, y: Inventory, z: Inventory | undefined, code: string): void => assert.throws(() => assessChanges(x, y, { clock: w.clock, ...(z ? { second: z } : {}) }), { code });
  fail(a, { ...b, nodes: b.nodes.slice(1) }, c, 'INVENTORY_INVALID'); fail(a, { ...b, gaps: [{ target: 'main', operation: 'kv.list', about: null, code: 'X' }] as never }, c, 'INVENTORY_INVALID'); fail(a, { ...b, complete: false }, c, 'INVENTORY_INVALID'); fail(a, { ...b, nodes: [...b.nodes, b.nodes[0]!] }, c, 'INVENTORY_INVALID');
  fail(a, { ...b, scopes: b.scopes.map((s) => ({ ...s, operations: [] })) }, c, 'INVENTORY_INVALID'); fail(a, { ...b, finishedAt: '2099-01-01T00:00:00.000Z' }, undefined, 'INVENTORY_INVALID'); fail(a, { ...b, project: 'other' }, undefined, 'INVENTORIES_NOT_COMPARABLE');
  fail(a, b, { ...b, startedAt: b.finishedAt }, 'INVENTORIES_NOT_INDEPENDENT'); fail(b, a, undefined, 'INVENTORIES_OUT_OF_ORDER');
});

test('a pair with 10,000 resources is compared with near-linear work, also around one very common binding', (t) => {
  // Work is counted, not timed: every element of a list may be read only a fixed number of times.
  const count = (size: number, hub: boolean): number => {
    let reads = 0; const watch = <T extends object>(list: T[]): T[] => new Proxy(list, { get(t, k, r) { if (typeof k === 'string' && /^\d+$/.test(k)) reads += 1; return Reflect.get(t, k, r) as unknown; } });
    const wrap = (i: Inventory): Inventory => ({ ...i, nodes: watch(i.nodes), edges: watch(i.edges) }); const at = Date.parse('2026-12-01T00:00:00.000Z');
    const [a, b, c] = [0, 5, 10].map((m, i) => wrap(syntheticInventory({ size, at: at + m * MINUTE, hub, without: i ? [7] : [] }))) as [Inventory, Inventory, Inventory]; const clock = { nowMs: () => at + 11 * MINUTE } as never;
    const start = performance.now();
    const r = assessChanges(a, b, { clock, second: c });
    if (size === 10_000) t.diagnostic(JSON.stringify({ resourcesPerSnapshot: size, hub, driftMs: Number((performance.now() - start).toFixed(2)) }));
    assert.deepEqual(r.changes.map((x) => [x.node, x.class]), [['main/kv/r000007', 'confirmed_missing'], ['main/worker/r000005', 'changed']]);
    compareInventories(a, b); impactOf(a, 'main/kv/r000001'); unreferenced(a); reconcileBindings(a.nodes.filter((n) => n.kind === 'worker').map((n) => ({ target: 'main', worker: n.name, name: 'B0', type: 'kv_namespace' })), a);
    return reads;
  };
  for (const hub of [false, true]) { const [small, large] = [count(1000, hub), count(10_000, hub)]; assert.ok(large / small < 11, `ten times the size read ${(large / small).toFixed(1)} times as much`); }
});
