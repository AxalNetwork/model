/** The connector's readings against the real incident engine (#29, #69). Runs only where both are present. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { admitObservation, IncidentEngine } from '../../../src/incidents/index.ts';
import { toReading, toReadings, UNKNOWN_REASONS, type Observation } from '../../../packages/cloudflare-connector/observations/index.ts';

const sha = 'a'.repeat(40); const facts = { repository: 'AxalNetwork/StudioOS', service: 'studioos', host: 'app.example.test', releaseSha: sha, servedSha: sha };
const NOW = Date.parse('2026-12-24T11:20:00.000Z');
const at = (metric: string, value: Observation['value'], environment = 'production', signal = 'worker.invocations', hour = 10) => ({ signal, metric, value, labels: {}, sampling: { state: 'unknown' }, resource: { alias: 'site', kind: 'worker', environment, account: 'main' }, window: { from: `2026-12-24T${hour}:00:00.000Z`, to: `2026-12-24T${hour + 1}:00:00.000Z` }, freshness: { readAt: `2026-12-24T${hour + 1}:20:00.000Z` } }) as unknown as Observation;
const seen = (value: number) => ({ state: 'observed' as const, value }); const lost = (reason: (typeof UNKNOWN_REASONS)[number]) => ({ state: 'unknown' as const, reason, lowerBound: null });
const open = (nowMs = NOW) => { const clock = new ManualClock(nowMs); return { clock, engine: new IncidentEngine({ scope: { repository: facts.repository, services: { studioos: { hosts: [facts.host] } } }, clock }) }; };

test('the real validator accepts a reading of every status and every reason', () => {
  for (const environment of ['staging', 'production', 'preview']) {
    const all = [toReading(at('errors', seen(50), environment), facts, 0.02, at('requests', seen(1_000), environment)), toReading(at('errors', seen(1), environment), facts, 0.02, at('requests', seen(1_000), environment)), toReading(at('backlog_messages', seen(500), environment, 'queue.backlog'), facts, 100), toReading(at('oldest_message_age', seen(5), environment, 'queue.backlog'), facts, 100), ...UNKNOWN_REASONS.map((r) => toReading(at('errors', lost(r), environment), facts, 0.02, at('requests', seen(1_000), environment)))];
    for (const r of all) { const admitted = admitObservation(r); assert.ok(admitted.ok, JSON.stringify(admitted)); }
  }
});
test('an unknown reading opens nothing as healthy, and recovers nothing', () => {
  const { engine, clock } = open(); const bad = toReading(at('errors', seen(50)), facts, 0.02, at('requests', seen(1_000)));
  assert.equal(engine.ingest([bad]).accepted, 1); const [before] = engine.incidents(); assert.ok(before); clock.advance(3_600_000);
  engine.ingest([toReading(at('errors', lost('gaps'), 'production', 'worker.invocations', 11), facts, 0.02, at('requests', seen(1_000), 'production', 'worker.invocations', 11))]);
  assert.notEqual(engine.incidents()[0]?.state, 'recovered'); assert.equal(engine.ingest([bad]).duplicates, 1, 'the same reading twice is one reading');
});
test('a development or shared reading never reaches the release engine, and is counted', () => {
  const { engine } = open(); const { readings, dropped } = toReadings(['development', 'shared'].map((e) => ({ observation: at('errors', seen(50), e), facts, threshold: 0.02, requests: at('requests', seen(1_000), e) })));
  assert.deepEqual([readings, dropped], [[], { environment: 2, metric: 0 }]); assert.equal(engine.ingest(readings).accepted, 0); assert.deepEqual(engine.incidents(), []);
  for (const environment of ['development', 'shared']) assert.equal(admitObservation({ ...toReading(at('errors', seen(50)), facts, 0.02, at('requests', seen(1_000))), environment }).ok, false);
});
