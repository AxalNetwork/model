import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test as it } from 'node:test';
import { canonicalize, digestOf, ManualClock, parseUtc, toUtc } from '#shared';
import {
  admitObservation, admitResourceObservation, IncidentEngine, isReleaseIncident, MemorySink, MemoryTimeline, OBSERVATION_JSON_SCHEMA, observeResource, Outbox, renderTimeline,
  type IncidentStep, type ResourceObservation, type ResourceSubject,
} from '../index.ts';
import { only, R, random, shuffled, smoke, test } from './support.ts';

/** The contract for releases as it was published. A resource must never be a reason to change it. */
const RELEASE_CONTRACT = 'sha256:a5063e9882fa98674334e3b5f64659a736abf9f548baf654b709c58c63cfb728';
type Extra = Partial<ResourceObservation> & { rule?: string; receivedHour?: number; staleHour?: number };
type Reading = [ResourceObservation['status'], number, number, (number | null)?, Extra?];
interface Scenario { id: string; issue: string; readings: Reading[]; state: string | null; uncertainty: string[]; messages: string[] }
const file = JSON.parse(readFileSync(new URL('../../../fixtures/incidents/resource-scenarios.json', import.meta.url), 'utf8')) as {
  epoch: string; scope: { repository: string; services: Record<string, { hosts: string[] }>; resources: ResourceSubject[] }; defaults: Partial<ResourceObservation>; scenarios: Scenario[];
};
const hour = (n: number): string => toUtc(parseUtc(file.epoch) + n * 3_600_000);
const fields = ([status, from, to, value = null, extra = {}]: Reading): Record<string, unknown> => {
  const { rule = 'rule', receivedHour = to, staleHour = to + 48, ...rest } = extra;
  return { ...file.defaults, status, value, windowFrom: hour(from), windowTo: hour(to), receivedAt: hour(receivedHour), staleAt: hour(staleHour), ruleDigest: digestOf(rule), evidenceDigest: digestOf([status, from, to, value]), completeness: rest.gap ? 'partial' : 'complete', ...rest };
};
const read = (...reading: Reading): ResourceObservation => observeResource(fields(reading) as unknown as Parameters<typeof observeResource>[0]);
const engine = (scope = file.scope): IncidentEngine => new IncidentEngine({ scope, clock: new ManualClock(hour(10_000)) });
const incidentsOf = (...events: unknown[]) => { const e = engine(); assert.deepEqual(e.ingest(events).refused, []); return e.incidents(); };
const refusal = (value: unknown): string => { const result = admitResourceObservation(value); return result.ok ? 'admitted' : result.issues[0]!.code; };

it('the contract for releases is unchanged, and neither contract takes a record of the other', () => {
  assert.equal(digestOf(OBSERVATION_JSON_SCHEMA), RELEASE_CONTRACT);
  assert.equal(admitObservation(read('anomaly', 0, 1, 9)).ok, false);
  assert.equal(admitResourceObservation(smoke('failed', { start: 0, at: 1 })).ok, false);
  // A resource has no place for a commit of its own.
  assert.equal(refusal({ ...read('anomaly', 0, 1, 9), releaseSha: R }), 'OBSERVATION_FIELD_REFUSED');
});

for (const scenario of file.scenarios) it(`${scenario.id}: ${scenario.issue}`, () => {
  const events = scenario.readings.map((reading) => read(...reading));
  const e = engine();
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  for (const event of events) { assert.deepEqual(e.ingest([event]).refused, []); outbox.plan(e.incidents()); outbox.drain(); }
  const incident = e.resources()[0] ?? null;
  assert.equal(incident?.state ?? null, scenario.state);
  assert.deepEqual(incident?.uncertainty ?? [], scenario.uncertainty);
  assert.deepEqual(sink.messages.map((message) => message.kind), scenario.messages);
  for (let seed = 1; seed <= 30; seed += 1) {
    const next = random(seed);
    const again = engine();
    for (const event of shuffled([...events, ...events.filter(() => next() < 0.5)], next)) again.ingest([event]);
    assert.equal(canonicalize(again.incidents()), canonicalize(e.incidents()), `order ${seed}`);
  }
});

it('a missing or partial number is never normal, zero or an invented alarm', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['normal without a value', { ...fields(['normal', 0, 1, null]) }],
    ['normal from a lower bound', { ...fields(['normal', 0, 1, null, { lowerBound: 1, gap: 'partial-read' }]) }],
    ['normal without a limit', { ...fields(['normal', 0, 1, 1]), threshold: null }],
    ['normal over its limit', { ...fields(['normal', 0, 1, 6]) }],
    ['an alarm below its limit', { ...fields(['anomaly', 0, 1, 4]) }],
    ['an alarm without a number', { ...fields(['anomaly', 0, 1, null, { gap: 'access-lost' }]) }],
    ['unknown without a gap', { ...fields(['unknown', 0, 1, null]) }],
    ['a value from an incomplete read', { ...fields(['anomaly', 0, 1, 9, { gap: 'partial-read' }]) }],
    ['a value from no samples', { ...fields(['normal', 0, 1, 0]), samples: 0 }],
  ];
  for (const [name, value] of cases) assert.notEqual(refusal({ ...read('normal', 0, 1, 0), ...value }), 'admitted', name);
});

it('refuses fields and names outside the closed lists, and times that cannot be', () => {
  const good = read('anomaly', 0, 1, 9);
  assert.equal(refusal(good), 'admitted');
  for (const change of [{ environment: 'prod' }, { environment: 'ci' }, { signal: 'queue-depth' }, { resourceKind: 'bucket' }, { gap: 'other' }, { source: 'github-run' }, { message: 'text' }, { customer: 'x' }, { resource: 'Jobs Queue' }, { value: -1 }]) {
    assert.equal(refusal({ ...good, ...change }), 'OBSERVATION_FIELD_REFUSED', JSON.stringify(change));
  }
  for (const change of [{ windowTo: good.windowFrom }, { receivedAt: good.windowFrom }, { staleAt: good.windowFrom }, { windowFrom: '2026-02-31T00:00:00.000Z' }]) assert.equal(refusal({ ...good, ...change }), 'OBSERVATION_TIME_INVALID', JSON.stringify(change));
  for (const value of [null, 1, [], 'x', {}]) assert.notEqual(refusal(value), 'admitted');
});

it('only approved resources count: an alias in another account is another resource, and its environment is fixed', () => {
  const e = engine();
  const report = e.ingest([
    read('anomaly', 0, 1, 9), read('normal', 1, 2, 0, { account: 'other' }), read('anomaly', 1, 2, 9, { account: 'other' }), read('anomaly', 0, 1, 9, { resource: 'jobs-dev', environment: 'development' }),
    read('anomaly', 0, 1, 9, { environment: 'staging' }), read('anomaly', 0, 1, 9, { account: 'third' }), read('anomaly', 0, 1, 9, { project: 'elsewhere' }),
    read('anomaly', 0, 1, 9, { release: { repository: 'example/unknown', releaseSha: R, evidenceDigest: digestOf(1) } }),
  ]);
  assert.deepEqual(report.refused.map(({ index, code }) => [index, code]), [4, 5, 6, 7].map((index) => [index, 'OBSERVATION_OUT_OF_SCOPE']));
  assert.deepEqual(e.resources().map(({ subject, state }) => [subject.account, subject.environment, state]).sort(), [['main', 'development', 'open'], ['main', 'production', 'open'], ['other', 'production', 'open']]);
  const staging = { ...file.scope.resources[0]!, environment: 'staging' as const };
  const sharedAlias = engine({ ...file.scope, resources: [...file.scope.resources, staging] });
  sharedAlias.ingest([read('anomaly', 0, 1, 9), read('anomaly', 1, 2, 9, { environment: 'staging' }), read('normal', 2, 3, 0, { environment: 'staging' })]);
  assert.deepEqual(sharedAlias.resources().map(({ subject, state }) => [subject.environment, state]).sort(), [['production', 'open'], ['staging', 'recovered']]);
  const twice = { ...file.scope, resources: [...file.scope.resources, { ...file.scope.resources[0]!, project: 'elsewhere' }] };
  assert.throws(() => engine(twice), { code: 'INCIDENT_SCOPE_INVALID' });
  const { resources: _, ...without } = file.scope;
  assert.equal(new IncidentEngine({ scope: without, clock: new ManualClock(hour(9)) }).ingest([read('anomaly', 0, 1, 9)]).refused[0]!.code, 'OBSERVATION_OUT_OF_SCOPE');
});

it('a release and a resource stay apart in one engine, one outbox and one checkpoint', () => {
  const e = engine();
  const link = { repository: 'example/product', releaseSha: R, evidenceDigest: digestOf('deployment') };
  assert.deepEqual(e.ingest([test('failed', { runId: 1, attempt: 1, start: 0, at: 5 }), read('anomaly', 0, 1, 9, { release: link })]).refused, []);
  assert.deepEqual([e.releases().length, e.resources().length], [1, 1]);
  assert.notEqual(e.releases()[0]!.id, e.resources()[0]!.id);
  // A pass of the release says nothing about the queue, and the queue says nothing about the release.
  e.ingest([test('passed', { runId: 1, attempt: 2, start: 6, at: 8 })]);
  assert.deepEqual([e.releases()[0]!.state, e.resources()[0]!.state], ['recovered', 'open']);
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  outbox.plan(e.incidents()); outbox.drain(); outbox.plan(e.incidents()); outbox.drain();
  assert.deepEqual(sink.messages.map((message) => message.subject.kind).sort(), ['release', 'resource']);
  const back = IncidentEngine.restore(e.checkpoint(), { scope: file.scope, clock: new ManualClock(hour(10_000)) });
  assert.equal(canonicalize(back.incidents()), canonicalize(e.incidents()));
  assert.equal(e.acknowledge(e.resources()[0]!.id, 'human:operator').state, 'acknowledged');
  assert.equal(e.releases()[0]!.state, 'recovered');
});

it('claims a release only when every bad window proves the same one', () => {
  const link = (releaseSha: string) => ({ repository: 'example/product', releaseSha, evidenceDigest: digestOf(releaseSha) });
  const releaseOf = (...events: ResourceObservation[]): string | null => { const incident = only(incidentsOf(...events)); return isReleaseIncident(incident) ? 'wrong kind' : incident.release?.releaseSha ?? null; };
  assert.equal(releaseOf(read('anomaly', 0, 1, 9)), null);
  assert.equal(releaseOf(read('anomaly', 0, 1, 9, { release: link(R) }), read('anomaly', 1, 2, 9, { release: link(R) })), R);
  assert.equal(releaseOf(read('anomaly', 0, 1, 9, { release: link(R) }), read('anomaly', 1, 2, 9)), null);
  assert.equal(releaseOf(read('anomaly', 0, 1, 9, { release: link(R) }), read('anomaly', 1, 2, 9, { release: link('b'.repeat(40)) })), null);
  // Two reads of one window that disagree about the release prove neither.
  assert.equal(releaseOf(read('anomaly', 0, 1, 9, { release: link(R) }), read('anomaly', 0, 1, 9, { release: link('b'.repeat(40)) })), null);
});

it('a repeated read adds nothing and tells nobody', () => {
  const e = engine();
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  for (let n = 0; n < 5; n += 1) { e.ingest([read('anomaly', 0, 1, 9, { receivedHour: 1 + n })]); outbox.plan(e.incidents()); outbox.drain(); }
  assert.deepEqual([e.stats().observations, e.stats().duplicates, sink.messages.length], [1, 4, 1]);
  assert.equal(e.ingest([read('anomaly', 20_000, 20_001, 9)]).refused[0]!.code, 'OBSERVATION_FROM_THE_FUTURE');
});

it('a stricter rule can open a problem, and only its own normal reading ends it', () => {
  const events = [read('anomaly', 0, 1, 9), read('anomaly', 1, 2, 4, { threshold: 3, rule: 'strict' })];
  assert.equal(only(incidentsOf(...events, read('normal', 2, 3, 4))).state, 'open');
  assert.equal(only(incidentsOf(...events, read('normal', 2, 3, 2, { threshold: 3, rule: 'strict' }))).state, 'recovered');
});

const step = (over: Partial<IncidentStep> & { incident: string }): IncidentStep => ({ id: `stp_${'1'.repeat(32)}`, at: hour(2), type: 'proposed', code: 'RETRY_CONSUMER', actor: null, evidence: [digestOf('plan')], ...over });
it('the shared timeline takes steps for both kinds, once each, and no step changes a state', () => {
  const e = engine();
  e.ingest([read('anomaly', 0, 1, 9), test('failed', { runId: 1, attempt: 1, start: 0, at: 5 })]);
  const log = new MemoryTimeline((id) => e.incident(id) !== null);
  for (const incident of e.incidents()) {
    const first = step({ incident: incident.id, id: `stp_${incident.id.slice(4)}` });
    log.append(first); log.append(first);
    log.append(step({ incident: incident.id, id: `cls_${incident.id.slice(4)}`, type: 'closed', code: 'WITHIN_LIMIT', at: hour(1) }));
    assert.deepEqual(log.read(incident.id).map(({ type }) => type), ['closed', 'proposed']);
    assert.throws(() => log.append({ ...first, code: 'OTHER' }), { code: 'STEP_CONFLICT' });
    assert.equal(e.incident(incident.id)!.state, 'open');
    assert.match(renderTimeline(incident, log.read(incident.id)), /^Incident inc_\S+: open\n[^]*none of which is evidence:\n- \S+ {2}closed WITHIN_LIMIT/);
  }
  const { id } = e.resources()[0]!;
  assert.throws(() => log.append(step({ incident: `inc_${'0'.repeat(32)}` })), { code: 'INCIDENT_UNKNOWN' });
  assert.throws(() => log.append(step({ incident: id, type: 'approved', code: 'APPROVED' })), { code: 'STEP_WITHOUT_PERSON' });
  assert.throws(() => log.append(step({ incident: id, type: 'approved', code: 'APPROVED', actor: 'agent:s03' })), { code: 'STEP_INVALID' });
  assert.throws(() => log.append({ ...step({ incident: id }), statement: 'free text' } as never), { code: 'STEP_INVALID' });
  assert.throws(() => renderTimeline(e.releases()[0]!, log.read(id)), { code: 'STEP_OF_OTHER_INCIDENT' });
});

it('the text names no release that is not proven, and says at least for a lower bound', () => {
  const text = renderTimeline(only(incidentsOf(read('anomaly', 0, 1, null, { lowerBound: 7, gap: 'partial-read' }))));
  assert.match(text, /queue jobs, production, project product, account main/);
  assert.match(text, /Release: not known\. No release is claimed\./);
  assert.match(text, /anomaly: at least 7 against 5/);
  assert.doesNotMatch(text, /[0-9a-f]{40}(?![0-9a-f])/);
});

it('200 random histories end in one state in any order, and only a later complete reading under the same rule recovers', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const next = random(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const events = Array.from({ length: 3 + Math.floor(next() * 7) }, () => {
      const from = Math.floor(next() * 6);
      const to = from + 1 + Math.floor(next() * 2);
      const extra: Extra = { rule: pick(['a', 'a', 'b']), attribution: pick(['direct', 'direct', 'shared']), staleHour: to + pick([1, 48]), receivedHour: to + pick([0, 2]), release: pick([null, { repository: 'example/product', releaseSha: pick([R, 'b'.repeat(40)]), evidenceDigest: digestOf(1) }]) };
      const status = pick(['anomaly', 'normal', 'unknown'] as const);
      return read(status, from, to, status === 'unknown' ? null : status === 'anomaly' ? 9 : 1, status === 'unknown' ? { ...extra, gap: 'access-lost' } : extra);
    });
    const first = canonicalize(incidentsOf(...events));
    for (let n = 0; n < 5; n += 1) assert.equal(canonicalize(incidentsOf(...shuffled([...events, pick(events)], next))), first, `seed ${seed}`);
    const bad = events.filter((o) => o.status === 'anomaly').sort((a, b) => (a.windowTo < b.windowTo ? -1 : 1));
    if (!bad.length) continue;
    const end = bad.at(-1)!.windowTo;
    const rules = new Set(bad.filter((o) => o.windowTo === end).map((o) => o.ruleDigest));
    const proof = events.some((o) => o.status === 'normal' && o.windowFrom >= end && rules.has(o.ruleDigest) && o.receivedAt < o.staleAt);
    if (!proof) assert.notEqual((JSON.parse(first) as { state: string }[])[0]!.state, 'recovered', `seed ${seed}`);
  }
});

it('a stale reading is unknown, neither opens nor ends an incident, and is no gap of a release', () => {
  const stale = read('unknown', 2, 3, null, { gap: 'stale' });
  assert.deepEqual(incidentsOf(stale).filter((item) => item.state !== 'unknown'), []);
  const [after] = incidentsOf(read('anomaly', 0, 1, 9), stale);
  assert.notEqual(after!.state, 'recovered');
  assert.ok(!(OBSERVATION_JSON_SCHEMA.properties.gap as unknown as { anyOf: { enum?: string[] }[] }).anyOf[0]!.enum!.includes('stale'));
});
