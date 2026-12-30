import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmark, measure } from './benchmark.ts';
import { allow, candidate, mockedPort, observed, request, served } from './fixtures.ts';
import { matchInvestors } from './match.ts';
import type { Candidate, Request, Snapshot } from './contract.ts';

async function run(rows: Candidate[], query = request()) {
  const result = await matchInvestors(query, mockedPort(served(query, rows)));
  assert.equal(result.status, 'evaluated');
  return result;
}

const shortlist = (...ids: string[]): Request => request({ scope: { kind: 'shortlist', id: 'list-1', revision: 'r1', ids } });

test('hard gates apply before any scorer and explain inclusions and exclusions with revisions', async () => {
  const query = request();
  const badStage = candidate('a-stage', query, query.preferences);
  const badIndustry = candidate('b-industry', query, query.preferences);
  const badGeography = candidate('c-geography', query, query.preferences);
  const badCheque = candidate('d-cheque', query, query.preferences);
  const excluded = candidate('e-excluded', query, query.preferences);
  const conditions = candidate('f-conditions', query, query.preferences);
  badStage.facts.stage = [observed(allow('pre-seed'))];
  badIndustry.facts.industry = [observed(allow('education'))];
  badGeography.facts.geography = [observed(allow('country:US'))];
  badCheque.facts.cheque = [observed({ basis: 'initial', min: 2, max: 400_000, currency: 'CAD' })];
  excluded.facts.mandate = [observed('excluded')];
  conditions.facts.conditions = [observed({ allow: [], exclude: ['lead'], exhaustive: false })];
  const result = await run([badStage, badIndustry, badGeography, badCheque, excluded, conditions, candidate('good')]);
  assert.deepEqual(result.decisions.map(d => d.verdict), [...Array(6).fill('ineligible'), 'eligible']);
  assert.deepEqual(result.decisions.slice(0, 6).map(d => d.checks.find(c => c.verdict === 'ineligible')?.field),
    ['stage', 'industry', 'geography', 'cheque', 'mandate', 'conditions']);
  for (const check of result.decisions.flatMap(d => d.checks)) assert.deepEqual(check.sources, [{ id: 'synthetic-mandates', revision: 'r1' }]);
  assert.ok(result.rankings.every(r => r.entries.length === 1 && r.entries[0]!.routeId === 'good'));
});

test('currency, lifetime, worded ranges and geographic taxonomy are non-comparable', async () => {
  const currency = candidate('a');
  currency.facts.cheque = [observed({ basis: 'initial', min: 1, max: 2_000_000, currency: 'USD' })];
  const lifetime = candidate('b');
  lifetime.facts.cheque = [observed({ basis: 'lifetime' })];
  const region = candidate('c');
  region.facts.geography = [observed(allow('region:north-america'))];
  const worded = candidate('d');
  worded.facts.cheque = [observed({ basis: 'worded' })];
  const result = await run([currency, lifetime, region, worded]);
  assert.ok(result.decisions.every(d => d.verdict === 'unknown'));
  assert.deepEqual(result.decisions.map(d => d.checks.find(c => c.verdict === 'unknown')?.reason),
    ['currency-not-comparable', 'cheque-not-comparable', 'geography-not-comparable', 'cheque-not-comparable']);
});

test('old, future-observed, and future-effective observations are excluded by point-in-time query', async () => {
  const row = candidate('a');
  row.facts.stage = [observed(allow('pre-seed'), { effectiveTo: '2026-03-20T00:00:00.000Z' }),
    observed(allow('seed'), { effectiveFrom: '2026-03-20T00:00:00.000Z', source: { id: 'synthetic-mandates', revision: 'r2' } }),
    observed(allow('pre-seed'), { observedAt: '2026-04-02T00:00:00.000Z' }),
    observed(allow('pre-seed'), { effectiveFrom: '2026-04-02T00:00:00.000Z' })];
  const result = await run([row]);
  assert.equal(result.decisions[0]?.verdict, 'eligible');
  assert.deepEqual(result.decisions[0]?.checks.find(c => c.field === 'stage')?.sources, [{ id: 'synthetic-mandates', revision: 'r2' }]);
  const earlier = await run([row], request({ asOf: '2026-03-19T00:00:00.000Z' }));
  assert.equal(earlier.decisions[0]?.verdict, 'ineligible');
});

test('stale evidence, genuine conflicts, announcements, plans and denied sources cannot qualify', async () => {
  const stale = candidate('a');
  stale.facts.mandate = [observed('in-scope', { observedAt: '2025-12-01T00:00:00.000Z' })];
  const conflicted = candidate('b');
  conflicted.facts.mandate.push(observed('excluded'));
  const announcement = candidate('c');
  announcement.facts.mandate = [observed('in-scope', { kind: 'announcement' }), observed('in-scope', { status: 'plan' })];
  const denied = candidate('d');
  denied.facts.mandate = [observed('in-scope', { rights: 'denied', source: { id: 'synthetic-mandates', revision: 'hidden-revision' } })];
  const result = await run([stale, conflicted, announcement, denied]);
  assert.deepEqual(result.decisions.map(d => d.checks[0]?.reason), ['stale-statement', 'conflicting-mandates', 'no-current-actual-mandate', 'no-current-authorized-statement']);
  assert.ok(result.decisions.every(d => d.verdict === 'unknown'));
  assert.ok(!JSON.stringify(result).includes('hidden-revision'));
});

test('authorization is checked before row validation and page output never includes foreign or unserved data', async () => {
  const q = request();
  const good = candidate('on-page');
  const foreign = { ...candidate('foreign'), tenantId: 'other-tenant' };
  const denied = { ...candidate('denied'), access: 'denied' as const };
  const unserved = candidate('unserved');
  const unknownConsent = { ...candidate('no-consent'), consent: 'missing' as const };
  const snap = served(q, [good, foreign, denied, unserved, unknownConsent]);
  snap.servedIds = snap.servedIds.filter(x => x !== unserved.routeId);
  const result = await matchInvestors(q, mockedPort(snap));
  assert.equal(result.status, 'evaluated');
  assert.deepEqual(result.decisions.map(d => d.routeId), ['on-page']);
  for (const name of ['foreign', 'denied', 'unserved', 'no-consent']) assert.ok(!JSON.stringify(result).includes(name));
});

test('shortlist refuses missing, consent-withdrawn and hidden entries with one response shape', async () => {
  const q = shortlist('visible', 'second');
  for (const row of [undefined, { ...candidate('second', q), access: 'denied' as const },
    { ...candidate('second', q), consent: 'withdrawn' as const }, { ...candidate('second', q), tenantId: 'another-tenant' }]) {
    const snap = served(q, row ? [candidate('visible', q), row] : [candidate('visible', q)]);
    assert.deepEqual(await matchInvestors(q, mockedPort(snap)), { status: 'denied' });
  }
  const result = await matchInvestors(q, mockedPort(served(q, [candidate('visible', q), candidate('second', q), candidate('extraneous', q)])));
  assert.equal(result.status, 'evaluated');
  assert.deepEqual(result.decisions.map(d => d.routeId), ['second', 'visible']);
});

test('refuses scope or tenant drift and a failed final authorization check before scoring', async () => {
  const q = request();
  const snap = served(q, [candidate('visible')]);
  assert.deepEqual(await matchInvestors({ ...q, scope: { ...q.scope, revision: 'rev-2' } }, mockedPort(snap)), { status: 'denied' });
  assert.deepEqual(await matchInvestors({ ...q, tenantId: 'other-tenant' }, mockedPort(snap)), { status: 'denied' });
  let calls = 0;
  const result = await matchInvestors(q, { ...mockedPort(snap), async confirm(_, epoch) {
    assert.equal(epoch, 'synthetic-epoch');
    return false;
  } }, [{ id: 'probe', score: () => { calls++; return 0; } }]);
  assert.deepEqual(result, { status: 'denied' });
  assert.equal(calls, 0);
});

test('same vehicle aliases collapse, distinct vehicles retain decisions, one manager occupies one rank', async () => {
  const a = candidate('a');
  const alias = { ...a, routeId: 'alias' };
  const second = { ...candidate('second'), managerId: a.managerId };
  const result = await run([alias, second, a, candidate('other')]);
  assert.deepEqual(result.decisions.map(d => d.routeId), ['a', 'other', 'second']);
  assert.ok(result.rankings.every(r => r.entries.map(e => e.routeId).join(',') === 'a,other'));
  assert.deepEqual(await run([second, a, alias, candidate('other')]), result);
});

test('identifier collisions abstain without exposing conflicting evidence', async () => {
  const a = candidate('a');
  const result = await run([a, { ...candidate('other'), routeId: a.routeId }, { ...a, routeId: 'alias' }]);
  assert.deepEqual(result.decisions, []);
  assert.equal(result.unresolvedIdentities, 2);
  assert.ok(result.rankings.every(r => !r.entries.length));
});

test('malformed boundary records fail closed and denied, absent, unknown and error remain distinct', async () => {
  assert.deepEqual(await matchInvestors(request({ asOf: '2026-02-31T00:00:00.000Z' }), mockedPort({ status: 'absent' })), { status: 'invalid' });
  assert.deepEqual(await matchInvestors(shortlist('same', 'same'), mockedPort({ status: 'absent' })), { status: 'invalid' });
  const bad = { ...served(request(), [candidate('a')]), contract: 'stale' } as unknown as Snapshot;
  assert.deepEqual(await matchInvestors(request(), mockedPort(bad)), { status: 'error' });
  for (const status of ['denied', 'absent', 'unknown', 'error'] as const) {
    assert.deepEqual(await matchInvestors(request(), mockedPort({ status })), { status });
  }
});

test('disclosed preferences change supported scores, irrelevant hidden fields do not change output', async () => {
  const q = request();
  const row = candidate('a', q, ['storage']);
  const other = candidate('b', q, ['solar']);
  const original = await run([row, other]);
  const hidden = { ...candidate('inaccessible'), access: 'denied' as const, privateUnrelatedField: 'synthetic-noise' };
  const withUnrelatedField = { ...row, privateUnrelatedField: 'unrelated' };
  assert.deepEqual(await run([other, hidden, withUnrelatedField]), original);
  assert.deepEqual(original.rankings.find(r => r.scorer === 'lexical')?.entries.map(e => e.routeId), ['b', 'a']);
  assert.deepEqual(original.rankings.find(r => r.scorer === 'semantic-concepts')?.entries.map(e => e.routeId), ['a', 'b']);
  const adjusted = await run([row, other], request({ preferences: ['solar'] }));
  assert.equal(adjusted.rankings.find(r => r.scorer === 'semantic-concepts')?.entries[0]?.routeId, 'b');
});

test('fixture report is deterministic, and denominator preserves empty outcomes', async () => {
  const report = await benchmark();
  assert.equal(report.safetyGate, true);
  assert.deepEqual(await benchmark(), report);
  for (const stratum of report.strata) {
    assert.equal(stratum.scores.length, 5);
    assert.ok(stratum.scores.every(s => s.falseEligibility === 0 && s.leaks === 0 && s.eligibleRecallAtK === 0.5));
    assert.ok(stratum.scores.every(s => s.abstentionRate === 1 / 6 && s.coverage === 5 / 6));
  }
  assert.notEqual(report.strata[1]?.scores.find(s => s.scorer === 'semantic-concepts')?.ndcgAtK,
    report.strata[1]?.scores.find(s => s.scorer === 'fixed-linear-ltr')?.ndcgAtK);
  const labels = [{ routeId: 'lost-route', vehicleId: 'lost', managerId: 'lost-manager', grade: 1, verdict: 'eligible' as const, segment: 'synthetic' }];
  assert.equal(measure({ status: 'denied' }, labels, 'lexical', 2).abstentionRate, 1);
  assert.equal(measure({ status: 'denied' }, labels, 'lexical', 2).eligibleRecallAtK, 0);
});

test('measurement counts false eligibility and out-of-scope exposures as separate failures', async () => {
  const row = candidate('a');
  const result = await run([row]);
  const label = { routeId: row.routeId, vehicleId: row.vehicleId, managerId: row.managerId, grade: 0,
    verdict: 'ineligible' as const, segment: 'synthetic' };
  const falseEligibility = measure(result, [label], 'hard-policy', 2);
  assert.equal(falseEligibility.falseEligibility, 1);
  assert.equal(falseEligibility.falseRanked, 1);
  assert.equal(falseEligibility.leaks, 0);
  assert.equal(measure(result, [{ ...label, routeId: 'different-route' }], 'hard-policy', 2).leaks, 1);
});
