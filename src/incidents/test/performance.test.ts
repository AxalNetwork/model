import assert from 'node:assert/strict';
import { test as it } from 'node:test';
import { canonicalize } from '#shared';
import { MemorySink, Outbox, type OperationalObservation } from '../index.ts';
import { engine, random, shuffled, smoke, test } from './support.ts';

it('10,000 events in batches of 500: nothing dropped, a bounded outbox and one message for each incident', (t) => {
  const events: OperationalObservation[] = [];
  for (let i = 0; i < 2_500; i += 1) {
    const releaseSha = (i % 250 + 1).toString(16).padStart(40, '0');
    const start = i % 60;
    events.push(test('failed', { releaseSha, runId: i + 1, attempt: 1, start, at: start + 2, seen: start + 3 }), test('passed', { releaseSha, runId: i + 1, attempt: 2, start: start + 60, at: start + 70 }));
    events.push(smoke('passed', { releaseSha, servedSha: releaseSha, start: start + i / 1e3, at: start + 80 + i / 1e3 }), smoke('failed', { releaseSha, servedSha: releaseSha, start: start + i / 1e3, at: start + 5 + i / 1e3 }));
  }
  assert.equal(events.length, 10_000);
  const input = shuffled(events, random(1));
  const sink = new MemorySink();
  const outbox = new Outbox({ sink, maxPending: 100 });
  const e = engine();
  const began = performance.now();
  let peak = 0;
  let slowest = 0;
  for (let from = 0; from < input.length; from += 500) {
    const step = performance.now();
    const report = e.ingest(input.slice(from, from + 500));
    assert.deepEqual([report.deferred, report.refused.length], [0, 0]);
    slowest = Math.max(slowest, performance.now() - step);
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  }
  const incidents = e.incidents();
  let rounds = 0;
  while (outbox.plan(incidents).deferred.length || outbox.drain(100).remaining) { outbox.drain(100); rounds += 1; assert.ok(rounds < 20); }
  outbox.drain(100);
  const total = performance.now() - began;
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  const stats = e.stats();
  assert.deepEqual([stats.observations, stats.duplicates, incidents.length, sink.messages.length], [10_000, 0, 250, 250]);
  assert.equal(stats.maxLagMs, 60_000);
  const straight = engine({ maxBatch: 10_000 });
  straight.ingest(events);
  assert.equal(canonicalize(straight.incidents()), canonicalize(incidents));
  t.diagnostic(`10,000 events in ${total.toFixed(0)} ms, slowest batch ${slowest.toFixed(0)} ms, peak heap ${(peak / 2 ** 20).toFixed(0)} MB, dropped 0`);
  assert.ok(total < 30_000);
});
it('10,000 events of one incident stay quick', (t) => {
  const events = Array.from({ length: 10_000 }, (_, i) => test(i % 2 ? 'passed' : 'failed', { runId: i + 1, attempt: 1, start: i, at: i + 0.5 }));
  const e = engine();
  const began = performance.now();
  for (let from = 0; from < events.length; from += 500) { e.ingest(events.slice(from, from + 500)); e.incidents(); }
  const total = performance.now() - began;
  assert.deepEqual([e.incidents()[0]!.state, e.incidents()[0]!.tracks[0]!.episodes], ['recovered', 5_000]);
  t.diagnostic(`one incident of 10,000 events, read after each batch, in ${total.toFixed(0)} ms`);
  assert.ok(total < 30_000);
});
