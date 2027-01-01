/**
 * A rehearsal from the first bad reading to the last message, on made-up records and with a sink in memory (#29).
 * It opens no connection, so it shows that the parts work together and nothing about a real channel.
 *
 *   node src/incidents/rehearse.ts        prints the receipt; exit code 1 when a step went otherwise than planned
 */
import { canonicalize, digestOf, ManualClock, toUtc, parseUtc } from '#shared';
import type { ResourceIncident, ResourceSubject } from './contract.ts';
import { IncidentEngine } from './engine.ts';
import { MemorySink, Outbox } from './outbox.ts';
import { observeResource, type ResourceObservation } from './resource.ts';
import { correlateDeployments, watchReport } from './signals.ts';
import { renderTimeline } from './timeline.ts';

export const REHEARSAL_SCHEMA = 'axal.incident-rehearsal/1' as const;
const EPOCH = '2026-01-05T00:00:00.000Z';
const REPOSITORY = 'fixture/repo';
const SHA = 'a'.repeat(40);
const subject: ResourceSubject = { kind: 'resource', project: 'fixture', account: 'main', resource: 'jobs', resourceKind: 'queue', environment: 'production' };
const minute = (n: number): string => toUtc(parseUtc(EPOCH) + n * 60_000);

export interface Rehearsal { schemaVersion: typeof REHEARSAL_SCHEMA; data: 'synthetic'; sink: 'memory'; steps: { step: string; expected: string; got: string; ok: boolean }[]; ok: boolean; digest: string }

export function rehearse(): Rehearsal {
  const steps: Rehearsal['steps'] = [];
  const check = (step: string, expected: unknown, got: unknown): void => { const [a, b] = [canonicalize(expected), canonicalize(got)]; steps.push({ step, expected: a, got: b, ok: a === b }); };
  const clock = new ManualClock(minute(0));
  const scope = { repository: REPOSITORY, services: {}, resources: [subject] };
  let engine = new IncidentEngine({ scope, clock });
  // The second delivery arrives, and its answer is lost.
  const sink = new MemorySink((attempt) => (attempt === 2 ? 'lost-after' : null));
  let outbox = new Outbox({ sink });
  const until = (time: string): void => { clock.advance(Math.max(0, parseUtc(time) - clock.nowMs())); };
  const readings: ResourceObservation[] = [];
  const read = (status: ResourceObservation['status'], from: number, to: number, value: number | null, extra: Partial<ResourceObservation> = {}): ResourceObservation => {
    const { kind: _, ...place } = subject;
    const o = observeResource({
      ...place, signal: 'queue-dead-letters', comparison: 'limit', status, value, threshold: 5, windowFrom: minute(from), windowTo: minute(to), receivedAt: minute(to + 1), staleAt: minute(to + 30),
      ruleDigest: digestOf('rule'), evidenceDigest: digestOf([status, from, to, value]), source: 'cloudflare-metric', ...extra,
    });
    readings.push(o);
    return o;
  };
  const take = (o: ResourceObservation): void => { until(o.receivedAt); const { refused } = engine.ingest([o]); if (refused.length) check('every reading is admitted', [], refused); outbox.plan(engine.incidents()); };
  const now = (): ResourceIncident => engine.resources()[0]!;
  const kinds = (): string[] => sink.messages.map((message) => message.kind);
  const expected = [{ subject, signals: ['queue-dead-letters', 'queue-backlog'] as const }];

  take(read('normal', 0, 10, 0));
  check('a normal reading opens nothing', [0, 0], [engine.incidents().length, outbox.drain().delivered]);
  const bad = read('anomaly', 10, 20, 9);
  take(bad);
  outbox.drain();
  check('a bad reading opens one incident and sends one message', ['open', ['opened']], [now().state, kinds()]);
  take(bad);
  outbox.drain();
  check('the same reading again is no news', [['opened'], 1], [kinds(), engine.incidents().length]);
  check('a deployment close in time is named and not blamed', ['near', [15], null], (() => {
    const near = correlateDeployments(now(), [{ subject, repository: REPOSITORY, releaseSha: SHA, at: minute(-5), verified: true, evidenceDigest: digestOf('d') }, { subject, repository: REPOSITORY, releaseSha: 'b'.repeat(40), at: minute(9), verified: false, evidenceDigest: digestOf('u') }], { repository: REPOSITORY, complete: true });
    return [near.state, near.releases.map((item) => item.minutesBefore), now().release];
  })());
  take(read('unknown', 20, 30, null, { completeness: 'partial', gap: 'access-lost' }));
  check('a lost signal is no recovery', 'open', now().state);
  take(read('normal', 30, 40, 1, { staleAt: minute(41) }));
  check('a normal reading that was already stale is no recovery', ['open', true], [now().state, now().uncertainty.includes('stale-reading')]);
  const saved = [engine.checkpoint(), outbox.snapshot()] as const;
  engine = IncidentEngine.restore(saved[0], { scope, clock });
  outbox = Outbox.restore(saved[1], { sink });
  check('after a restart the state is the same', saved[0], engine.checkpoint());
  take(read('normal', 40, 50, 1));
  const lost = outbox.drain();
  check('a good reading ends it, and the lost answer is kept as unknown', ['recovered', 1], [now().state, lost.unknown]);
  outbox.reconcile();
  outbox.drain();
  check('the message that arrived is not sent again', ['opened', 'recovered'], kinds());
  const watch = watchReport(expected, readings, clock);
  check('a signal that nobody read stays visible after the recovery', [false, ['current', 'never-read']], [watch.complete, watch.watches.map((item) => item.state)]);
  until(minute(500));
  check('silence makes the good reading stale', ['stale', 'never-read'], watchReport(expected, readings, clock).watches.map((item) => item.state));
  const text = renderTimeline(now());
  check('the timeline holds the first problem, the refused recovery and the real one', [true, true, true], ['first problem', 'not counted: stale-reading', 'accepted as recovery'].map((part) => text.includes(part)));
  return { schemaVersion: REHEARSAL_SCHEMA, data: 'synthetic', sink: 'memory', steps, ok: steps.every((step) => step.ok), digest: digestOf(steps) };
}
if (import.meta.main) { const out = rehearse(); console.log(JSON.stringify(out, null, 2)); if (!out.ok) process.exitCode = 1; }
