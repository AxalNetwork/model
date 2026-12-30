import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmark } from './benchmark.ts';
import { shiftMonth } from './contract.ts';
import type { Observation, Snapshot } from './contract.ts';
import { amount, holding, observation, query, ratio, served, syntheticPort } from './fixtures.ts';
import { monitorPortfolio } from './monitor.ts';

const q = query();
const h = holding(q);
const report = (rows: Observation[], request = q) => monitorPortfolio(request, syntheticPort(served(request, [h], rows)));
async function evaluated(rows: Observation[], request = q) {
  const result = await report(rows, request);
  assert.equal(result.status, 'evaluated');
  return result;
}
const recent = (month: number) => shiftMonth(q.period, -month);
const historic = () => Array.from({ length: 18 }, (_, i) => observation(h, recent(i + 1), amount(200_000)));

function metric(result: Awaited<ReturnType<typeof evaluated>>, name = 'revenue') {
  const found = result.holdings[0]?.metrics.find(m => m.metric === name);
  assert.ok(found);
  return found;
}

test('missing before the reporting deadline is pending, then late, and never low performance', async () => {
  const missing = await evaluated(historic(), { ...q, asOf: '2026-07-07' });
  assert.equal(metric(missing).current.state, 'pending');
  assert.equal(missing.drafts.length, 0);
  const late = await evaluated(historic(), { ...q, asOf: '2026-07-08' });
  assert.equal(metric(late).current.state, 'late');
  assert.equal(metric(late).periodChange, null);
  assert.ok(late.drafts.every(d => d.signals.every(s => s.kind === 'data-quality')));
  const received = await evaluated([observation(h, q.period, amount(220_000), { knownOn: '2026-07-09' })]);
  const now = metric(received).current;
  assert.equal(now.state, 'available');
  assert.equal(now.reportedLate, true);
  assert.equal(now.firstReportedOn, '2026-07-09');
});

test('corrections apply only once visible and duplicate or reordered arrivals replay identically', async () => {
  const a = observation(h, q.period, amount(50_000));
  const b = { ...a, id: 'correction', replaces: a.id, knownOn: '2026-07-12', reading: amount(200_000), source: { id: 'monthly', revision: 'r2' } };
  const before = await evaluated([b, a]);
  const after = await evaluated([b, a, b], { ...q, asOf: '2026-07-12' });
  assert.equal(metric(before).assessments.threshold.status, 'deviation');
  assert.equal(metric(after).assessments.threshold.status, 'within-band');
  const point = metric(after).current;
  assert.equal(point.state, 'available');
  assert.equal(point.reportedLate, false);
  assert.deepEqual(point.evidence.map(e => e.source.revision), ['r2']);
  assert.deepEqual(after, await evaluated([a, b], { ...q, asOf: '2026-07-12' }));
});

test('independent disagreement and forked or cyclic revisions abstain', async () => {
  const a = observation(h, q.period, amount(50_000));
  const b = observation(h, q.period, amount(210_000), { id: 'other', source: { id: 'secondary', revision: 'r1' } });
  const independent = metric(await evaluated([a, b]));
  assert.equal(independent.current.state, 'conflicting');
  assert.equal(independent.current.evidence.length, 2);
  const fork = [{ ...a, id: 'b', replaces: a.id }, { ...a, id: 'c', replaces: a.id }];
  assert.equal(metric(await evaluated([a, ...fork])).current.state, 'conflicting');
  assert.equal(metric(await evaluated([{ ...a, replaces: 'b' }, { ...a, id: 'b', replaces: a.id }])).current.state, 'conflicting');
});

test('a withdrawal or unreadable correction never resurrects the earlier value', async () => {
  const a = observation(h, q.period, amount(50_000));
  for (const kind of ['withdrawn', 'unreadable', 'stale'] as const) {
    const result = metric(await evaluated([a, { ...a, id: 'status', replaces: a.id, reading: { kind }, source: { id: 'monthly', revision: 'status-r2' } }]));
    assert.equal(result.current.state, kind);
    assert.equal(result.assessments.threshold.status, 'abstain');
    assert.ok(!result.current.evidence.some(e => e.source.revision === a.source.revision));
  }
});

test('currency mismatch and zero or invalid denominators abstain while a recorded zero is observed', async () => {
  for (const r of [ratio(0, 0), ratio(101)]) {
    const result = await evaluated([observation(h, q.period, amount(5_000, 'CAD')), observation(h, q.period, r)]);
    assert.ok(result.holdings[0]?.metrics.every(m => m.current.state === 'non-comparable' && m.periodChange === null));
  }
  const zero = metric(await evaluated([observation(h, q.period, amount(0))]));
  assert.equal(zero.current.state, 'available');
  assert.equal(zero.assessments.threshold.status, 'deviation');
});

test('historical and seasonal baselines use only comparable periods, with citations and a materiality floor', async () => {
  const rows = [...historic(), observation(h, q.period, amount(110_000))];
  const result = metric(await evaluated(rows));
  assert.equal(result.periodChange, -90_000);
  assert.equal(result.assessments.threshold.status, 'within-band');
  assert.equal(result.assessments.historical.status, 'deviation');
  assert.equal(result.assessments.seasonal.status, 'deviation');
  assert.ok(result.assessments.seasonal.evidence.every(e => e.knownOn <= q.asOf));
  assert.deepEqual(metric(await evaluated(rows.filter(r => r.period !== recent(1)))).assessments.seasonal,
    { status: 'abstain', reason: 'seasonal-history-incomplete' });
  const normal = metric(await evaluated([...historic(), observation(h, q.period, amount(190_000))]));
  assert.equal(normal.assessments.seasonal.status, 'within-band');
});

test('correlated signals share one review draft per arm; scoped resolutions suppress only reviewed signals', async () => {
  const rows = [observation(h, q.period, amount(50_000)), observation(h, q.period, ratio(40))];
  const snap = served(q, [h], rows);
  snap.resolutions = [{ tenantId: q.tenantId, portfolioId: q.portfolioId, holdingId: h.id, period: q.period,
    knownOn: '2026-07-08', source: { id: 'monthly', revision: 'review' }, metrics: ['revenue'] }];
  const grouped = await evaluated(rows);
  assert.deepEqual(grouped.drafts.map(d => [d.detector, d.signals.length]), [['threshold', 2]]);
  const resolved = await monitorPortfolio(q, syntheticPort(snap));
  assert.equal(resolved.status, 'evaluated');
  assert.deepEqual(resolved.drafts[0]?.signals.map(s => s.metric), ['retention']);
  snap.resolutions[0]!.knownOn = '2026-07-11';
  assert.deepEqual(await monitorPortfolio(q, syntheticPort(snap)), grouped);
});

test('holding membership, source rights and portfolio scope are enforced before observations surface', async () => {
  const hidden = { ...holding(q, 'hidden'), access: 'denied' as const };
  const old = { ...holding(q, 'old'), endsOn: '2026-07-06' };
  const foreign = { ...holding(q, 'foreign'), portfolioId: 'other' };
  const good = observation(h, q.period, amount(210_000));
  const removed = observation(h, q.period, amount(1), { source: { id: 'removed', revision: 'private-marker' } });
  const injected = { ...good, portfolioId: 'other', reading: amount(1), source: { id: 'monthly', revision: 'foreign-marker' } };
  const rows = [good, injected, removed, ...[hidden, old, foreign].map(r => observation(r, q.period, amount(1)))];
  const result = await monitorPortfolio(q, syntheticPort(served(q, [h, hidden, old, foreign], rows)));
  assert.deepEqual(result, await evaluated([good]));
  const nearStart = { ...h, startsOn: '2026-06-10' };
  const onlyPartial = await monitorPortfolio(q, syntheticPort(served(q, [nearStart], [good])));
  assert.equal(onlyPartial.status, 'evaluated');
  assert.equal(metric(onlyPartial).current.state, 'outside-window');
  assert.deepEqual(onlyPartial.drafts, []);
});

test('rejects malformed, stale-contract and wrong-scope inputs and rechecks access after the read', async () => {
  const snap = served(q, [h], [observation(h, q.period, amount(50_000))]);
  assert.deepEqual(await monitorPortfolio({ ...q, asOf: '2026-07-32' }, syntheticPort(snap)), { status: 'invalid' });
  assert.deepEqual(await monitorPortfolio({ ...q, portfolioId: 'other' }, syntheticPort(snap)), { status: 'denied' });
  assert.deepEqual(await monitorPortfolio(q, syntheticPort({ ...snap, contract: 'old' } as unknown as Snapshot)), { status: 'error' });
  const port = { ...syntheticPort(snap), confirm: async () => false };
  assert.deepEqual(await monitorPortfolio(q, port), { status: 'denied' });
  for (const status of ['absent', 'unknown', 'denied', 'error'] as const) {
    assert.deepEqual(await monitorPortfolio(q, syntheticPort({ status })), { status });
  }
});

test('synthetic replay measures false alarms, detection delay, recall, and review effort independently', async () => {
  const a = await benchmark();
  assert.equal(a.safetyGate, true);
  assert.deepEqual(a, await benchmark());
  assert.equal(a.scores.length, 3);
  assert.equal(a.byPortfolioPeriod.length, 4);
  for (const score of a.scores) {
    assert.equal(score.denominators.genuine, 4);
    assert.equal(score.denominators.holdingPeriods, 20);
    assert.ok(score.reviewDrafts > score.falseAlarms);
    assert.equal(score.leaks, 0);
    assert.equal(score.unsupportedMeasurements, 0);
    assert.ok(score.coverage! < 1);
  }
  assert.notEqual(a.scores[0]?.recall, a.scores[2]?.recall);
  assert.notEqual(a.scores[0]?.falseAlarms, a.scores[2]?.falseAlarms);
});

test('correlated seasonal dips may trigger thresholds while the seasonal arm stays quiet', async () => {
  const rows = Array.from({ length: 19 }, (_, i) => {
    const period = recent(i);
    const summer = period.endsWith('-06');
    return [observation(h, period, amount(summer ? 80_000 : 220_000)), observation(h, period, ratio(summer ? 68 : 92))];
  }).flat();
  const result = await evaluated(rows);
  assert.deepEqual(result.drafts.find(d => d.detector === 'threshold')?.signals.map(s => s.metric), ['retention', 'revenue']);
  assert.ok(result.holdings[0]?.metrics.every(m => m.assessments.seasonal.status === 'within-band'));
  assert.ok(result.drafts.every(d => d.detector !== 'seasonal'));
});
