import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ledgerHead } from '../../intake/index.ts';
import { VentureGraph } from './index.ts';
import { AT, fixtureWorld, PURPOSE, SCOPE, YEAR_END } from './fixtures.ts';
import { CHANGE, DISCLOSED, historical, networkFixture } from './network-fixture.ts';

const request = (effectiveAt = AT, knownAt = AT) => ({ scope: SCOPE, purpose: PURPOSE, effectiveAt, knownAt });
const criterion = { stage: { vocabulary: 'syn-stage', term: 'seed' }, market: { vocabulary: 'syn-market', term: 'northern' },
  ticket: { currency: 'CAD', atLeast: 30_000, atMost: 60_000 } } as const;
const unavailable = { state: 'unavailable' };
const options = { relations: [], maxHops: 2, limit: 8 } as const;

test('founder homonyms remain ambiguous and a reviewed key identifies only its role record', async () => {
  const { graph } = fixtureWorld(networkFixture());
  const possible = await graph.candidates({ ...request(), kind: 'founder', name: 'Fictional Founding Lead Q',
    domain: 'founding-cohort.invalid', location: null, method: 'fuzzy', vector: null });
  assert.equal(possible.state, 'ambiguous');
  if (possible.state !== 'ambiguous') return;
  assert.deepEqual(possible.candidates.map((c) => c.entity.id), ['syn-founder-north', 'syn-founder-south']);
  const exact = await graph.resolveExact({ ...request(), key: { kind: 'founder', registry: 'syn-exercise-registry', key: 'syn-founder-south' } });
  assert.equal(exact.state, 'matched');
  if (exact.state !== 'matched') return;
  assert.equal(exact.entity.id, 'syn-founder-south');
  assert.equal(exact.identities[0]?.key.key, 'syn-founder-south');
});

test('mandate discovery requires every criterion on one live and independently evidenced mandate', async () => {
  const { graph } = fixtureWorld(networkFixture());
  const q = { ...request(), kind: 'fund', mandate: criterion, limit: 10 } as const;
  const now = await graph.discover(q);
  assert.equal(now.state, 'found');
  if (now.state !== 'found') return;
  assert.deepEqual(now.matches.map((m) => m.entity.id), ['syn-fund-alpha']);
  const bundle = now.matches[0]!.mandates[0]!;
  assert.equal(bundle.entity.id, 'syn-mandate-alpha');
  assert.ok(bundle.relationship.observations[0]?.source.contentDigest);
  assert.equal(bundle.evidence.length, 3);
  assert.ok(bundle.evidence.every((f) => f.entity === 'syn-mandate-alpha'));
  const past = await graph.discover({ ...q, ...historical });
  assert.equal(past.state, 'found');
  if (past.state !== 'found') return;
  assert.deepEqual(past.matches.map((m) => m.entity.id), ['syn-fund-alpha', 'syn-fund-beta']);
  const wrongMoney = await graph.discover({ ...q, mandate: { ...criterion, ticket: { ...criterion.ticket, currency: 'USD' } } });
  assert.deepEqual(wrongMoney, { state: 'found', matches: [], more: false });
  assert.deepEqual(await graph.discover({ ...q, mandate: { ...criterion, ticket: { ...criterion.ticket, atLeast: 70_000 } } }), unavailable);
});

test('a later disclosure changes what an operating partner snapshot can show about the same valid instant', async () => {
  const { graph } = fixtureWorld(networkFixture());
  const who = { entity: 'syn-operating-steward' };
  const old = await graph.snapshot({ ...request(CHANGE - 1, AT), ...who });
  const before = await graph.snapshot({ ...request(CHANGE, DISCLOSED - 1), ...who });
  const after = await graph.snapshot({ ...request(CHANGE, DISCLOSED), ...who });
  for (const s of [old, before, after]) assert.equal(s.state, 'found');
  if (old.state !== 'found' || before.state !== 'found' || after.state !== 'found') return;
  assert.deepEqual(old.entity.aliases.map((a) => a.name), ['Fictional Pilot Steward']);
  assert.deepEqual(old.links.filter((l) => l.relation === 'operates-for').map((l) => l.to), ['syn-company-north']);
  assert.deepEqual(before.entity.aliases, []);
  assert.deepEqual(before.links.filter((l) => l.relation === 'operates-for'), []);
  assert.deepEqual(after.entity.aliases.map((a) => a.name), ['Fictional Scale Steward']);
  assert.deepEqual(after.links.filter((l) => l.relation === 'operates-for').map((l) => l.to), ['syn-company-south']);
  assert.deepEqual(after.links.filter((l) => l.relation === 'offers-service').map((l) => l.to).sort(), ['syn-service-confidential', 'syn-service-support']);
});

test('a financing explanation cites each actual hop and distinguishes reported absence from missing evidence', async () => {
  const { graph } = fixtureWorld(networkFixture());
  const q = { ...request(), ...options, from: 'syn-startup-demo', to: 'syn-investor-lattice' };
  const path = await graph.explain(q);
  assert.equal(path.state, 'found');
  if (path.state !== 'found') return;
  assert.deepEqual(path.direct, []);
  assert.deepEqual(path.paths.map((p) => p.steps.map((s) => [s.direction, s.link.relation])), [[['out', 'raised-in'], ['out', 'financed-by']]]);
  assert.ok(path.paths[0]!.steps.every((s) => s.link.observations.every((o) => o.source.locator.first === 2)));
  assert.deepEqual(await graph.explain({ ...q, knownAt: DISCLOSED - 1 }), { state: 'found', direct: [], paths: [], more: false });
  const no = await graph.explain({ ...q, from: 'syn-round-demo', to: 'syn-fund-beta' });
  assert.equal(no.state, 'found');
  if (no.state !== 'found') return;
  assert.deepEqual(no.direct.map((l) => l.presence), ['absent']);
  assert.deepEqual(no.paths, []);
  const reverse = await graph.explain({ ...q, from: q.to, to: q.from });
  assert.equal(reverse.state, 'found');
  if (reverse.state === 'found') assert.deepEqual(reverse.paths[0]?.steps.map((s) => s.direction), ['in', 'in']);
  assert.deepEqual(await graph.explain({ ...q, relations: ['advises'] }), { state: 'found', direct: [], paths: [], more: false });
});

test('withdrawal during explanation suppresses the response, and an external checkpoint protects a restored seed', async () => {
  const seed = networkFixture(), w = fixtureWorld(seed);
  const q = { ...request(), ...options, from: 'syn-startup-demo', to: 'syn-investor-lattice' };
  w.control.onRead = (n) => { if (n === 2) w.revoke('syn-network-edge-closed-financing'); };
  assert.deepEqual(await w.graph.explain(q), unavailable);
  w.control.onRead = null;
  assert.deepEqual(await w.graph.explain(q), { state: 'found', direct: [], paths: [], more: false });
  const anchor = ledgerHead(w.control.ledger), withheld = w.control.ledger;
  const host = { current: async () => ({ ...(await w.host.current())!, withdrawalHead: anchor }) };
  const restored = new VentureGraph(networkFixture(), host, w.clock);
  w.control.ledger = [];
  assert.deepEqual(await restored.explain(q), unavailable);
  w.control.ledger = withheld;
  assert.deepEqual(await restored.explain(q), { state: 'found', direct: [], paths: [], more: false });
});

test('undisclosed entities and services leave the same projection as missing ones', async () => {
  const w = fixtureWorld(networkFixture());
  w.control.decisions = w.control.decisions.filter((d) => d.sourceKey !== 'syn-network-service-confidential');
  const hidden = { ...request(), entity: 'syn-service-confidential' };
  assert.deepEqual(await w.graph.snapshot(hidden), await w.graph.snapshot({ ...hidden, entity: 'syn-never-seen' }));
  const visible = await w.graph.snapshot({ ...request(), entity: 'syn-operating-steward' });
  assert.doesNotMatch(JSON.stringify(visible), /confidential|private-service/);
  const q = { ...request(), ...options, from: 'syn-operating-steward' };
  assert.deepEqual(await w.graph.explain({ ...q, to: 'syn-service-confidential' }), await w.graph.explain({ ...q, to: 'syn-never-seen' }));
});

test('financing observations preserve unknown currency and retain a later conflicting date', async () => {
  const { graph } = fixtureWorld(networkFixture());
  const q = { ...request(CHANGE, DISCLOSED), entity: 'syn-round-demo', metric: 'financing-date' };
  assert.equal((await graph.evidence(q)).state, 'recorded');
  const conflict = await graph.evidence({ ...q, knownAt: DISCLOSED + 1 });
  assert.equal(conflict.state, 'conflicted');
  if (conflict.state === 'conflicted') assert.equal(conflict.observations.length, 2);
  assert.equal((await graph.evidence({ ...q, metric: 'financing-amount' })).state, 'uncertain');
  const s = await graph.snapshot({ ...request(), entity: 'syn-startup-demo' });
  assert.equal(s.state, 'found');
  if (s.state === 'found') assert.ok(s.links.some((l) => l.relation === 'has-milestone' && l.presence === 'present'));
});

test('conflicts within one currency remain visible in a mixed-currency observation set', async () => {
  const seed = networkFixture();
  const cad = seed.facts.find((row) => row.id === 'syn-fact-ticket-one')!;
  seed.facts.push({ ...cad, id: 'syn-network-extra-usd-ticket', value: { kind: 'amount', minorUnits: 300_000, currency: 'USD' } });
  const { graph } = fixtureWorld(seed);
  const result = await graph.evidence({ ...request(YEAR_END - 1), entity: 'syn-fund-alpha', metric: 'ticket-size' });
  assert.equal(result.state, 'conflicted');
  if (result.state === 'conflicted') assert.equal(result.observations.length, 3);
});

test('explanations keep contradictions without traversing the disputed link', async () => {
  const seed = networkFixture();
  const claim = seed.links.find((row) => row.id === 'syn-network-edge-closed-financing')!;
  seed.links.push({ ...claim, id: 'syn-network-counterclaim', stance: 'absent' });
  const { graph } = fixtureWorld(seed);
  const q = { ...request(), ...options, from: 'syn-round-demo', to: 'syn-investor-lattice' };
  const direct = await graph.explain(q);
  assert.equal(direct.state, 'found');
  if (direct.state === 'found') {
    assert.equal(direct.direct[0]?.presence, 'conflicted');
    assert.equal(direct.direct[0]?.observations.length, 2);
    assert.deepEqual(direct.paths, []);
  }
  assert.deepEqual(await graph.explain({ ...q, from: 'syn-startup-demo' }), { state: 'found', direct: [], paths: [], more: false });
});

test('withdrawn mandate evidence cannot qualify a discovery, even when the mandate link still stands', async () => {
  const w = fixtureWorld(networkFixture());
  const q = { ...request(), kind: 'fund', mandate: criterion, limit: 1 } as const;
  const before = await w.graph.discover(q);
  assert.equal(before.state, 'found');
  if (before.state === 'found') assert.deepEqual([before.matches.length, before.more], [1, false]);
  w.control.onRead = (n) => { if (n === 2) w.revoke('syn-network-fact-syn-mandate-alpha-size'); };
  w.control.reads = 0;
  assert.deepEqual(await w.graph.discover(q), unavailable);
  w.control.onRead = null;
  assert.deepEqual(await w.graph.discover(q), { state: 'found', matches: [], more: false });
  const retained = await w.graph.links({ ...request(), entity: 'syn-fund-alpha', direction: 'out', relation: 'holds-mandate' });
  assert.equal(retained.state, 'recorded');
});

test('discovery and snapshots replay identically when a seed arrives in a different order', async () => {
  const w = fixtureWorld(networkFixture());
  const seed = networkFixture();
  for (const rows of [seed.entities, seed.aliases, seed.identities, seed.facts, seed.links]) rows.reverse();
  const reversed = new VentureGraph(seed, w.host, w.clock);
  const a = { ...request(CHANGE - 1), kind: 'fund', mandate: criterion, limit: 1 } as const;
  const b = { ...request(), entity: 'syn-operating-steward' };
  const expected = await w.graph.discover(a);
  assert.equal(expected.state, 'found');
  if (expected.state === 'found') assert.equal(expected.more, true);
  assert.deepEqual(await reversed.discover(a), expected);
  assert.deepEqual(await reversed.snapshot(b), await w.graph.snapshot(b));
});
