import assert from 'node:assert/strict';
import { test as it } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { RESOURCE_SIGNALS } from '../../../packages/cloudflare-connector/automation/index.ts';
import { correlateDeployments, IncidentEngine, observeResource, reconcileSignals, SIGNALS, watchReport, type DeploymentEvent, type ResourceObservation, type ResourceSubject } from '../index.ts';
import { rehearse } from '../rehearse.ts';

const at = (hour: number, minute = 0): string => new Date(Date.UTC(2026, 0, 5, hour, minute)).toISOString();
const place = { project: 'fixture', account: 'main', resource: 'api', resourceKind: 'worker', environment: 'production' } as const;
const subject: ResourceSubject = { kind: 'resource', ...place };
const read = (status: ResourceObservation['status'], hour: number, over: Partial<ResourceObservation> = {}): ResourceObservation => observeResource({
  ...place, signal: 'worker-errors', comparison: 'limit', status, value: status === 'unknown' ? null : status === 'normal' ? 1 : 9, threshold: 5, windowFrom: at(hour), windowTo: at(hour + 1), receivedAt: at(hour + 1, 1), staleAt: at(hour + 3),
  ruleDigest: digestOf('rule'), evidenceDigest: digestOf([status, hour]), source: 'cloudflare-metric', ...(status === 'unknown' ? { completeness: 'partial', gap: 'access-lost' } : {}), ...over,
});
const incident = (...readings: ResourceObservation[]) => { const engine = new IncidentEngine({ scope: { repository: 'fixture/repo', services: {}, resources: [subject] }, clock: new ManualClock(at(23)) }); assert.deepEqual(engine.ingest(readings).refused, []); return engine.incidents()[0]!; };
const deployed = (hour: number, letter: string, verified = true): DeploymentEvent => ({ subject, repository: 'fixture/repo', releaseSha: letter.repeat(40), at: at(hour), verified, evidenceDigest: digestOf(letter) });

it('the connector sends no signal that the contract refuses, and what it cannot send is a known list', () => {
  const found = reconcileSignals(RESOURCE_SIGNALS);
  assert.deepEqual(found.refused, []);
  // A signal that stops being sent, or `database-errors` once it is sent, must also change docs/incidents/README.md. The connector may fill the other three first.
  const known = ['queue-backlog', 'database-errors', 'storage-bytes', 'workflow-failures'];
  assert.deepEqual(found.unsent.filter((signal) => !known.includes(signal)), []);
  assert.ok(found.unsent.includes('database-errors'));
  assert.equal(found.agreed.length + found.unsent.length, SIGNALS.length);
  assert.deepEqual(reconcileSignals(['worker-errors', 'made-up']).refused, ['made-up']);
});

it('every signal of the contract opens and ends an incident', () => {
  for (const signal of SIGNALS) {
    assert.equal(incident(read('anomaly', 1, { signal })).state, 'open', signal);
    assert.equal(incident(read('anomaly', 1, { signal }), read('normal', 2, { signal })).state, 'recovered', signal);
    assert.equal(incident(read('unknown', 1, { signal })).state, 'unknown', signal);
  }
});

it('current, stale, unreadable and never read are four different things', () => {
  const states = (readings: ResourceObservation[], hour: number) => watchReport([{ subject, signals: ['worker-errors'] }], readings, new ManualClock(at(hour))).watches[0]!.state;
  assert.equal(states([], 5), 'never-read');
  assert.equal(states([read('normal', 1)], 2), 'never-read', 'it has not arrived yet');
  assert.equal(states([read('normal', 1)], 3), 'current');
  assert.equal(states([read('normal', 1)], 4), 'stale');
  assert.equal(states([read('normal', 1), read('unknown', 2)], 4), 'unreadable');
  assert.equal(states([read('unknown', 2, { gap: 'stale' })], 4), 'stale');
  assert.equal(states([read('normal', 2, { resource: 'other' })], 4), 'never-read', 'another resource says nothing');
  const report = watchReport([{ subject, signals: ['worker-errors', 'worker-cpu-us'] }], [read('normal', 1)], new ManualClock(at(3)));
  assert.deepEqual([report.complete, report.counts], [false, { current: 1, stale: 0, unreadable: 0, 'never-read': 1 }]);
  assert.equal(watchReport([], [], new ManualClock(at(3))).complete, false, 'watching nothing is not complete');
});

it('a deployment close in time is named, never blamed, and an incomplete record proves no absence', () => {
  const bad = incident(read('anomaly', 10));
  const near = correlateDeployments(bad, [deployed(1, 'a'), deployed(9, 'b'), deployed(11, 'c'), deployed(12, 'd'), deployed(8, 'e', false)], { repository: 'fixture/repo', complete: true });
  assert.deepEqual([near.state, near.releases.map((item) => [item.releaseSha[0], item.position, item.minutesBefore])], ['near', [['c', 'during', 0], ['b', 'before', 60]]]);
  assert.match(near.note, /no proof/);
  assert.equal(correlateDeployments(bad, [deployed(1, 'a')], { repository: 'fixture/repo', complete: true }).state, 'none-near');
  assert.equal(correlateDeployments(bad, [deployed(9, 'a', false)], { repository: 'fixture/repo', complete: false }).state, 'unknown', 'an unverified one does not count');
  const link = { repository: 'fixture/repo', releaseSha: 'f'.repeat(40), evidenceDigest: digestOf('f') };
  assert.deepEqual(correlateDeployments(incident(read('anomaly', 10, { release: link })), [deployed(9, 'b')], { repository: 'fixture/repo', complete: true }).releases.map((item) => item.position), ['all-traffic']);
  assert.equal(correlateDeployments(incident(read('unknown', 10)), [deployed(9, 'b')], { repository: 'fixture/repo', complete: true }).state, 'unknown', 'no problem was proven');
});

it('the rehearsal goes as planned, and the same way each time', () => {
  const [one, two] = [rehearse(), rehearse()];
  assert.deepEqual(one.steps.filter((step) => !step.ok), []);
  assert.ok(one.steps.length >= 12);
  assert.equal(one.digest, two.digest);
});

it('equal aliases in other environments and repositories cannot explain a deployment', () => {
  const bad = incident(read('anomaly', 10));
  const local = deployed(9, 'a');
  const foreign = { ...local, subject: { ...subject, environment: 'staging' as const } };
  const options = { repository: 'fixture/repo', complete: true };
  assert.deepEqual(correlateDeployments(bad, [foreign, { ...local, repository: 'fixture/other' }], options).releases, []);
  assert.equal(correlateDeployments(bad, [local, deployed(9, 'b')], options).state, 'unknown');
  assert.equal(correlateDeployments(bad, [local, local], options).releases.length, 1);
});

it('a normal value under a weakened fixed threshold cannot close the incident', () => {
  const engineResult = incident(read('anomaly', 1), read('normal', 2, { threshold: 10 }));
  assert.equal(engineResult.state, 'open');
  assert.deepEqual(engineResult.uncertainty, ['other-rule']);
});

it('a shared reading or another rule cannot settle a direct telemetry gap', () => {
  const gap = read('unknown', 1);
  assert.equal(incident(gap, read('normal', 2, { attribution: 'shared' })).state, 'unknown');
  assert.equal(incident(gap, read('normal', 2, { ruleDigest: digestOf('replacement') })).state, 'unknown');
  assert.equal(incident(gap, read('normal', 2)).state, 'recovered');
});
