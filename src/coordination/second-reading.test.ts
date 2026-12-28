/** Defects that a second reading of this module found and reproduced (December 2026). Each test failed before its fix. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, ManualClock, openDatabase } from '#shared';
import { PROJECT, receipt, T0 } from '#test-support/records';
import { runPlan } from '../planner/index.ts';
import { approvedPlan, harness, SyntheticExecutor } from '../planner/testing.ts';
import { BucketDouble, QueueDouble } from './doubles.ts';
import * as c from './index.ts';

const SALT = 'synthetic-salt-synthetic-salt-0001';
const DAY = 86_400_000;
const TASK = c.opaqueTaskId(SALT, 'task_00000001');
const config = c.sealMessage('RemoteConfig', { project: PROJECT, id: `art_${'c'.repeat(32)}`, services: ['queue', 'objects'], maxMessagesPerRun: 50, retentionDays: 30 });
function world(clock = new ManualClock(T0), lockMs = 0) {
  const approvals = { isCurrent: () => true };
  const db = openDatabase(':memory:', { clock });
  const objects = new BucketDouble(clock, lockMs);
  return {
    clock, objects, queue: new QueueDouble(clock),
    outbox: new c.Outbox(openDatabase(':memory:', { clock }), { clock, project: PROJECT, approvals, remote: () => config }),
    inbox: new c.Inbox(db, { clock, project: PROJECT, approvals }),
    evidence: new c.EvidenceStore(db, objects, { clock, project: PROJECT, remote: () => config }),
  };
}
const published = (n = 1) => c.publishReceipt(receipt({ id: `rcp_${String(n).padStart(8, '0')}` }), TASK);

test('a receipt revoked while its bytes are on the way is not returned', async () => {
  const w = world();
  const key = await w.evidence.put(published());
  const reading = w.evidence.get(key);
  w.evidence.revoke(key);
  await assert.rejects(reading, { code: 'REVOKED' });
});

test('a receipt that expires while its bytes are on the way is not returned', async () => {
  const w = world();
  const key = await w.evidence.put(published());
  w.clock.advance(30 * DAY - 1);
  const reading = w.evidence.get(key);
  w.clock.advance(1);
  await assert.rejects(reading, { code: 'EXPIRED' });
});

test('a receipt revoked and swept during its upload does not stay in the bucket', async () => {
  const w = world();
  const create = w.objects.create.bind(w.objects);
  let arrive = (): void => {};
  const slow = new Promise<void>((resolve) => { arrive = resolve; });
  w.objects.create = async (r, b) => { await slow; return create(r, b); };
  const putting = w.evidence.put(published());
  const key = w.evidence.metadata()[0]!.objectKey;
  w.evidence.revoke(key);
  await w.evidence.sweep();
  arrive();
  await putting.catch(() => undefined);
  await w.evidence.sweep();
  assert.equal(w.objects.objects.size, 0, 'the revoked bytes are still stored');
});

test('a revocation during finishWrites does not break the other writes', async () => {
  const w = world();
  w.objects.down = true;
  for (const n of [1, 2, 3]) await assert.rejects(w.evidence.put(published(n)));
  w.objects.down = false;
  const keys = w.evidence.metadata().map((m) => m.objectKey);
  const run = w.evidence.finishWrites();
  w.evidence.revoke(keys[1]!);
  await run;
  assert.deepEqual(w.evidence.metadata().map((m) => m.state), ['stored', 'delete_pending', 'stored']);
});

test('a crash between mirroring and storing evidence loses no receipt', async () => {
  const h = harness();
  const w = world(h.clock);
  const plan = approvedPlan(h);
  await runPlan(h.engine, plan.id, new SyntheticExecutor(h, plan), { ttlMs: 60_000, runId: 'm' });
  const approval = h.engine.records.listByTask('Decision', deriveId('task', 'decisions'))[0]!;
  const mirror = () => c.mirrorPlan(h.engine, w.outbox, plan.id, { clock: h.clock, salt: SALT, ttlMs: DAY, approval });
  assert.ok(mirror().length > 0); // the process dies here, before `put`
  for (const r of mirror()) await w.evidence.put(r); // restarted
  await w.outbox.dispatch(w.queue);
  for (let i = 0; i < 8; i += 1) { w.queue.deliver((b) => w.inbox.receive(b)); h.clock.advance(30_000); }
  const pointed = w.outbox.heads().filter((e) => e.receipt).length;
  const findings = await c.compare(w);
  assert.ok(w.objects.objects.size >= pointed || findings.length > 0, `${pointed} heads point at a receipt, ${w.objects.objects.size} are stored, compare reports ${JSON.stringify(findings)}`);
});

test('repair does not report a blocked message as repaired', async () => {
  const w = world();
  w.outbox.enqueue({ taskId: TASK, revision: 1, state: 'running', approvalDigest: digestOf('approval'), expiresAt: '2026-12-31T12:00:00.000Z', receipt: null });
  w.queue.down = true;
  for (let i = 0; i < 12; i += 1) { await w.outbox.dispatch(w.queue); w.clock.advance(300_000); }
  w.queue.down = false;
  const left = await c.repair(await c.compare(w), w);
  await w.outbox.dispatch(w.queue);
  assert.ok(w.queue.messages.length === 1 || left.length > 0, `sent ${w.queue.messages.length}, left ${JSON.stringify(left)}, ${w.outbox.events()[0]!.state}`);
});
