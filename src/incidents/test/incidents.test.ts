import assert from 'node:assert/strict';
import { test as it } from 'node:test';
import { canonicalize, digestOf, scanText } from '#shared';
import { IncidentEngine, MemorySink, Outbox, renderTimeline, TRANSITIONS, type Incident, type OperationalObservation } from '../index.ts';
import { APP, at, clock, engine, event, incidentOf, OLD, only, R, random, scenarios, scope, shuffled, smoke, test, version, WWW } from './support.ts';

const step = (from: string, to: string): void => { if (from !== to) assert.ok((TRANSITIONS[from as 'none'] as readonly string[]).includes(to), `${from} -> ${to} is not legal`); };

for (const scenario of scenarios) it(`scenario ${scenario.id}: keeps the first problem and ends as expected`, () => {
  const events = scenario.events.map(event);
  const e = engine();
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  let before = 'none';
  scenario.events.forEach((_, i) => {
    assert.deepEqual(e.ingest([events[i]!]).refused, []);
    const incident = e.incidents()[0];
    assert.equal(incident?.state ?? null, scenario.expect.states[i], `after event ${i}`);
    if (incident) { step(before, incident.state); before = incident.state; }
    outbox.plan(e.incidents());
    outbox.drain();
  });
  const incident = only(e.incidents());
  const { original } = incident;
  assert.deepEqual([original!.stage, original!.kind, original!.status, original!.reason], scenario.expect.original);
  assert.equal(incident.state, scenario.expect.final);
  assert.deepEqual(incident.uncertainty, scenario.expect.uncertainty);
  assert.deepEqual(sink.messages.map((message) => message.kind), scenario.expect.notifications);
  // The same scenario, reordered, repeated, and with every message sent twice.
  const next = random(7);
  for (let round = 0; round < 30; round += 1) {
    const other = engine();
    other.ingest(shuffled([...events, ...events], next));
    assert.equal(canonicalize(other.incidents()), canonicalize(e.incidents()));
  }
  const text = renderTimeline(incident);
  assert.match(text, new RegExp(`First problem: .*${original!.stage}/${original!.kind} ${original!.status}`));
  assert.deepEqual(scanText(text), []);
});

const fail = test('failed', { runId: 1, attempt: 1, start: 0, at: 5 });
it('a recovery needs a new attempt that starts after the failure', () => {
  assert.equal(incidentOf(fail, test('passed', { runId: 1, attempt: 2, start: 6, at: 8 }))!.state, 'recovered');
  const refused: [string, OperationalObservation, string][] = [
    ['began before', test('passed', { runId: 2, attempt: 1, start: 4, at: 8 }), 'started-before-the-problem'],
    ['same instant', test('passed', { runId: 2, attempt: 1, start: 5, at: 8 }), 'started-before-the-problem'],
    ['no start', test('passed', { runId: 2, attempt: 1, at: 8 }), 'start-not-reported'],
    ['partial', test('passed', { runId: 2, attempt: 1, start: 6, at: 8, completeness: 'partial', gap: 'partial-read' }), 'partial-read'],
    ['same attempt', test('passed', { runId: 1, attempt: 1, start: 6, at: 8 }), 'contradicts-the-same-attempt'],
  ];
  for (const [name, pass, why] of refused) { const incident = incidentOf(fail, pass)!; assert.equal(incident.state, 'open', name); assert.deepEqual(incident.uncertainty, [why], name); }
  assert.deepEqual(incidentOf(test('failed', { runId: 1, attempt: 2, start: 0, at: 5 }), test('passed', { runId: 1, attempt: 1, start: 6, at: 8 }))!.uncertainty, ['earlier-attempt']);
});
it('another release, host, service, stage, environment or job never closes an incident', () => {
  const down = smoke('failed', { start: 0, at: 5 });
  for (const pass of [smoke('passed', { start: 6, at: 7, releaseSha: OLD, servedSha: OLD }), smoke('passed', { start: 6, at: 7, host: APP }), smoke('passed', { start: 6, at: 7, environment: 'staging' }), smoke('passed', { start: 6, at: 7, stage: 'health' }), smoke('passed', { start: 6, at: 7, work: digestOf('another probe') })]) {
    const e = engine();
    e.ingest([down, pass]);
    assert.equal(e.incidents()[0]!.state, 'open');
  }
});
it('a queue delay ends for each run by itself, or by a wait that began later', () => {
  const work = digestOf('unit');
  const queue = (status: 'delayed' | 'passed' | 'cancelled', runId: number, start: number, when: number): OperationalObservation => event({ stage: 'test', kind: 'queue', status, runId, attempt: 1, work, start, at: when });
  const delays = [queue('delayed', 1, 0, 10), queue('delayed', 2, 2, 12)];
  assert.equal(incidentOf(...delays, queue('passed', 2, 2, 14))!.state, 'open', 'run 1 still waits');
  assert.equal(incidentOf(...delays, queue('passed', 1, 0, 13), queue('passed', 2, 2, 14))!.state, 'recovered');
  assert.equal(incidentOf(...delays, queue('cancelled', 1, 0, 13), queue('passed', 2, 2, 14))!.state, 'open', 'a cancelled wait proves nothing');
  assert.equal(incidentOf(...delays, queue('cancelled', 1, 0, 13), queue('passed', 3, 13, 15))!.state, 'recovered');
  const second = event({ stage: 'test', kind: 'queue', status: 'delayed', runId: 1, attempt: 2, work, start: 0, at: 10 });
  assert.equal(incidentOf(second, queue('passed', 1, 0, 13))!.state, 'open', 'the first attempt cannot end the wait of the second');
  // Leaving the queue at the very moment of the limit ends the delay, however the two records happen to sort.
  for (let i = 0; i < 8; i += 1) assert.equal(incidentOf(...(['delayed', 'passed'] as const).map((status) => event({ stage: 'test', kind: 'queue', status, runId: 1, attempt: 1, work: digestOf(i), start: 0, at: 10 })))!.state, 'recovered');
});
it('one metric never answers for another, even at the same instant', () => {
  const health = (metric: 'error-rate' | 'queue-backlog', value: number, when: number): OperationalObservation => smoke(value > 1 ? 'failed' : 'passed', { stage: 'health', work: null, start: when, at: when, source: 'cloudflare-metric', measure: { metric, value, threshold: 1, samples: 9, windowSeconds: 60 } });
  assert.equal(incidentOf(health('error-rate', 5, 1), health('queue-backlog', 5, 1))!.tracks.length, 2);
  assert.equal(incidentOf(health('error-rate', 5, 1), health('queue-backlog', 0, 2))!.state, 'open');
  assert.equal(incidentOf(health('error-rate', 5, 1), health('error-rate', 0, 2))!.state, 'recovered');
});
it('silence, cancelled, skipped, running and unknown never close an incident', () => {
  for (const status of ['cancelled', 'skipped', 'running'] as const) assert.equal(incidentOf(fail, test(status, { runId: 1, attempt: 2, start: 6, at: 7 }))!.state, 'open', status);
  assert.equal(incidentOf(fail, test('unknown', { runId: 1, attempt: 2, at: 7, completeness: 'partial', gap: 'access-lost' }))!.state, 'open');
  assert.equal(incidentOf(fail)!.state, 'open');
});
it('a passing or cancelled run on its own opens nothing', () => {
  assert.equal(incidentOf(test('passed', { runId: 1, attempt: 1, start: 0, at: 1 }), test('cancelled', { runId: 2, attempt: 1, start: 0, at: 1 })), null);
});
it('a lost signal or a check of another version is unknown until this release is seen', () => {
  const lost = smoke('unknown', { at: 5, servedSha: null, completeness: 'partial', gap: 'rate-limited' });
  assert.equal(incidentOf(lost)!.state, 'unknown');
  assert.equal(incidentOf(lost)!.original, null);
  assert.equal(incidentOf(lost, smoke('passed', { start: 6, at: 7 }))!.state, 'recovered');
  assert.equal(incidentOf(smoke('passed', { start: 1, at: 2 }), lost)!.state, 'unknown', 'an earlier pass does not answer for a signal lost later');
  for (const status of ['passed', 'failed'] as const) assert.equal(incidentOf(smoke(status, { start: 1, at: 2, servedSha: OLD }))!.state, 'unknown', status);
});
it('a site that is down and names no version still counts as a failure', () => assert.equal(incidentOf(smoke('failed', { start: 1, at: 2, servedSha: null }))!.state, 'open'));
it('fails again after a recovery: a second episode, and the first problem is kept', () => {
  const incident = incidentOf(fail, test('passed', { runId: 2, attempt: 1, start: 6, at: 7 }), test('failed', { runId: 3, attempt: 1, start: 8, at: 9, reason: 'flaky-test' }))!;
  assert.equal(incident.state, 'open');
  const track = only(incident.tracks);
  assert.deepEqual([track.episodes, track.original!.at, track.since], [2, at(5), at(9)]);
});
it('queue wait, execution, verification and rollback stay apart', () => {
  const work = digestOf('unit');
  const incident = incidentOf(
    event({ stage: 'test', kind: 'queue', status: 'passed', runId: 1, attempt: 1, work, start: 0, at: 4 }), test('failed', { runId: 1, attempt: 1, work, start: 4, at: 6 }),
    smoke('failed', { runId: 2, attempt: 1, start: 7, at: 10 }), event({ stage: 'rollback', kind: 'rollback', status: 'passed', servedSha: OLD, runId: 3, attempt: 1, start: 11, at: 12 }))!;
  assert.deepEqual(incident.phases.map((p) => [p.stage, p.queueMs, p.executionMs, p.verificationMs, p.rollbackMs, p.outcome]), [
    ['test', 240_000, 120_000, null, null, 'failed'], ['smoke', null, null, 180_000, null, 'failed'], ['rollback', null, null, null, 60_000, 'passed']]);
});
it('a finished rollback is reported, then confirmed by every affected host, and never a recovery', () => {
  const down = [version(WWW, R, 1), smoke('failed', { start: 2, at: 3 }), smoke('failed', { start: 2, at: 3, host: APP })];
  const back = event({ stage: 'rollback', kind: 'rollback', status: 'passed', servedSha: OLD, runId: 3, attempt: 1, start: 4, at: 5 });
  assert.equal(incidentOf(...down)!.rollback, 'none');
  assert.equal(incidentOf(...down, back)!.rollback, 'reported');
  assert.equal(incidentOf(...down, back, version(WWW, OLD, 6))!.rollback, 'reported', 'one host of two');
  assert.equal(incidentOf(...down, back, version(WWW, OLD, 6), version(APP, 'c'.repeat(40), 6))!.rollback, 'reported', 'a third commit');
  const done = incidentOf(...down, back, version(WWW, OLD, 6), version(APP, OLD, 6))!;
  assert.deepEqual([done.rollback, done.state], ['confirmed', 'open']);
  assert.equal(incidentOf(...down, event({ stage: 'rollback', kind: 'rollback', status: 'failed', runId: 3, attempt: 1, start: 4, at: 5 }))!.rollback, 'failed');
});
it('says when a later release was verified, and stays open', () => {
  const e = engine();
  e.ingest([smoke('failed', { start: 2, at: 3 })]);
  const id = only(e.incidents()).id;
  e.ingest([version(WWW, OLD, 9, OLD)]);
  assert.deepEqual([e.incident(id)!.state, e.incident(id)!.uncertainty], ['open', ['a-later-release-was-verified']]);
});

it('a person takes an incident: a new problem or a new failure is not covered', () => {
  const e = engine();
  e.ingest([fail]);
  const { id } = only(e.incidents());
  for (const actor of ['agent:planner', 'human:', 'jane@example.test']) assert.throws(() => e.acknowledge(id, actor), { code: 'INCIDENT_ACTOR_INVALID' });
  assert.throws(() => e.acknowledge('inc_nope', 'human:operator'), { code: 'INCIDENT_UNKNOWN' });
  assert.deepEqual([e.acknowledge(id, 'human:operator').state, e.acknowledge(id, 'human:operator').acknowledgedBy], ['acknowledged', ['human:operator']]);
  e.ingest([test('failed', { runId: 2, attempt: 1, start: 6, at: 7 })]);
  assert.equal(e.incident(id)!.state, 'acknowledged', 'the same problem again is still taken');
  e.ingest([smoke('failed', { start: 8, at: 9 })]);
  assert.equal(e.incident(id)!.state, 'open');
  e.ingest([smoke('passed', { start: 10, at: 11 }), test('passed', { runId: 3, attempt: 1, start: 10, at: 11 })]);
  assert.equal(e.incident(id)!.state, 'recovered');
  assert.throws(() => e.acknowledge(id, 'human:operator'), { code: 'INCIDENT_TRANSITION_REFUSED' });
  e.ingest([test('failed', { runId: 4, attempt: 1, start: 12, at: 13 })]);
  assert.equal(e.incident(id)!.state, 'open', 'the same work failed again after a recovery');
});

// --- replay ---------------------------------------------------------------

function story(next: () => number, size: number): OperationalObservation[] {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  return Array.from({ length: size }, () => {
    const start = Math.floor(next() * 40);
    const when = start + Math.floor(next() * 6);
    const runId = pick([null, 1, 2, 3]);
    const run = runId === null ? {} : { runId, attempt: pick([1, 2]) };
    const reason = pick([null, 'code-error', 'red-main'] as const);
    const bad = pick(['failed', 'timed-out'] as const);
    switch (pick([0, 1, 2, 3, 4])) {
      case 0: return test('passed', { ...run, ...(next() < 0.8 ? { start } : {}), at: when });
      case 1: return test(bad, { ...run, start, at: when, reason });
      case 2: return next() < 0.5 ? smoke('passed', { ...run, start, at: when, servedSha: pick([R, R, OLD, null]) }) : smoke(bad, { ...run, start, at: when, servedSha: pick([R, R, OLD, null]) });
      case 3: return version(pick([WWW, APP]), pick([R, OLD]), when);
      default: return test(pick(['cancelled', 'skipped', 'running'] as const), { ...run, start, at: when });
    }
  });
}
it('300 random histories end in one state in any order, with repeats, batches and restarts', () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const next = random(seed);
    const events = story(next, 14);
    const straight = engine();
    straight.ingest(events);
    let e = engine();
    let before = 'none';
    for (const one of shuffled([...events, ...events.slice(0, 5)], next)) {
      e.ingest([one]);
      const now = e.incidents()[0]?.state ?? 'none';
      step(before, now);
      before = now;
      if (next() < 0.2) e = IncidentEngine.restore(e.checkpoint(), { scope, clock: clock() });
    }
    assert.equal(canonicalize(e.incidents()), canonicalize(straight.incidents()), `seed ${seed}`);
    assert.equal(e.checkpoint(), straight.checkpoint(), `seed ${seed}`);
  }
});
it('no recovery in 300 random histories without a pass that meets every condition', () => {
  // A second statement of the rule, written from the issue and not from the engine.
  for (let seed = 1; seed <= 300; seed += 1) {
    const events = story(random(seed * 31), 12);
    const incident = incidentOf(...events);
    for (const track of incident?.tracks.filter((entry) => entry.state === 'recovered' && entry.original) ?? []) {
      const same = events.filter((o) => o.stage === track.stage && o.kind === track.kind && o.host === track.host && o.work === track.work);
      // Two copies of one finished attempt are one fact, dated by the earlier copy.
      const time = (o: OperationalObservation, field: 'startedAt' | 'observedAt'): string => (o.runId === null ? [o] : same.filter((x) => x.runId === o.runId && x.attempt === o.attempt && x.status === o.status && x.servedSha === o.servedSha)).map((x) => x[field]).filter((x) => x !== null).sort()[0] ?? '';
      const bad = same.filter((o) => (o.status === 'failed' || o.status === 'timed-out') && (o.stage === 'version' || o.servedSha !== OLD));
      const lastBad = bad.map((o) => time(o, 'observedAt')).sort().at(-1)!;
      assert.ok(same.some((o) => o.status === 'passed' && time(o, 'startedAt') > lastBad && (o.kind !== 'verification' || o.servedSha === R)
        && !bad.some((b) => b.runId !== null && b.runId === o.runId && b.attempt! >= o.attempt!)), `seed ${seed}`);
    }
  }
});
it('an older checkpoint and out-of-order replay keep the first failure and send nothing twice', () => {
  const events = [fail, test('failed', { runId: 2, attempt: 1, start: 6, at: 7, reason: 'flaky-test' }), smoke('failed', { start: 8, at: 9 }), test('passed', { runId: 3, attempt: 1, start: 10, at: 11 }), smoke('passed', { start: 12, at: 13 })];
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  const e = engine();
  let old = '';
  events.forEach((one, i) => { e.ingest([one]); outbox.plan(e.incidents()); outbox.drain(); if (i === 1) old = e.checkpoint(); });
  const sent = sink.messages.map((message) => message.kind);
  assert.deepEqual(sent, ['opened', 'updated', 'updated', 'recovered']);
  const again = IncidentEngine.restore(old, { scope, clock: clock() });
  again.ingest(shuffled(events, random(3)));
  assert.equal(canonicalize(again.incidents()), canonicalize(e.incidents()));
  assert.equal(only(again.incidents()).original!.at, at(5));
  // With the ledger, nothing is sent. Without it, the receiver can drop the repeat by its key.
  assert.equal(outbox.plan(again.incidents()).queued, 0);
  const blank = new Outbox({ sink: new MemorySink() });
  blank.plan(again.incidents());
  assert.equal(only(blank.deliveries()).message.key, sink.messages.at(-1)!.key);
});
it('refuses a checkpoint that was changed, is of another repository or holds a bad record', () => {
  const e = engine();
  e.ingest([fail]);
  const good = e.checkpoint();
  const resign = (change: (body: any) => void): string => { const { digest: _digest, ...body } = JSON.parse(good); change(body); return canonicalize({ ...body, digest: digestOf(body) }); };
  const cases = ['{', 'null', good.replace('"failed"', '"passed"'), resign((b) => { b.repository = 'example/other'; }), resign((b) => { b.observations[0].message = 'x'; }), resign((b) => { b.acknowledgements = [{ incidentId: 'x', tracks: [], actor: 'human:a', at: at(1) }]; })];
  for (const text of cases) assert.throws(() => IncidentEngine.restore(text, { scope, clock: clock() }), { code: 'CHECKPOINT_INVALID' });
});
it('hands back what does not fit, and loses nothing', () => {
  const events = Array.from({ length: 25 }, (_, i) => test('failed', { runId: i + 1, attempt: 1, start: i, at: i }));
  const e = engine({ maxBatch: 10, maxObservations: 22 });
  assert.deepEqual([e.ingest(events).deferred, e.ingest(events.slice(10)).deferred, e.ingest(events.slice(20)).deferred], [15, 5, 3]);
  assert.equal(e.stats().observations, 22);
});
it('the timeline shows scope, doubt, the next read and a regression, and stays bounded', () => {
  const text = renderTimeline(incidentOf(smoke('failed', { start: 0, at: 1, reason: 'smoke-failure' }), smoke('passed', { start: 2, at: 3, servedSha: OLD }))!);
  for (const part of [/^Scope: web, production, release a{40}, hosts www\.example\.test$/m, /not counted: other-version/, /served another commit/, /^Next read \(release-operator\): Read the health/m, /state the commit that it tested/, /verified in 60 s; failed/, /\(#21\)/]) assert.match(text, part);
  const long = renderTimeline(incidentOf(...Array.from({ length: 300 }, (_, i) => test('failed', { runId: i + 1, attempt: 1, start: i, at: i, work: digestOf(i) })))!);
  assert.match(long, /260 more not shown/);
  assert.ok(long.split('\n').length < 200);
});
it('a caller cannot change the state of the engine through an answer', () => {
  const e = engine();
  e.ingest([fail]);
  const incident: Incident = only(e.incidents());
  incident.state = 'recovered';
  incident.tracks.length = 0;
  assert.equal(only(e.incidents()).state, 'open');
});
