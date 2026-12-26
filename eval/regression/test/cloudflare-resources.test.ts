/** The connector's resource readings against the real contract and engine of #29. Runs only where both are present. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, scanValue } from '#shared';
import { admitResourceObservation, IncidentEngine, SIGNALS, type IncidentScope } from '../../../src/incidents/index.ts';
import { handOver, RESOURCE_SIGNALS, RULES, toResourceObservation, type ResourceObservation, type Verdict } from '../../../packages/cloudflare-connector/automation/index.ts';
import { UNKNOWN_REASONS, unknown, type Observation } from '../../../packages/cloudflare-connector/observations/index.ts';
import { look, NOW, point, SCENARIOS } from '../../../packages/cloudflare-connector/testing/scenarios.ts';

const none = { releases: {}, commits: {} }; const PROJECT = 'p'; const HOUR = 3_600_000;
const door = { admit: (o: ResourceObservation) => { const r = admitResourceObservation(o); if (!r.ok) throw new Error(JSON.stringify([o.signal, o.status, o.gap, r.issues])); } };
const send = (verdicts: Verdict[]): ResourceObservation[] => { const h = handOver(verdicts, PROJECT, none, { admit: () => {} }); assert.deepEqual(h.dropped, {}); h.sent.forEach(door.admit); return h.sent; };
const RULE_POINTS = RULES.map((r) => ({ signal: r.signal, metric: r.metric, labels: r.labels }));
const scopeOf = (all: ResourceObservation[]): IncidentScope => ({ repository: 'AxalNetwork/StudioOS', services: {}, resources: [...new Map(all.map((o) => [`${o.account}/${o.resourceKind}/${o.resource}`, { kind: 'resource' as const, project: o.project, account: o.account, resource: o.resource, resourceKind: o.resourceKind as 'worker', environment: o.environment }])).values()] });
const dead = (n: number | null, hour = 0): Observation[] => {
  const now = NOW + hour * HOUR; const o = point({ signal: 'queue.delivery', metric: 'messages', labels: { outcome: 'dlq' }, resource: 'jobs', value: n ?? 0, unit: 'messages' }, now);
  return [n === null ? { ...o, value: unknown('gaps') } : o];
};
const judged = (o: Observation[], hour = 0): ResourceObservation[] => send(look({ observations: o }, NOW + hour * HOUR).verdicts);

test('the real contract knows every signal that a rule can send', () => {
  assert.equal(RESOURCE_SIGNALS.length, RULES.length); for (const s of RESOURCE_SIGNALS) assert.ok((SIGNALS as readonly string[]).includes(s), s);
});
test('the real contract accepts the reading of every scenario, and every reason for an unknown one', () => {
  const sent = SCENARIOS.flatMap((s) => send(look(s).verdicts)); assert.ok(sent.length > 20); assert.deepEqual(new Set(sent.map((o) => o.status)), new Set(['normal', 'anomaly', 'unknown'])); assert.deepEqual(scanValue(sent), []);
  for (const p of RULE_POINTS) for (const reason of UNKNOWN_REASONS) {
    const [o] = send(look({ observations: [{ ...point({ ...p, resource: 'site-dev', value: 1 }), value: unknown(reason) }] }).verdicts); assert.ok(o, p.signal); assert.deepEqual([o.status, o.value, o.completeness], ['unknown', null, 'partial'], `${p.signal} ${reason}`);
  }
});
test('a resource incident opens without a release, an unknown reading keeps it, and a good one ends it', () => {
  const bad = judged(dead(30)); const clock = new ManualClock(NOW); const engine = new IncidentEngine({ scope: scopeOf(bad), clock });
  assert.deepEqual([engine.ingest(bad).accepted, engine.ingest(bad).duplicates], [1, 1]); const [open] = engine.resources(); assert.deepEqual([open?.state, open?.release, open?.subject.kind], ['open', null, 'resource']); assert.deepEqual(engine.releases(), []);
  clock.advance(HOUR); assert.equal(engine.ingest(judged(dead(null, 1), 1)).accepted, 1); assert.notEqual(engine.resources()[0]?.state, 'recovered');
  clock.advance(HOUR); assert.equal(engine.ingest(judged(dead(0, 2), 2)).accepted, 1); assert.equal(engine.resources()[0]?.state, 'recovered');
});
test('the engine refuses a resource that nobody granted, in another account or environment', () => {
  const [bad] = judged(dead(30)) as [ResourceObservation]; const engine = new IncidentEngine({ scope: scopeOf([bad]), clock: new ManualClock(NOW) });
  assert.deepEqual(engine.ingest([{ ...bad, account: 'other' }, { ...bad, environment: 'production' }]).refused.map((r) => r.code), ['OBSERVATION_OUT_OF_SCOPE', 'OBSERVATION_OUT_OF_SCOPE']); assert.deepEqual(engine.incidents(), []);
  assert.equal(toResourceObservation({ ...look({ observations: dead(30) }).verdicts[0]!, rule: 'own.rule' }, PROJECT, none), null);
});
