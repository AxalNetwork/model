import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, toUtc } from '../../contracts.ts';
import { NOW, point } from '../../testing/scenarios.ts';
import { bindVersion, costAnomalies, coverageOf, examineStream, observed, seal, toReading, toReadings, type Charge, type Observation } from '../index.ts';

const HOUR = 3_600_000;
const reading = (value: number, metric = 'requests'): Observation => point({ signal: 'worker.invocations', metric, resource: 'site', environment: 'staging', value, unit: metric === 'errors' ? 'errors' : 'requests' });
const facts = { repository: 'example/model', service: 'site', host: 'site.example.test', releaseSha: 'a'.repeat(40), servedSha: 'a'.repeat(40) };

test('current identity distinguishes two resource kinds even at the same alias', () => {
  const worker = reading(5);
  const hostname = seal({ ...worker, resource: { ...worker.resource, kind: 'hostname' } });
  assert.notEqual(worker.id, hostname.id);
});

test('a cross-window collision cannot hide a changed row in the second pass', () => {
  const first = reading(0);
  const second = { ...first, window: { from: toUtc(NOW - 2 * HOUR), to: toUtc(NOW - HOUR) } };
  const unrelated = reading(8, 'errors');
  const changed = { ...unrelated, value: observed(9) };
  let passes = 0;
  const result = examineStream(() => passes++ === 0 ? [first, unrelated, second] : [first, changed, second]);
  assert.deepEqual(result, { state: 'partial', reason: 'SOURCE_CHANGED', readings: 3, conflicts: [] });
});

test('zero-length and unsampled-unverified observations do not complete coverage', () => {
  const o = reading(0);
  const wanted = { account: o.resource.account, resource: o.resource.alias, kind: o.resource.kind, environment: o.resource.environment, signal: o.signal, metric: o.metric, maxLagMs: HOUR };
  const clock = new ManualClock(NOW);
  const instant = { ...o, window: { from: o.window.to, to: o.window.to } };
  const uncertain = { ...o, sampling: { state: 'unknown' as const } };
  for (const candidate of [instant, uncertain]) assert.equal(coverageOf([wanted], [candidate], clock).complete, false);
});

test('a history containing a deployment after its read cannot attribute a window', () => {
  const window = reading(0).window;
  const history = { state: 'read' as const, complete: true, readAt: window.to, deployments: [{ at: toUtc(NOW + HOUR), versions: [{ ref: 'future', percentage: 100 }] }, { at: window.from, versions: [{ ref: 'prior', percentage: 100 }] }] };
  assert.deepEqual(bindVersion(window, history), { state: 'unbound', reason: 'history_malformed' });
});

test('incident health leaves partial and contested results unknown and binds both inputs', () => {
  const errors = reading(0, 'errors');
  const total = reading(100);
  const partial = { ...total, completeness: { ...total.completeness, state: 'partial' as const } };
  assert.deepEqual([toReading(errors, facts, 0.05, partial)?.status, toReading(errors, facts, 0.05, partial)?.gap], ['unknown', 'partial-read']);
  const { schemaVersion: _, completeness: _complete, ...unversioned } = errors;
  const unversionedInput = { observation: unversioned as unknown as Observation, facts, threshold: 0.05, requests: total };
  assert.deepEqual(toReadings([unversionedInput]).readings.map((o) => [o.status, o.gap]), [['unknown', 'partial-read']]);
  assert.notEqual(toReading(errors, facts, 0.05, total)?.evidenceDigest, toReading(errors, facts, 0.05, { ...total, value: observed(200) })?.evidenceDigest);
  const input = { observation: errors, facts, threshold: 0.05, requests: total };
  const other = { ...input, observation: { ...errors, value: observed(9) } };
  const result = toReadings([input, other, input]);
  assert.deepEqual(toReadings([other, input]), result);
  assert.ok(result.readings.length > 0 && result.readings.every((o) => o.status === 'unknown'));
});

const charge = (day: number, costMicros: number, outside = false): Charge => ({ day: toUtc(Date.UTC(2026, 11, day)).slice(0, 10), service: 'Workers', costMicros, currency: 'USD', zone: null, outside, quantity: 1, unit: 'requests' });
test('cost anomaly evidence does not mix a gap or newly unscoped charges into the baseline', () => {
  const history = Array.from({ length: 7 }, (_, i) => charge(i + 1, 100));
  const normal = costAnomalies({ state: 'read', complete: true, charges: [...history, charge(8, 2_000_000)] });
  assert.ok(normal.state === 'checked' && normal.anomalies.length === 1);
  for (const latest of [charge(9, 2_000_000), charge(8, 2_000_000, true)]) {
    const result = costAnomalies({ state: 'read', complete: true, charges: [...history, latest] });
    assert.ok(result.state === 'checked' && result.anomalies.length === 0);
  }
});
