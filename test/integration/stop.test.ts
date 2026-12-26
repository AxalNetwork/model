/** One stop and one set of approvals, in one database, seen by the modules that can act. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ManualClock, openDatabase, type Database, type Decision } from '#shared';
import { loadPolicy, parsePolicy, type Policy, type RevocationTarget } from '../../security/index.ts';
import { PROJECT, START, World } from '../../security/testing.ts';
import { makePlan, OperationEngine, type Change } from '../../packages/cloudflare-connector/operations/index.ts';
import { finish, PROFILE, type Lab } from '../../packages/cloudflare-connector/testing/exercises.ts';
import { buildArtifact, MockPlatform, TARGET } from '../../packages/cloudflare-connector/testing/platform.ts';
import { ConnectorWorld } from '../../packages/cloudflare-connector/testing/world.ts';
import { AutonomyHarness, ok, taskClass } from '../../src/autonomy/testing.ts';
import { HandoffWorld } from '../../src/github/handoff/testing.ts';

const folder = (t: TestContext): string => { const d = mkdtempSync(join(tmpdir(), 'axal-stop-')); t.after(() => { rmSync(d, { recursive: true, force: true }); }); return d; };
const code = (r: { ok: true } | { ok: false; code: string }): string => (r.ok ? 'OK' : r.code);
const stop = (w: World, target: RevocationTarget = { type: 'project', id: PROJECT } as RevocationTarget, by = 'agent:reader-1'): void => { assert.equal(w.revoke(target, by).ok, true); };

/** The operation engine of the connector with the real policy engine as the judge of approvals. */
function operations(w: World, platform: MockPlatform): { l: Pick<Lab, 'clock'>; engine: OperationEngine; submit: (change: Change) => Promise<{ id: string; decision: Decision }> } {
  const isAuthentic = (d: Decision): boolean => { const known = w.engine.usableDecision(d.id); return known.ok && known.decision.digest === d.digest; };
  const rules = { clock: w.clock, policyVersion: w.policy.version, deciders: { mayDecide: (id: string, action: string) => w.engine.mayDecide(id, action), isAuthentic } };
  const engine = new OperationEngine({ db: w.db, port: platform, rules, clock: w.clock, holder: 'engine-1', scopeIsCurrent: () => true });
  return {
    l: { clock: w.clock }, engine, submit: async (change) => {
      const plan = makePlan({ project: PROJECT, change, target: TARGET, from: await platform.read(TARGET), requestedBy: 'agent:coordinator-1' }, { clock: w.clock, profile: PROFILE });
      const { decision, attestation } = w.decide({ kind: 'Artifact', id: plan.id, digest: plan.digest }, { actions: [plan.approval.action], requestedBy: 'agent:coordinator-1' });
      const admitted = w.engine.admitDecision(decision, attestation);
      if (!admitted.ok) throw Object.assign(new Error(admitted.code), { code: admitted.code });
      engine.submit(plan, decision);
      return { id: plan.id, decision };
    },
  };
}
/** The policy in force plus the decisions that it denies. Only tests have it. */
const wider = (): Policy => { const doc = JSON.parse(readFileSync(new URL('../../security/policy.v1.json', import.meta.url), 'utf8')) as { decisions: object[] }; return parsePolicy({ ...doc, decisions: [...doc.decisions, ...['cloudflare.worker.deploy', 'autonomy.activate', 'autonomy.run'].map((action) => ({ action, roles: ['approve'] }))] }); };
const next = (name: string): Change => ({ kind: 'worker.deploy', artifact: buildArtifact(name) });

test('the policy in force lets nobody approve autonomy or a Cloudflare change, even on a mock', async (t) => {
  const w = new World();
  for (const action of ['autonomy.activate', 'autonomy.run', 'cloudflare.worker.deploy', 'cloudflare.worker.rollback', 'cloudflare.resume']) assert.equal(w.engine.mayDecide('human:approver-1', action), false, action);
  const platform = new MockPlatform(w.clock);
  await assert.rejects(operations(w, platform).submit(next('v1')));
  const h = new AutonomyHarness({ root: folder(t), policy: loadPolicy(), rehearsal: false });
  const digest = h.engine.register(taskClass());
  await h.evidence(digest);
  assert.notEqual(code(h.activate(h.activation(digest))), 'OK');
  assert.deepEqual([platform.applied, h.store.current(h.operation(digest).target)], [[], null]);
});

test('one project stop, which an agent may pull, ends approved work in every module, also after a restart', async (t) => {
  const dir = folder(t), root = join(dir, 'store'), path = join(dir, 'state.sqlite'), clock = new ManualClock(START);
  mkdirSync(root);
  const open = (): Database => openDatabase(path, { clock });
  let db = open();

  // Autonomy: a class is active and has published one version. An operation for the next one is approved and waiting.
  const h = new AutonomyHarness({ root, db, clock, policy: wider() });
  const digest = await h.active();
  const first = h.operation(digest);
  assert.equal((await h.go(first)).state, 'verified');
  const published = h.store.current(first.target);
  assert.ok(published, 'without a stop, a run does change the store');
  h.now.documents = { a: 'red blue green' };
  const op = h.operation(digest);
  assert.equal(op.target, first.target);
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  // A Cloudflare change and a draft for the handoff are approved by the same engine.
  const platform = new MockPlatform(clock);
  const cf = operations(h.world, platform);
  const plan = await cf.submit(next('v1'));
  const handoff = new HandoffWorld(h.world);
  const bundle = await handoff.prepared();
  const approval = handoff.approve(bundle.packet);
  // The connector's reads need their own classifier, so they have an engine of their own.
  const reads = new ConnectorWorld();
  const { connector } = reads.connect();
  const read = async (): Promise<string> => { return code(await connector.invoke('workers.list', { target: 'main' })); };
  assert.equal(await read(), 'OK');

  for (const w of [h.world, reads.security]) { w.clock.advance(1); stop(w); }

  assert.equal((await h.engine.execute(runId)).state, 'refused');
  const asked = reads.mock.sent.length;
  assert.notEqual(await read(), 'OK');
  assert.equal(reads.mock.sent.length, asked);
  assert.notEqual(code(await handoff.publish(bundle, approval)), 'OK');
  const result = await finish(cf.l as Lab, cf.engine, plan.id);
  assert.notEqual(result.state, 'succeeded');
  assert.deepEqual([platform.applied, handoff.drafts.created, h.store.current(op.target)], [[], [], published]);

  // The stop is in the database and not in the process.
  db.close();
  db = open();
  t.after(() => { db.close(); });
  const again = new AutonomyHarness({ root, db, clock, policy: wider() });
  again.operation(digest);
  assert.deepEqual(again.engine.recover(), []);
  assert.notEqual(code(again.engine.enqueue(op, again.approve(op, 'human:approver-2'))), 'OK', 'a new approval does not revive an activation from before the stop');
  assert.equal(again.store.current(op.target), published);
  const restarted = operations(again.world, platform);
  assert.notEqual((await finish(restarted.l as Lab, restarted.engine, plan.id)).state, 'succeeded');
  assert.notEqual(code(await new HandoffWorld(again.world).publish(bundle, approval)), 'OK');
  assert.deepEqual(platform.applied, []);
});

test('withdrawing one approval ends only the work that rests on it', async () => {
  const w = new World({ policy: wider() });
  const platform = new MockPlatform(w.clock);
  const cf = operations(w, platform);
  const first = await cf.submit(next('v1'));
  stop(w, { type: 'decision', id: first.decision.id } as RevocationTarget, 'human:approver-2');
  assert.notEqual((await finish(cf.l as Lab, cf.engine, first.id)).state, 'succeeded');
  assert.deepEqual(platform.applied, []);
  w.clock.advance(1);
  const second = await cf.submit(next('v2'));
  assert.equal((await finish(cf.l as Lab, cf.engine, second.id)).state, 'succeeded');
});
