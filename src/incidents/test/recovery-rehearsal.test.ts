import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { detect } from '../../../packages/cloudflare-connector/automation/index.ts';
import { importConnectorObservations } from '../index.ts';
import { candidate, development, previous, repository, staging, telemetry, time } from '../recovery-fixture.ts';
import { rehearseRecovery } from '../rehearse-recovery.ts';

test('same-alias histories and commits must match the exact observation environment and repository', () => {
  const clock = new ManualClock(time(15));
  const verdicts = detect(telemetry(staging, 5, 10, 4), clock);
  const own = { state: 'read', complete: true, readAt: time(15), deployments: [{ at: time(0), versions: [{ ref: previous.digest, percentage: 100 }] }],
    resource: { account: development.account, alias: development.resource, kind: 'worker', environment: 'development' } } as const;
  const later = { ...own, resource: { ...own.resource, environment: 'staging' as const } };
  const links = { [previous.digest]: { repository, releaseSha: previous.commitSha, evidenceDigest: digestOf('previous deployment') } };
  const read = (histories: Parameters<typeof importConnectorObservations>[1]['histories'], commits = links) => importConnectorObservations(verdicts, { project: development.project, repository, histories, commits });
  assert.equal(verdicts.length, 2);
  assert.ok(read([own]).observations.every((row) => row.release === null));
  assert.ok(read([own, later]).observations.every((row) => row.release?.releaseSha === previous.commitSha));
  assert.deepEqual(read([own, later, later]), read([own, later]));
  assert.ok(read([later, { ...later, deployments: [{ at: time(0), versions: [{ ref: candidate.digest, percentage: 100 }] }] }]).observations.every((row) => row.release === null));
  assert.ok(read([later], { [previous.digest]: { ...links[previous.digest]!, repository: 'fixture/other', releaseSha: candidate.commitSha } }).observations.every((row) => row.release === null));
});

test('lease takeover, evidence withdrawal and loss of acknowledgment preserve a single authoritative recovery', async () => {
  const [normal, reordered] = await Promise.all([rehearseRecovery(), rehearseRecovery({ reverse: true })]);
  assert.deepEqual(normal, reordered);
  assert.deepEqual(normal.metrics, {
    correct: 4, cases: 4, diagnosticPrecision: 1, falseAttribution: 0, unverifiedCauses: 3, unverifiedRecoveries: 6,
    recoveryMs: 600_000, observations: 12, duplicates: 15, contested: 1, unlinked: { mixed_versions: 2 },
  });
  assert.deepEqual([normal.rollback.pending, normal.rollback.terminal, normal.rollback.late, normal.rollback.revoked], ['running', 'recovered', 'LEASE_LOST', 'SCOPE_REVOKED']);
  assert.deepEqual([normal.rollback.effects, normal.rollback.stagingEffects], [3, 0]);
  assert.deepEqual(normal.notification.incident, ['opened', 'recovered']);
  assert.deepEqual(normal.notification.escalations, [['OPENED', 'on-call'], ['BLOCKED', 'incident-lead'], ['ESCALATED', 'incident-lead']]);
  assert.equal(normal.proposal.action, 'worker.rollback');
  assert.match(normal.timeline, /first problem/);
  assert.match(normal.timeline, /A signal could not be read/);
  assert.match(normal.timeline, /STALE_HOLDER_REJECTED/);
  assert.equal(normal.recovery.status, 'verified');
  assert.equal(normal.investigation.find((row) => row.id === 'contested')?.report.limits.includes('CONTESTED_ALARM'), true);
  assert.equal(normal.investigation.find((row) => row.id === 'missing-history')?.report.limits.includes('HISTORY_INCOMPLETE'), true);
  assert.equal(normal.investigation.find((row) => row.id === 'untrusted-replay')?.report.exclusions.EVIDENCE_UNADMITTED, 1);
  assert.deepEqual(normal.unavailable.map((r) => r.status), Array(6).fill('unverified'));
  assert.ok(normal.unavailable[1]?.reasons.includes('BASELINE_CHANGED'));
  assert.ok(normal.unavailable[3]?.reasons.includes('PERMISSION_WITHDRAWN'));
  assert.ok(normal.unavailable[4]?.reasons.includes('OTHER_POSTURE_TARGET'));
  assert.ok(normal.investigation.every((row) => row.report.timeline.every((item) => item.kind !== 'operation' || item.pin === null)));
  const { digest, ...body } = normal;
  assert.equal(digest, digestOf(body));
});
