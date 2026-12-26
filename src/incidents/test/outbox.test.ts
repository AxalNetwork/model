import assert from 'node:assert/strict';
import { test as it } from 'node:test';
import { MemorySink, Outbox, type OperationalObservation } from '../index.ts';
import { engine, R, random, shuffled, smoke, test } from './support.ts';

const fail = test('failed', { runId: 1, attempt: 1, start: 0, at: 5 });
const pass = test('passed', { runId: 1, attempt: 2, start: 6, at: 8 });
const world = (events: OperationalObservation[]) => { const e = engine(); e.ingest(events); return e.releases(); };
/** `n` releases that each have one failure. */
const many = (n: number) => world(Array.from({ length: n }, (_, i) => test('failed', { runId: i + 1, attempt: 1, start: 0, at: 5, releaseSha: (i + 1).toString(16).padStart(40, '0') })));
const kinds = (sink: MemorySink): string[] => sink.messages.map((message) => message.kind);

it('has no other sink and no way to name a channel', () => {
  class Other extends MemorySink {}
  for (const sink of [new Other(), { deliver: () => 'accepted', has: () => false }, null]) assert.throws(() => new Outbox({ sink: sink as never }));
  assert.equal(new Outbox({ sink: new MemorySink(), ...({ channel: 'C1' } as object) }).snapshot().includes('C1'), false);
});
it('a message is closed metadata', () => {
  const outbox = new Outbox({ sink: new MemorySink() });
  outbox.plan(world([smoke('failed', { start: 0, at: 1 })]));
  const { message } = outbox.deliveries()[0]!;
  assert.deepEqual(Object.keys(message).sort(), ['hosts', 'incidentId', 'key', 'kind', 'openTracks', 'original', 'owner', 'ownerAction', 'schemaVersion', 'state', 'subject', 'uncertainty', 'unknownTracks']);
  assert.deepEqual(Object.keys(message.subject).sort(), ['environment', 'kind', 'releaseSha', 'repository', 'service']);
  assert.doesNotMatch(JSON.stringify(message), /https?:|@|token|channel/i);
});
it('repeats of a known problem are not news, and planning twice sends once', () => {
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  for (let i = 1; i <= 5; i += 1) { outbox.plan(world(Array.from({ length: i }, (_, n) => test('failed', { runId: n + 1, attempt: 1, start: 0, at: 5 + n })))); outbox.plan(world([fail])); outbox.drain(); }
  assert.deepEqual(kinds(sink), ['opened']);
});
it('a slow sink gets the latest state, with the first problem in it', () => {
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  outbox.plan(world([fail]));
  assert.equal(outbox.plan(world([fail, pass])).replaced, 1);
  outbox.drain();
  assert.deepEqual(kinds(sink), ['recovered']);
  assert.equal(sink.messages[0]!.original!.status, 'failed');
});
it('takes back a recovery that late evidence disproves', () => {
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  // The late failure overlaps the pass, so the evidence says again what the first message said.
  for (const events of [[fail], [fail, pass], [fail, pass, test('failed', { runId: 9, attempt: 1, start: 0, at: 7 })]]) { outbox.plan(world(events)); outbox.drain(); }
  assert.deepEqual(kinds(sink), ['opened', 'recovered', 'reopened']);
  assert.equal(new Set(sink.messages.map((message) => message.key)).size, 3);
});

for (const [name, fault, arrived] of [['before', 'lost-before', 0], ['after', 'lost-after', 1]] as const) it(`an answer lost ${name} arrival is unknown, is not repeated blindly, and arrives once`, () => {
  const sink = new MemorySink((attempt) => (attempt === 1 ? fault : null));
  const outbox = new Outbox({ sink });
  outbox.plan(world([fail]));
  assert.equal(outbox.drain().unknown, 1);
  assert.equal(outbox.deliveries()[0]!.state, 'delivery-unknown');
  assert.equal(outbox.drain().delivered, 0);
  assert.equal(sink.messages.length, arrived);
  assert.deepEqual(outbox.reconcile(), arrived ? { delivered: 1, requeued: 0 } : { delivered: 0, requeued: 1 });
  outbox.drain();
  assert.deepEqual(kinds(sink), ['opened']);
  assert.equal(outbox.deliveries()[0]!.state, 'delivered');
});
it('a crash at any saved point sends every message exactly once', () => {
  const incidents = many(6);
  const saved: { snapshot: string; arrived: number }[] = [];
  const probe = new MemorySink();
  const first = new Outbox({ sink: probe, persist: (snapshot) => saved.push({ snapshot, arrived: probe.messages.length }) });
  first.plan(incidents);
  first.drain();
  assert.equal(saved.length, 13);
  for (const { snapshot, arrived } of saved) for (const extra of [0, 1]) {
    // `extra`: the message that was being sent did arrive before the crash.
    const sink = new MemorySink();
    for (const message of probe.messages.slice(0, arrived + (snapshot.includes('"sending"') ? extra : 0))) sink.deliver(message);
    const outbox = Outbox.restore(snapshot, { sink });
    assert.equal(outbox.deliveries().filter((delivery) => delivery.state === 'delivery-unknown').length, snapshot.includes('"sending"') ? 1 : 0);
    outbox.plan(incidents);
    outbox.reconcile();
    outbox.drain();
    assert.deepEqual(sink.messages.map((message) => message.key).sort(), probe.messages.map((message) => message.key).sort());
  }
});
it('an older ledger does not send again what the sink holds', () => {
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  outbox.plan(many(3));
  const old = outbox.snapshot();
  outbox.drain();
  const again = Outbox.restore(old, { sink });
  again.drain();
  assert.deepEqual([sink.messages.length, sink.attempts, again.deliveries().every((delivery) => delivery.state === 'delivered')], [3, 3, true]);
});
it('does not resend an old message when a newer one exists', () => {
  const sink = new MemorySink((attempt) => (attempt === 1 ? 'lost-before' : null));
  const outbox = new Outbox({ sink });
  outbox.plan(world([fail]));
  outbox.drain();
  outbox.plan(world([fail, pass]));
  outbox.reconcile();
  outbox.drain();
  assert.deepEqual(kinds(sink), ['recovered']);
  assert.deepEqual(outbox.deliveries().map((delivery) => delivery.state), ['superseded', 'delivered']);
});
it('a refusal is tried three times and then shown as failed', () => {
  const sink = new MemorySink(() => 'refused');
  const outbox = new Outbox({ sink });
  outbox.plan(world([fail]));
  for (let i = 0; i < 6; i += 1) outbox.drain();
  assert.deepEqual([sink.attempts, outbox.deliveries()[0]!.state], [3, 'failed']);
});
it('a full outbox hands incidents back, and they are sent after a drain', () => {
  const sink = new MemorySink();
  const outbox = new Outbox({ sink, maxPending: 4 });
  const incidents = many(10);
  for (let round = 0; round < 3; round += 1) { outbox.plan(incidents); assert.ok(outbox.deliveries().filter((delivery) => delivery.state === 'pending').length <= 4); outbox.drain(4); }
  assert.equal(sink.messages.length, 10);
  assert.equal(outbox.plan(incidents).deferred.length, 0);
});
it('the emergency stop holds across a restart and in the middle of a drain, and loses nothing', () => {
  const sink = new MemorySink();
  let outbox = new Outbox({ sink, persist: () => { if (sink.messages.length === 2 && !outbox.stopped) outbox.stop(); } });
  const incidents = many(5);
  outbox.plan(incidents);
  assert.equal(outbox.drain().stopped, true);
  assert.equal(sink.messages.length, 2);
  outbox = Outbox.restore(outbox.snapshot(), { sink });
  outbox.plan(incidents);
  assert.deepEqual([outbox.stopped, outbox.drain().delivered], [true, 0]);
  outbox.resume();
  outbox.drain();
  assert.equal(sink.messages.length, 5);
});
it('refuses a snapshot that was changed', () => {
  const outbox = new Outbox({ sink: new MemorySink() });
  outbox.plan(world([fail]));
  for (const text of ['', 'null', outbox.snapshot().replace('"pending"', '"delivered"')]) assert.throws(() => Outbox.restore(text, { sink: new MemorySink() }), { code: 'OUTBOX_INVALID' });
});
it('200 random runs with faults and crashes: no key arrives twice, and the last message tells the final state', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const next = random(seed);
    const events = shuffled([fail, pass, test('failed', { runId: 2, attempt: 1, start: 9, at: 10 }), test('passed', { runId: 3, attempt: 1, start: 11, at: 12 }), smoke('failed', { start: 1, at: 2 }), smoke('passed', { start: 3, at: 4, servedSha: R })], next);
    const sink = new MemorySink((attempt) => (attempt > 60 || next() < 0.6 ? null : next() < 0.5 ? 'lost-before' : 'lost-after'));
    let outbox = new Outbox({ sink });
    const e = engine();
    const tick = (): void => { outbox.plan(e.releases()); outbox.drain(1); if (next() < 0.5) outbox = Outbox.restore(outbox.snapshot(), { sink }); if (next() < 0.7) outbox.reconcile(); };
    for (const one of events) { e.ingest([one]); tick(); }
    for (let i = 0; i < 6; i += 1) { outbox.reconcile(); outbox.plan(e.releases()); outbox.drain(); }
    const keys = sink.messages.map((message) => message.key);
    assert.equal(new Set(keys).size, keys.length, `seed ${seed}`);
    const last = outbox.deliveries().at(-1)!;
    if (last.state === 'delivered') assert.equal(sink.messages.at(-1)!.state, e.releases()[0]!.state, `seed ${seed}`); else assert.equal(last.state, 'failed', `seed ${seed}`);
  }
});
