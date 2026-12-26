/** Faults that a second reader reproduced. Each test failed on the version that reader had. */
import assert from 'node:assert/strict';
import { test as it } from 'node:test';
import { MemorySink, Outbox } from '../index.ts';
import { engine, incidentOf, OLD, shuffled, random, smoke, test } from './support.ts';

const fail = smoke('failed', { start: 0, at: 5 });
const pass = smoke('passed', { start: 6, at: 7 });
const lost = smoke('unknown', { at: 20, servedSha: null, completeness: 'partial', gap: 'access-lost' });

it('a recovery does not outlive a lost signal or a check of another version', () => {
  for (const later of [lost, smoke('failed', { start: 19, at: 20, servedSha: OLD })]) for (let seed = 1; seed <= 6; seed += 1) {
    const incident = incidentOf(...shuffled([fail, pass, later], random(seed)))!;
    assert.equal(incident.state, 'unknown');
    assert.equal(incident.ownerAction, 'restore-the-missing-signal');
    assert.ok(incident.original, 'the first problem is still named');
  }
  assert.equal(incidentOf(fail, pass, lost, smoke('passed', { start: 21, at: 22 }))!.state, 'recovered');
});
it('a failure seen again after a pass is not merged into its first sight', () => {
  const again = [smoke('failed', { runId: 1, attempt: 1, start: 0, at: 5 }), smoke('passed', { runId: 2, attempt: 1, start: 10, at: 12 }), smoke('failed', { runId: 1, attempt: 1, start: 19, at: 20 })];
  for (let seed = 1; seed <= 6; seed += 1) assert.equal(incidentOf(...shuffled(again, random(seed)))!.state, 'open');
});
it('an open incident is told once the sink accepts again, and only once', () => {
  let broken = true;
  const sink = new MemorySink(() => (broken ? 'refused' : null));
  const outbox = new Outbox({ sink });
  const world = engine();
  world.ingest([fail]);
  for (let i = 0; i < 3; i += 1) { outbox.plan(world.incidents()); outbox.drain(); }
  assert.equal(sink.messages.length, 0);
  broken = false;
  for (let i = 0; i < 4; i += 1) { outbox.plan(world.incidents()); outbox.drain(); outbox.reconcile(); }
  assert.deepEqual(sink.messages.map((message) => message.kind), ['opened']);
});
it('a reason that arrives after the recovery is not a second recovery', () => {
  const sink = new MemorySink();
  const outbox = new Outbox({ sink });
  const world = engine();
  for (const next of [test('failed', { runId: 1, attempt: 1, start: 0, at: 5 }), test('passed', { runId: 1, attempt: 2, start: 6, at: 8 }), test('failed', { runId: 1, attempt: 1, start: 0, at: 5, reason: 'code-error' })]) { world.ingest([next]); outbox.plan(world.incidents()); outbox.drain(); }
  assert.deepEqual(sink.messages.map((message) => message.kind), ['opened', 'recovered']);
});
