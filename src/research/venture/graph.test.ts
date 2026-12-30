import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendRevocation } from '../../intake/index.ts';
import { VentureGraph, type EvidenceQuery } from './index.ts';
import { compareMatchers, fixture, fixtureWorld, AT, YEAR_END, SCOPE, PURPOSE } from './fixtures.ts';

const q = (entity: string, metric: EvidenceQuery['metric'], effectiveAt = AT, knownAt = AT): EvidenceQuery =>
  ({ scope: SCOPE, purpose: PURPOSE, entity, metric, effectiveAt, knownAt });
const when = (effectiveAt = AT, knownAt = AT) => ({ scope: SCOPE, purpose: PURPOSE, effectiveAt, knownAt });
const unavailable = { state: 'unavailable' } as const;

test('a renamed manager retains its reviewed key while same-brand funds and vehicles stay separate', async () => {
  const { graph } = fixtureWorld();
  const identity = { kind: 'manager', registry: 'syn-registry', key: 'syn-manager-key' } as const;
  const before = await graph.resolveExact({ ...when(AT - 10_000), key: identity });
  const after = await graph.resolveExact({ ...when(), key: identity });
  assert.equal(before.state, 'matched');
  assert.equal(after.state, 'matched');
  if (before.state !== 'matched' || after.state !== 'matched') return;
  assert.equal(after.entity.id, before.entity.id);
  assert.deepEqual(before.entity.aliases.map(alias => alias.name), ['Netravo Management']);
  assert.deepEqual(after.entity.aliases.map(alias => alias.name), ['Netravo Stewardship']);
  const manager = await graph.links({ ...when(), entity: after.entity.id, relation: 'managed-by', direction: 'in' });
  assert.equal(manager.state, 'recorded');
  if (manager.state !== 'recorded') return;
  assert.deepEqual(manager.links.map(link => link.from).sort(), ['syn-fund-alpha', 'syn-fund-beta']);
  const vehicle = await graph.links({ ...when(), entity: 'syn-vehicle-alpha', relation: 'vehicle-of', direction: 'out' });
  assert.equal(vehicle.state, 'recorded');
  if (vehicle.state !== 'recorded') return;
  assert.deepEqual(vehicle.links.map(link => [link.from, link.to]), [['syn-vehicle-alpha', 'syn-fund-alpha']]);
  assert.deepEqual(await graph.resolveExact({ ...when(), key: { ...identity, key: 'Netravo Stewardship' } }), unavailable);
});

test('effective and observed times are independent and an expired mandate is not current', async () => {
  const { graph } = fixtureWorld();
  const historic = await graph.evidence(q('syn-fund-alpha', 'mandate-market', YEAR_END - 1));
  assert.equal(historic.state, 'recorded');
  assert.deepEqual(await graph.evidence(q('syn-fund-alpha', 'mandate-market', YEAR_END)), { state: 'unknown' });
  // An old period using only what an analyst knew then is different from today's view of that period.
  assert.deepEqual(await graph.evidence(q('syn-fund-beta', 'mandate-market', YEAR_END - 1, YEAR_END - 1)), { state: 'unknown' });
  assert.equal((await graph.evidence(q('syn-fund-beta', 'mandate-market', YEAR_END - 1))).state, 'recorded');
  assert.deepEqual(await graph.evidence(q('syn-fund-alpha', 'mandate-market', AT, AT + 1)), unavailable);
});

test('contradictory claims retain both revisions and no currency or missing amount is inferred', async () => {
  const { graph } = fixtureWorld();
  const conflict = await graph.evidence(q('syn-fund-alpha', 'ticket-size', YEAR_END - 1));
  assert.equal(conflict.state, 'conflicted');
  if (conflict.state !== 'conflicted') return;
  assert.deepEqual(new Set(conflict.observations.map(row => row.source.revision)), new Set(['syn-forecast-a', 'syn-forecast-b']));
  assert.deepEqual(conflict.observations.map(row => row.value).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1),
    [{ kind: 'amount', minorUnits: 150_000, currency: 'CAD' }, { kind: 'amount', minorUnits: 200_000, currency: 'CAD' }]);
  const unknown = await graph.evidence(q('syn-fund-beta', 'ticket-size'));
  assert.equal(unknown.state, 'uncertain');
  if (unknown.state !== 'uncertain') return;
  assert.deepEqual(unknown.observations[0]?.value, { kind: 'amount', minorUnits: null, currency: null });
});

test('an advisor moves while its original affiliation remains visible in yesterday’s view', async () => {
  const { graph } = fixtureWorld();
  const read = (effectiveAt: number) => graph.links({ ...when(effectiveAt), entity: 'syn-advisor', relation: 'affiliated-with', direction: 'out' });
  const old = await read(YEAR_END - 1);
  const recent = await read(YEAR_END);
  assert.equal(old.state, 'recorded');
  assert.equal(recent.state, 'recorded');
  if (old.state !== 'recorded' || recent.state !== 'recorded') return;
  assert.deepEqual([old.links[0]?.to, recent.links[0]?.to], ['syn-company-north', 'syn-company-south']);
});

test('duplicate exact registry links conflict and soft matches remain candidates even at maximum similarity', async () => {
  const { graph } = fixtureWorld();
  const collision = { kind: 'fund', registry: 'syn-register-b', key: 'syn-reused-ref' } as const;
  const linked = await graph.resolveExact({ ...when(), key: collision });
  assert.equal(linked.state, 'conflicted');
  const possible = await graph.candidates({ ...when(), kind: 'fund', name: 'Odrinel Growth', domain: 'odrinel.invalid', location: null, vector: null, method: 'fuzzy' });
  assert.equal(possible.state, 'ambiguous');
  if (possible.state !== 'ambiguous') return;
  assert.deepEqual(possible.candidates.map(item => item.entity.id).sort(), ['syn-fund-alpha', 'syn-fund-beta']);
  assert.ok(possible.candidates.every(item => item.score === 1));
  assert.equal(await graph.resolveExact({ ...when(), key: collision }).then(x => x.state), 'conflicted');
});

test('revocation during candidate ranking withholds output, deletes derived links and cannot be rolled back', async () => {
  const w = fixtureWorld();
  const request = { ...when(), kind: 'company', name: 'Ternvale North', domain: 'ternvale.invalid', location: null, vector: null, method: 'fuzzy' } as const;
  assert.equal((await w.graph.candidates(request)).state, 'candidates');
  const old = w.control.ledger;
  w.control.onRead = n => { if (n === 2) w.revoke('syn-source-company-north'); };
  w.control.reads = 0;
  assert.deepEqual(await w.graph.candidates(request), unavailable);
  w.control.onRead = null;
  assert.deepEqual(await w.graph.evidence(q('syn-company-north', 'focus')), unavailable);
  const after = await w.graph.links({ ...when(), entity: 'syn-advisor', relation: 'affiliated-with', direction: 'out' });
  assert.equal(after.state, 'recorded');
  assert.deepEqual(await w.graph.links({ ...when(YEAR_END - 1), entity: 'syn-advisor', relation: 'affiliated-with', direction: 'out' }), { state: 'unknown' });
  const reopened = new VentureGraph(fixture(), w.host, w.clock);
  assert.deepEqual(await reopened.candidates(request), unavailable);
  w.control.ledger = old;
  assert.deepEqual(await w.graph.candidates(request), unavailable);
  assert.deepEqual(await reopened.candidates(request), unavailable);
});

test('hidden sources, wrong purpose and unreviewed revisions reveal no counts, aliases or entity existence', async () => {
  const w = fixtureWorld();
  assert.deepEqual(await w.graph.evidence(q('syn-hidden', 'focus')), await w.graph.evidence(q('syn-nonexistent', 'focus')));
  assert.deepEqual(await w.graph.evidence({ ...q('syn-company-north', 'focus'), purpose: 'venture-training' }), unavailable);
  assert.deepEqual(await w.graph.evidence({ ...q('syn-company-north', 'focus'), scope: 'syn-other-project' }), unavailable);
  assert.deepEqual(await w.graph.evidence({ ...q('syn-hidden', 'focus'), scope: 'syn-other-project' }), unavailable);
  const saved = w.control.decisions;
  w.control.decisions = saved.filter(one => one.revision !== 'syn-forecast-b');
  const result = await w.graph.evidence(q('syn-fund-alpha', 'ticket-size', YEAR_END - 1));
  assert.equal(result.state, 'recorded');
  assert.doesNotMatch(JSON.stringify(result), /syn-forecast-b/);
  w.control.decisions = saved;
  // Withdrawal by content digest reaches copies with a different source key.
  w.control.ledger = appendRevocation([], { sourceKey: 'syn-another-copy', contentDigest: fixture().entities.find(one => one.id === 'syn-company-north')!.source.contentDigest, uses: 'all', at: new Date(AT).toISOString(), actor: 'syn-custodian', reason: 'synthetic withdrawal' });
  assert.deepEqual(await w.graph.evidence(q('syn-company-north', 'focus')), unavailable);
});

test('synthetic matching comparison is reproducible and exposes ambiguity and stale candidates', async () => {
  const a = await compareMatchers(), b = await compareMatchers();
  assert.deepEqual(a, b);
  assert.ok(a.exact.truePositive > 0);
  assert.equal(a.exact.falsePositive, 0);
  assert.ok(a.fuzzy.ambiguous > 0);
  assert.ok(a.semantic.truePositive > 0);
  assert.ok(a.exact.automaticMerges + a.fuzzy.automaticMerges + a.semantic.automaticMerges === 0);
});

test('malformed dates, dangling references and implicit cross-scope joins fail before lookup', () => {
  const w = fixtureWorld();
  const broken = fixture();
  broken.facts[0]!.effectiveTo = broken.facts[0]!.effectiveFrom;
  assert.throws(() => new VentureGraph(broken, w.host, w.clock), { code: 'VENTURE_GRAPH_INVALID' });
  const dangling = fixture();
  dangling.links[0]!.to = 'syn-missing';
  assert.throws(() => new VentureGraph(dangling, w.host, w.clock), { code: 'VENTURE_GRAPH_INVALID' });
  const mixed = fixture();
  mixed.entities.find(e => e.id === mixed.links[0]!.to)!.scope = 'syn-other-project';
  assert.throws(() => new VentureGraph(mixed, w.host, w.clock), { code: 'VENTURE_GRAPH_INVALID' });
});

test('contradictory deadlines stay visible and different currencies and forecast values stay uncertain', async () => {
  const w = fixtureWorld();
  const dates = await w.graph.evidence(q('syn-programme', 'programme-deadline'));
  assert.equal(dates.state, 'conflicted');
  if (dates.state !== 'conflicted') return;
  assert.equal(dates.observations.length, 2);
  assert.equal((await w.graph.evidence(q('syn-fund-alpha', 'fund-size'))).state, 'uncertain');
  const seed = fixture();
  const other = seed.facts.find(row => row.id === 'syn-fact-ticket-two')!;
  assert.ok(other.value.kind === 'amount');
  other.value.currency = 'USD';
  const graph = new VentureGraph(seed, w.host, w.clock);
  assert.equal((await graph.evidence(q('syn-fund-alpha', 'ticket-size', YEAR_END - 1))).state, 'uncertain');
});

test('withdrawing the review blocks the exact key without erasing independently permitted aliases', async () => {
  const w = fixtureWorld();
  const key = { kind: 'company', registry: 'syn-registry', key: 'syn-north-key' } as const;
  const exact = { ...when(), key };
  const maybe = { ...when(), kind: 'company', name: 'Ternvale North', domain: 'ternvale.invalid', location: null, vector: null, method: 'fuzzy' } as const;
  assert.equal((await w.graph.resolveExact(exact)).state, 'matched');
  w.revoke('syn-source-review-north');
  assert.deepEqual(await w.graph.resolveExact(exact), unavailable);
  assert.equal((await w.graph.candidates(maybe)).state, 'candidates');
  // Permission expiry is checked at release, even for a historical query.
  w.control.now = AT + 86_400_000;
  assert.deepEqual(await w.graph.candidates({ ...maybe, effectiveAt: YEAR_END, knownAt: YEAR_END }), unavailable);
});

test('output is independent of seed ordering, and excluding a private lookalike leaves the same candidate projection', async () => {
  const w = fixtureWorld();
  const request = { ...when(), kind: 'company', name: 'Ternvale North', domain: 'ternvale.invalid', location: null,
    vector: { version: 'synthetic-concepts/1', values: [4, 2, 0, 0] }, method: 'semantic' } as const;
  const baseline = await w.graph.candidates(request);
  const seed = fixture();
  seed.entities = seed.entities.filter(one => one.id !== 'syn-hidden').reverse();
  seed.identities = seed.identities.filter(one => one.entity !== 'syn-hidden').reverse();
  seed.aliases = seed.aliases.filter(one => one.entity !== 'syn-hidden').reverse();
  seed.facts = seed.facts.filter(one => one.entity !== 'syn-hidden').reverse();
  seed.links.reverse();
  const alternate = new VentureGraph(seed, w.host, w.clock);
  assert.deepEqual(await alternate.candidates(request), baseline);
  assert.doesNotMatch(JSON.stringify(baseline), /syn-hidden/);
  const other = { ...request, domain: null, location: null };
  assert.deepEqual(await alternate.candidates(other), unavailable);
});

test('a different project grant does not authorize even an otherwise reviewed source revision', async () => {
  const w = fixtureWorld();
  w.control.decisions = w.control.decisions.map(one => ({ ...one, project: 'syn-other-project' }));
  assert.deepEqual(await w.graph.evidence(q('syn-company-north', 'focus')), unavailable);
});

test('both the identity assertion and its review need live rights and the review must already be known', async () => {
  const w = fixtureWorld();
  const exact = { ...when(), key: { kind: 'company', registry: 'syn-registry', key: 'syn-north-key' } } as const;
  const seed = fixture();
  seed.identities.find(row => row.key.key === 'syn-north-key')!.reviewedAt = AT;
  const graph = new VentureGraph(seed, w.host, w.clock);
  assert.deepEqual(await graph.resolveExact({ ...exact, knownAt: AT - 1 }), unavailable);
  assert.equal((await graph.resolveExact(exact)).state, 'matched');
  w.control.decisions = w.control.decisions.filter(one => one.sourceKey !== 'syn-source-review-north');
  assert.deepEqual(await graph.resolveExact(exact), unavailable);
});

test('a valid unrelated revocation does not erase a visible result and a forked ledger fails closed', async () => {
  const w = fixtureWorld();
  const req = q('syn-company-north', 'focus');
  const expected = await w.graph.evidence(req);
  w.control.reads = 0;
  w.control.onRead = n => { if (n === 2) w.revoke('syn-source-company-south'); };
  assert.deepEqual(await w.graph.evidence(req), expected);
  w.control.onRead = null;
  w.control.ledger = appendRevocation([], { sourceKey: 'syn-another-copy', uses: 'all', at: new Date(AT).toISOString(),
    actor: 'syn-custodian', reason: 'valid but different lineage' });
  assert.deepEqual(await w.graph.evidence(req), unavailable);
});
