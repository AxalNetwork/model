import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deriveId, ManualClock, nowUtc, openDatabase } from '#shared';
import { claim, POLICY, PROJECT, sourceRef } from '#test-support/records';
import { withdrawnAuthority } from '../security/index.ts';
import { World } from '../security/testing.ts';
import { createSnapshot, operatorEngine, readSupportReport, restoreSnapshot, STATE_FILE, status, supportReport } from '../src/operations/index.ts';
import { askStudio, createExample, readConfig, suspendAsk } from '../src/operations/ask/index.ts';
import { runPlan } from '../src/planner/index.ts';
import { approvedPlan, decide, harness, SyntheticExecutor } from '../src/planner/testing.ts';
import type { Scenario } from './scenarios.ts';

const prompt = 'Which Worker handles POST /api/ventures/1/stage?';
const elapsed = (started: number): number => Math.round((performance.now() - started) * 10) / 10;

/** The two operator labels are roles played in one process. This never approves or resumes the live service. */
export const pilotSupport: Scenario = async dir => {
  const live = join(dir, STATE_FILE), h = harness({}, live), clock = h.clock;
  const source = sourceRef(), keep = sourceRef({ id: deriveId('src', 'pilot-keep') });
  const operator = { project: PROJECT, policyVersion: POLICY, clock, actorId: 'human:operator-1' };
  try {
    const world = new World({ clock, db: h.db });
    const granted = world.bundle(world.grant('agent:writer-1', { capabilities: ['source.read'], resources: [{ type: 'path', id: 'src/' }], dataClasses: ['public_source'] }), 'human:approver-2');
    assert.ok(world.engine.admitGrant(granted).ok);
    const evidence = claim({ statement: 'SYNTHETIC-PILOT-WITHDRAWN' });
    for (const record of [source, keep, evidence]) h.engine.records.put(record);
    const plan = approvedPlan(h);
    const backup = await createSnapshot(h.db, join(dir, 'backups'), { id: 'known-good', project: PROJECT, clock });
    const later = sourceRef({ id: deriveId('src', 'pilot-after-backup') });
    h.engine.records.put(later);
    await runPlan(h.engine, plan.id, new SyntheticExecutor(h, plan), { ttlMs: 60_000, runId: 'pilot-map', maxSteps: 1 });
    const writer = plan.steps[1]!;
    const running = h.engine.start({ requestId: 'pilot-writer', taskId: writer.task.id, actorId: writer.assignee, ttlMs: 60_000 });
    assert.ok(running.ok);
    const check = { taskId: writer.task.id, actorId: writer.assignee, fence: running.value.fence, path: writer.task.writePaths[0]! };
    assert.equal(h.engine.writeRefusal(check), null);
    const askClock = new ManualClock('2026-12-27T12:00:00.000Z');
    const config = await createExample(join(dir, 'questions'), { clock: askClock, files: { 'documentation/private-notes.md': null } });
    const approvedConfig = readConfig(config);
    const smoke = async () => {
      const answer = await askStudio(prompt, approvedConfig, { clock: askClock });
      assert.equal(answer.status, 'answered');
      assert.ok(answer.claims.length > 0 && answer.claims.every(item => item.places.length > 0));
      assert.equal(answer.commit, approvedConfig.commit);
      return answer.claims;
    };
    const baseline = await smoke();
    const wrongConfig = await createExample(join(dir, 'other-release'), { clock: askClock,
      files: { 'documentation/private-notes.md': null, 'documentation/regression.txt': 'Synthetic different release.' } });
    const wrongGraph = readConfig(wrongConfig).graph;
    const detectStarted = performance.now();
    const regression = await askStudio(prompt, { ...approvedConfig, graph: wrongGraph }, { clock: askClock });
    assert.equal(regression.status, 'abstained');
    assert.deepEqual(regression.reasons, ['SNAPSHOT_MISMATCH']);
    const detectMs = elapsed(detectStarted);

    const haltStarted = performance.now();
    const halt = operatorEngine(h.db, operator).halt({ actorId: operator.actorId, reason: 'Synthetic pilot safety stop.' });
    assert.deepEqual(suspendAsk(config), { state: 'suspended', changed: true });
    const haltMs = elapsed(haltStarted);
    assert.deepEqual(suspendAsk(config), { state: 'suspended', changed: false });
    assert.deepEqual(operatorEngine(h.db, operator).halt({ actorId: operator.actorId, reason: 'Repeated stop.' }), halt);
    assert.equal(h.engine.writeRefusal(check), 'HALTED');
    assert.deepEqual((await askStudio(prompt, readConfig(config), { clock: askClock })).reasons, ['SERVICE_DISABLED']);
    const report = supportReport({ incident: 'stale-snapshot', clock, elapsedMs: Math.round(detectMs + haltMs), node: process.versions.node,
      checks: status(live, { clock, nodeVersion: process.version }), releaseDigest: null, backupDigest: backup.digest,
    });
    const output = join(dir, 'support.json');
    writeFileSync(output, JSON.stringify(report), { mode: 0o600 });
    assert.doesNotMatch(readFileSync(output, 'utf8'), /SYNTHETIC-PILOT-WITHDRAWN|pitch deck|human:operator|state\.sqlite/);
    assert.ok(world.revoke({ type: 'principal', id: 'human:approver-1' }, 'human:approver-2').ok);
    const authority = withdrawnAuthority(h.db);

    // The second operator role validates the report and restores into a separate file.
    const restoreStarted = performance.now();
    const second = { ...operator, actorId: 'human:operator-2' };
    const checked = readSupportReport(output, clock);
    assert.equal(checked.action, 'suspend');
    assert.equal(checked.backupDigest, backup.digest);
    const target = join(dir, 'restored.sqlite');
    clock.advance(1);
    const restored = restoreSnapshot(join(dir, 'backups', backup.id), target, { ...second, approvedDigest: backup.digest,
      revocations: { project: PROJECT, asOf: nowUtc(clock), revoked: [source.id], authority },
    });
    const restoreMs = elapsed(restoreStarted);

    const verifyStarted = performance.now(), recovered = openDatabase(target, { clock });
    try {
      const engine = operatorEngine(recovered, second);
      assert.equal(engine.haltId(), restored.haltId);
      assert.equal(engine.writeRefusal(check), 'HALTED');
      assert.equal(engine.leases.refusal(`tree:${plan.id}`, check.actorId, check.fence), 'STALE_FENCE');
      assert.equal(engine.clearHalt({ requestId: 'pilot-resume', decision: decide(h, halt, ['planner.resume']) }).ok, false);
      assert.equal(engine.records.get('SourceRef', source.id), undefined);
      assert.equal(engine.records.get('Claim', evidence.id), undefined);
      assert.ok(engine.records.get('SourceRef', keep.id));
      const lostRecords = [later].filter(record => !engine.records.get('SourceRef', record.id)).length;
      assert.equal(lostRecords, 1);
      const laterWorld = new World({ clock, db: recovered });
      const attempted = laterWorld.engine.authorize(world.signed(granted.grant, 'source.read', { type: 'path', id: 'src/a.ts', dataClass: 'public_source' }));
      assert.equal(attempted.allowed, false);
      assert.equal(laterWorld.engine.mayDecide('human:approver-1', 'grant.issue'), false);
      assert.deepEqual(await smoke(), baseline, 'the private fixture smoke matches the known good release');
      assert.equal(readConfig(config).enabled, false, 'the service stays suspended pending a human decision');
      const verifyMs = elapsed(verifyStarted);
      return { observed: 'Simulated operator A detected a stale snapshot and suspended the pilot. Simulated operator B restored the approved copy, checked withdrawal and reran the cited smoke question. One post-backup record was lost and zero withdrawn records were revived.',
        detectMs, haltMs, restoreMs, verifyMs, lostRecords, remainingRisk: 'Human release, independent operator review and owner recovery targets are pending.' };
    } finally { recovered.close(); }
  } finally { h.db.close(); }
};
