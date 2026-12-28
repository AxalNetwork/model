import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AxalError, canonicalize, deriveId, digestOf, ManualClock, openDatabase, sha256, toUtc, type Decision } from '#shared';
import { actor, decision, POLICY, PROJECT, receipt, T0, T2 } from '#test-support/records';
import { runPlan } from '../planner/index.ts';
import { approvedPlan, harness, rootTask, SyntheticExecutor } from '../planner/testing.ts';
import { BucketDouble, CheckpointDouble, FenceDouble, QueueDouble } from './doubles.ts';
import * as c from './index.ts';

const SALT = 'synthetic-salt-synthetic-salt-0001';
const DAY = 86_400_000;
const rejects = (code: string) => (e: unknown): boolean => e instanceof AxalError && e.code === code;
const task = (n = 1): string => c.opaqueTaskId(SALT, `task_${String(n).padStart(8, '0')}`);

/** Both sides in one process: authority and evidence in separate databases, and synthetic services. */
function world(options: { enable?: boolean; lockMs?: number; maxAttempts?: number } = {}) {
  const clock = new ManualClock(T0);
  const revoked = new Set<string>();
  const rules: c.Rules = { clock, policyVersion: POLICY, deciders: { mayDecide: (id) => id === 'human:approver-1', isAuthentic: (d) => !revoked.has(d.id) } };
  const db = (): ReturnType<typeof openDatabase> => openDatabase(':memory:', { clock });
  const authorityDb = db(); const evidenceDb = db(); const localDb = db();
  const authority = new c.AuthorityLedger(authorityDb, PROJECT, rules);
  const remote = (): c.RemoteConfig | null => authority.remote();
  const outbox = new c.Outbox(localDb, { clock, project: PROJECT, approvals: authority, remote, ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}) });
  const inbox = new c.Inbox(evidenceDb, { clock, project: PROJECT, approvals: authority });
  const queue = new QueueDouble(clock);
  const objects = new BucketDouble(clock, options.lockMs ?? 0);
  const evidence = new c.EvidenceStore(evidenceDb, objects, { clock, project: PROJECT, remote });
  let n = 0;
  const decide = (subject: { id: string; digest: string }, action: string, over: Partial<Parameters<typeof decision>[0]> = {}): Decision => decision({
    id: `dec_${String(++n).padStart(8, '0')}`, createdAt: toUtc(clock.nowMs()), subject: { rel: 'subject', kind: 'Artifact', id: subject.id, digest: subject.digest }, actions: [action], ...over,
  });
  const config = c.sealMessage('RemoteConfig', { project: PROJECT, id: `art_${'c'.repeat(32)}`, services: ['queue', 'objects'], maxMessagesPerRun: 50, retentionDays: 30 });
  const enable = (): void => authority.enable(config, decide(config, 'coordination.enable'));
  if (options.enable !== false) enable();
  const subject = { id: `art_${'a'.repeat(32)}`, digest: digestOf('plan'), project: PROJECT };
  const approval = decide(subject, 'plan.run');
  authority.recordApproval(approval, subject, 'plan.run');
  const envelope = (revision: number, over: Partial<c.Envelope> = {}) => ({ taskId: task(), revision, state: 'running' as const, approvalDigest: approval.digest, expiresAt: T2, receipt: null, ...over });
  const sealed = (revision: number, over: Partial<c.Envelope> = {}): c.Envelope => c.sealMessage('CoordinationEnvelope', { project: PROJECT, id: c.envelopeId(PROJECT, over.taskId ?? task(), revision), ...envelope(revision, over) });
  const receive = (body: string): c.Received => inbox.receive(body);
  const settle = (rounds = 6): string[] => Array.from({ length: rounds }, () => { const r = queue.deliver(receive); clock.advance(30_000); return r; }).flat();
  const published = (id = 1): c.ArtifactReceipt => c.publishReceipt(receipt({ id: `rcp_${String(id).padStart(8, '0')}` }), task());
  return { clock, revoked, rules, authority, authorityDb, evidenceDb, localDb, outbox, inbox, queue, objects, evidence, decide, config, enable, approval, envelope, sealed, receive, settle, published };
}

test('duplicated and reordered messages end in the right state, applied once', async () => {
  const w = world();
  for (let r = 1; r <= 4; r += 1) w.outbox.enqueue(w.envelope(r));
  w.queue.duplicate = 2;
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 4, stopped: null });
  const codes = w.settle();
  assert.equal(codes.filter((x) => x === 'APPLIED').length, 4);
  assert.ok(codes.includes('OUT_OF_ORDER') && codes.includes('DUPLICATE'));
  assert.equal(w.inbox.head(task())?.revision, 4);
  assert.deepEqual(w.queue.dead, []);
  assert.deepEqual(await c.compare(w), []);
});

test('a duplicate with another digest stops its task and only its task', () => {
  const w = world();
  const send = (e: c.Envelope): string => w.receive(canonicalize(e)).code;
  assert.equal(send(w.sealed(1)), 'APPLIED');
  assert.equal(send(w.sealed(1, { state: 'complete' })), 'DIGEST_CONFLICT');
  assert.equal(send(w.sealed(2)), 'STREAM_STOPPED');
  assert.deepEqual([w.inbox.head(task())?.revision, w.inbox.head(task())?.stopped], [1, 'DIGEST_CONFLICT']);
  assert.equal(send(w.sealed(1, { taskId: task(2) })), 'APPLIED');
});

test('the local side also refuses a second message for one revision, and a gap', () => {
  const w = world();
  assert.equal(w.outbox.enqueue(w.envelope(1)), 'queued');
  assert.equal(w.outbox.enqueue(w.envelope(1)), 'duplicate');
  assert.throws(() => w.outbox.enqueue(w.envelope(1, { state: 'complete' })), rejects('DIGEST_CONFLICT'));
  assert.throws(() => w.outbox.enqueue(w.envelope(3)), rejects('REVISION_GAP'));
  assert.throws(() => w.localDb.run("UPDATE coordination_outbox SET body = '{}'"), /never changes/);
});

test('a message is stored with its change or not at all', () => {
  const w = world();
  assert.throws(() => w.localDb.transaction(() => { w.outbox.enqueue(w.envelope(1)); throw new Error('the change failed'); }), /the change failed/);
  assert.deepEqual(w.outbox.events(), []);
});

test('stale authority is refused on both sides', async () => {
  const cases: [string, (w: ReturnType<typeof world>) => void, string][] = [
    ['revoked approval', (w) => w.authority.revoke(w.approval.digest), 'STALE_AUTHORITY'],
    ['revoked decision', (w) => { w.revoked.add(w.approval.id); }, 'STALE_AUTHORITY'],
    ['expired', (w) => w.clock.advance(8 * DAY), 'EXPIRED'],
  ];
  for (const [name, spoil, code] of cases) {
    const w = world();
    w.outbox.enqueue(w.envelope(1));
    await w.outbox.dispatch(w.queue);
    spoil(w);
    assert.equal(w.receive(w.queue.messages[0]?.body ?? '').code, code, name);
    assert.equal(w.inbox.head(task())?.stopped, code, name);
  }
  const w = world();
  w.outbox.enqueue(w.envelope(1));
  w.outbox.enqueue(w.envelope(2));
  w.authority.revoke(w.approval.digest);
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 0, stopped: null });
  assert.deepEqual(w.outbox.events().map((e) => [e.state, e.lastCode]), [['blocked', 'STALE_AUTHORITY'], ['pending', null]]);
  const unknown = w.sealed(1, { approvalDigest: digestOf('nobody approved this'), taskId: task(3) });
  assert.equal(w.receive(canonicalize(unknown)).code, 'STALE_AUTHORITY');
  assert.throws(() => w.sealed(1, { approvalDigest: null }), rejects('SCHEMA_INVALID'));
});

test('an authority that cannot answer delays a message and approves nothing', async () => {
  const w = world();
  const broken = { isCurrent: (): boolean => { throw new Error('down'); } };
  const inbox = new c.Inbox(w.evidenceDb, { clock: w.clock, project: PROJECT, approvals: broken });
  assert.deepEqual(inbox.receive(canonicalize(w.sealed(1))), { action: 'retry', code: 'UNAVAILABLE' });
  assert.equal(inbox.head(task()), null);
});

test('junk is recorded and touches no stream', () => {
  const w = world();
  const good = w.sealed(1);
  const foreign = c.sealMessage('CoordinationEnvelope', { ...stripped(good), project: 'other-project' });
  const wrongId = c.sealMessage('CoordinationEnvelope', { ...stripped(good), id: `art_${'0'.repeat(32)}` });
  const bodies = ['not json', '{}', canonicalize({ ...good, revision: 2 }), canonicalize({ ...good, prompt: 'text' }), canonicalize(foreign), canonicalize(wrongId)];
  assert.deepEqual(bodies.map((b) => w.receive(b).code), ['INVALID_JSON', 'SCHEMA_INVALID', 'DIGEST_MISMATCH', 'SCHEMA_INVALID', 'PROJECT_MISMATCH', 'ID_MISMATCH']);
  assert.deepEqual(w.inbox.heads(), []);
  assert.equal(w.inbox.refusals().length, 6);
});
const stripped = (e: c.Envelope) => { const { schemaVersion: _v, kind: _k, digest: _d, ...rest } = e; return rest; };

test('an outage loses nothing, waits longer each time, and keeps the order', async () => {
  const w = world({ maxAttempts: 3 });
  w.outbox.enqueue(w.envelope(1));
  w.outbox.enqueue(w.envelope(2));
  w.queue.down = true;
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 0, stopped: 'UNAVAILABLE' });
  w.queue.down = false;
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 0, stopped: null }, 'revision 2 must not overtake revision 1');
  w.clock.advance(1000);
  assert.equal((await w.outbox.dispatch(w.queue)).sent, 2);

  w.outbox.enqueue(w.envelope(3));
  w.queue.down = true;
  for (let i = 0; i < 3; i += 1) { await w.outbox.dispatch(w.queue); w.clock.advance(10_000); }
  assert.deepEqual(w.outbox.events().at(-1)?.state, 'blocked');
});

test('a lost answer sends the message twice, and it is applied once', async () => {
  const w = world();
  w.outbox.enqueue(w.envelope(1));
  w.queue.loseNextAnswer = true;
  await w.outbox.dispatch(w.queue);
  w.clock.advance(1000);
  await w.outbox.dispatch(w.queue);
  assert.equal(w.queue.messages.length, 2);
  assert.deepEqual(w.settle(1).sort(), ['APPLIED', 'DUPLICATE']);
});

/** Runs a synthetic plan to the end and reports it to `w`. */
async function mirrored(w: ReturnType<typeof world>, ttlMs = DAY, name = 'root') {
  const h = harness();
  const plan = approvedPlan(h, rootTask(name));
  await runPlan(h.engine, plan.id, new SyntheticExecutor(h, plan), { ttlMs: 60_000, runId: 'local' });
  const approval = h.engine.records.listByTask('Decision', deriveId('task', 'decisions'))[0] as Decision;
  w.authority.recordApproval(approval, plan, 'plan.run');
  const mirror = (): c.ArtifactReceipt[] => c.mirrorPlan(h.engine, w.outbox, plan.id, { clock: w.clock, salt: SALT, ttlMs, approval });
  return { h, plan, receipts: mirror(), mirror };
}

test('planning completes with every remote service off, and nothing is sent', async () => {
  const w = world({ enable: false });
  const { h, plan, receipts } = await mirrored(w);
  assert.equal(h.engine.planState(plan.id), 'complete');
  assert.ok(w.outbox.events().length > 0);
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 0, stopped: 'REMOTE_DISABLED' });
  await assert.rejects(w.evidence.put(receipts[0] as c.ArtifactReceipt), rejects('REMOTE_DISABLED'));
  assert.deepEqual([w.queue.messages.length, w.objects.objects.size], [0, 0]);
});

test('a mirrored plan matches the planner, repeats safely, and carries no local content', async () => {
  const w = world();
  const { h, plan, receipts, mirror } = await mirrored(w);
  const count = w.outbox.events().length;
  assert.deepEqual(mirror(), receipts, 'the same receipts again, in case the first run ended before it stored them');
  assert.equal(w.outbox.events().length, count);
  for (const r of receipts) await w.evidence.put(r);
  await w.outbox.dispatch(w.queue);
  const wire = [...w.queue.messages.map((m) => m.body), ...[...w.objects.objects.values()].map((o) => Buffer.from(o.bytes).toString('utf8'))].join('\n');
  w.settle();
  for (const s of h.engine.status(plan.id)) assert.equal(w.inbox.head(c.opaqueTaskId(SALT, s.taskId))?.state, s.state, s.key);
  assert.deepEqual(await c.compare(w), []);

  const root = plan.steps.flatMap((s) => [s.task.id, s.assignee, s.task.title, s.task.objective, ...s.task.readPaths, ...s.task.writePaths]);
  for (const local of [...root, plan.id, plan.sourceSha, 'human:approver-1', 'Synthetic']) assert.ok(!wire.includes(local), `sent ${local}`);
});

test('a receipt that a review only cites is not reported as the result of the step', async () => {
  // Several plans, because the two receipts are stored at the same time and sort by a hashed id.
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) {
    const { receipts } = await mirrored(world(), DAY, name);
    assert.deepEqual([...new Set(receipts.map((r) => r.operation))], ['step.run']);
  }
});

test('a message never outlives the approval it reports under', async () => {
  const w = world();
  await mirrored(w, 30 * DAY);
  assert.deepEqual([...new Set(w.outbox.heads().map((e) => e.expiresAt))], [T2]);
});

test('no contract has a field that could hold free text', () => {
  const common = JSON.parse(readFileSync(new URL('../../contracts/v1/common.schema.json', import.meta.url), 'utf8')) as { $defs: Record<string, Schema> };
  type Schema = { type?: string; pattern?: string; enum?: unknown[]; const?: unknown; $ref?: string; properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[]; additionalProperties?: unknown };
  const loose: string[] = [];
  const walk = (s: Schema, path: string): void => {
    if (s.$ref) { const name = s.$ref.split('/').at(-1) as string; walk(common.$defs[name] as Schema, `${path}<${name}>`); return; }
    if (s.enum || 'const' in s) return;
    if (s.type === 'string' && (!s.pattern?.startsWith('^') || !s.pattern.endsWith('$') || /\\s|[ ]/.test(s.pattern))) loose.push(path);
    if (s.type === 'object' && s.additionalProperties !== false) loose.push(path);
    if (!s.type && !s.anyOf) loose.push(path);
    for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, `${path}/${k}`);
    if (s.items) walk(s.items, `${path}[]`);
    s.anyOf?.forEach((v) => walk(v, path));
  };
  for (const kind of Object.keys(c.MESSAGE_FILES) as c.MessageKind[]) walk(c.readMessageSchema(kind) as Schema, kind);
  assert.deepEqual(loose, []);
});

test('one run sends at most what the config allows, and never an expired message', async () => {
  const w = world();
  for (let r = 1; r <= 60; r += 1) w.outbox.enqueue(w.envelope(r));
  assert.equal((await w.outbox.dispatch(w.queue)).sent, 50);
  w.outbox.enqueue(w.envelope(1, { taskId: task(2), expiresAt: toUtc(w.clock.nowMs() + 1000) }));
  w.clock.advance(1000);
  assert.equal((await w.outbox.dispatch(w.queue)).sent, 10);
  assert.deepEqual([w.outbox.events().at(-1)?.state, w.outbox.events().at(-1)?.lastCode], ['blocked', 'EXPIRED']);
});

test('an old message is still recognised after its record was pruned', () => {
  const w = world();
  w.receive(canonicalize(w.sealed(1)));
  w.receive(canonicalize(w.sealed(2)));
  assert.equal(w.inbox.prune(T2), 2);
  assert.equal(w.receive(canonicalize(w.sealed(1, { state: 'complete' }))).code, 'STALE_REVISION');
  assert.deepEqual([w.inbox.head(task())?.revision, w.inbox.head(task())?.stopped], [2, null]);
});

test('the kill switch works between two messages, and an older approval cannot undo it', async () => {
  const w = world();
  for (let r = 1; r <= 3; r += 1) w.outbox.enqueue(w.envelope(r));
  const old = w.decide(w.config, 'coordination.enable');
  const send = w.queue.send.bind(w.queue);
  w.queue.send = async (id, body) => { await send(id, body); w.authority.stop('OPERATOR_STOP'); };
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 1, stopped: 'REMOTE_DISABLED' });
  assert.throws(() => w.authority.enable(w.config, old), rejects('REAUTHORIZATION_REQUIRED'));
  w.clock.advance(1);
  w.queue.send = send;
  w.enable();
  assert.equal((await w.outbox.dispatch(w.queue)).sent, 2);
  assert.equal(w.outbox.withdraw('ROLLBACK'), 0);
});

test('the id of a genuine decision on another one approves nothing', () => {
  const w = world({ enable: false });
  const genuine = new Set([w.approval.digest]);
  const rules: c.Rules = { ...w.rules, deciders: { mayDecide: () => true, isAuthentic: (d) => genuine.has(d.digest) } };
  const authority = new c.AuthorityLedger(openDatabase(':memory:', { clock: w.clock }), PROJECT, rules);
  assert.throws(() => authority.enable(w.config, w.decide(w.config, 'coordination.enable', { id: w.approval.id })), rejects('NOT_AUTHENTIC'));
  const real = w.decide(w.config, 'coordination.enable');
  genuine.add(real.digest);
  authority.enable(w.config, real);
  assert.ok(authority.remote());
  genuine.delete(real.digest);
  assert.equal(authority.remote(), null, 'asked again at every use');
});

test('enabling needs a current human decision about the exact config', () => {
  const w = world({ enable: false });
  const other = c.sealMessage('RemoteConfig', { ...(({ schemaVersion: _v, kind: _k, digest: _d, ...rest }) => rest)(w.config), retentionDays: 365 });
  assert.throws(() => w.authority.enable(other, w.decide(w.config, 'coordination.enable')), rejects('SUBJECT_CHANGED'));
  assert.throws(() => w.authority.enable(w.config, w.decide(w.config, 'plan.run')), rejects('ACTION_NOT_GRANTED'));
  assert.throws(() => w.authority.enable(w.config, w.decide(w.config, 'coordination.enable', { actor: actor('human', 'someone-else') })), rejects('NOT_ALLOWED'));
  assert.equal(w.authority.remote(), null);
  w.enable();
  assert.equal(w.authority.remote()?.digest, w.config.digest);
  w.authorityDb.run("UPDATE coordination_switch SET config = replace(config, '\"retentionDays\":30', '\"retentionDays\":99')");
  assert.equal(w.authority.remote(), null, 'an edited config is off');
  w.enable();
  w.clock.advance(8 * DAY);
  assert.equal(w.authority.remote(), null, 'an expired approval is off');
});

test('rollback withdraws what was not sent and leaves local records alone', async () => {
  const w = world();
  w.outbox.enqueue(w.envelope(1));
  w.outbox.enqueue(w.envelope(2));
  w.authority.stop('ROLLBACK');
  assert.equal(w.outbox.withdraw('ROLLBACK'), 2);
  assert.equal(w.outbox.heads()[0]?.revision, 2);
  w.clock.advance(1);
  w.enable();
  assert.equal((await w.outbox.dispatch(w.queue)).sent, 0);
});

test('a gap goes to the dead letters, and one decision replays exactly those once', async () => {
  const w = world();
  for (let r = 1; r <= 3; r += 1) w.outbox.enqueue(w.envelope(r));
  await w.outbox.dispatch(w.queue);
  const lost = w.queue.messages.shift(); // revision 1 disappears
  w.settle();
  assert.deepEqual(w.queue.dead.map((m) => m.id).sort(), [c.envelopeId(PROJECT, task(), 2), c.envelopeId(PROJECT, task(), 3)].sort());
  assert.deepEqual(await c.compare(w), [{ code: 'REMOTE_BEHIND', subject: task() }]);

  assert.equal(w.receive(lost?.body ?? '').code, 'APPLIED');
  const request = c.sealMessage('ReplayRequest', { project: PROJECT, id: `art_${'d'.repeat(32)}`, messageIds: w.queue.dead.map((m) => m.id), reasonCode: 'GAP_CLOSED', expiresAt: T2 });
  const on = { db: w.localDb, rules: w.rules, dead: w.queue.dead, queue: w.queue, allowed: () => w.authority.remote() !== null };
  await assert.rejects(c.replay(request, w.decide(w.config, 'coordination.replay'), on), rejects('SCOPE_MISMATCH'));
  const approval = w.decide(request, 'coordination.replay');
  await assert.rejects(c.replay(request, approval, { ...on, dead: [] }), rejects('NOT_FOUND'));
  await assert.rejects(c.replay(request, approval, { ...on, allowed: () => false }), rejects('REMOTE_DISABLED'));
  const late = c.sealMessage('ReplayRequest', { project: PROJECT, id: `art_${'b'.repeat(32)}`, messageIds: request.messageIds, reasonCode: 'LATE', expiresAt: T0 });
  await assert.rejects(c.replay(late, w.decide(late, 'coordination.replay'), on), rejects('EXPIRED'));
  assert.equal(await c.replay(request, approval, on), 2);
  assert.equal(await c.replay(request, approval, on), 0);
  w.settle();
  assert.deepEqual(await c.compare(w), []);
  assert.throws(() => c.sealMessage('ReplayRequest', { project: PROJECT, id: `art_${'d'.repeat(32)}`, messageIds: Array.from({ length: 101 }, (_, i) => `art_${String(i).padStart(32, '0')}`), reasonCode: 'TOO_MANY', expiresAt: T2 }), rejects('SCHEMA_INVALID'));
});

test('replay cannot revive authority that ended', async () => {
  const w = world();
  w.outbox.enqueue(w.envelope(1));
  await w.outbox.dispatch(w.queue);
  const dead = w.queue.messages.splice(0);
  w.authority.revoke(w.approval.digest);
  const request = c.sealMessage('ReplayRequest', { project: PROJECT, id: `art_${'e'.repeat(32)}`, messageIds: dead.map((m) => m.id), reasonCode: 'RETRY', expiresAt: T2 });
  await c.replay(request, w.decide(request, 'coordination.replay'), { db: w.localDb, rules: w.rules, dead, queue: w.queue, allowed: () => true });
  assert.deepEqual(w.settle(1), ['STALE_AUTHORITY']);
});

test('messages the queue dropped are found and sent again', async () => {
  const w = world();
  w.outbox.enqueue(w.envelope(1));
  await w.outbox.dispatch(w.queue);
  w.clock.advance(5 * DAY); // past the queue's retention
  assert.deepEqual(w.settle(1), []);
  const findings = await c.compare(w);
  assert.deepEqual(findings, [{ code: 'REMOTE_BEHIND', subject: task() }]);
  assert.deepEqual(await c.repair(findings, w), []);
  await w.outbox.dispatch(w.queue);
  w.settle(1);
  assert.deepEqual(await c.compare(w), []);
});

test('a stopped stream continues only where a decision says', () => {
  const w = world();
  for (let r = 1; r <= 3; r += 1) w.outbox.enqueue(w.envelope(r));
  w.receive(canonicalize(w.sealed(1)));
  w.receive(canonicalize(w.sealed(1, { state: 'complete' })));
  const head = w.outbox.heads()[0] as c.Envelope;
  assert.throws(() => w.inbox.resume(head, w.decide(w.sealed(2), 'coordination.resume'), w.rules), rejects('SCOPE_MISMATCH'));
  w.inbox.resume(head, w.decide(head, 'coordination.resume'), w.rules);
  assert.deepEqual([w.inbox.head(task())?.revision, w.inbox.head(task())?.stopped], [3, null]);
  assert.equal(w.receive(canonicalize(w.sealed(4))).code, 'APPLIED');
  const back = w.sealed(2);
  assert.throws(() => w.inbox.resume(back, w.decide(back, 'coordination.resume'), w.rules), rejects('STALE_REVISION'));
});

test('compare names every kind of difference and changes nothing', async () => {
  const w = world();
  w.outbox.enqueue(w.envelope(1));
  w.receive(canonicalize(w.sealed(1)));
  w.receive(canonicalize(w.sealed(2)));
  w.outbox.enqueue(w.envelope(1, { taskId: task(2) }));
  w.receive(canonicalize(w.sealed(1, { taskId: task(2), state: 'complete' })));
  w.receive(canonicalize(w.sealed(1, { taskId: task(3) })));
  const kept = await w.evidence.put(w.published(1));
  const gone = await w.evidence.put(w.published(2));
  w.objects.objects.delete(gone);
  (w.objects.objects.get(kept) as { bytes: Uint8Array }).bytes = Buffer.from('changed');
  w.objects.objects.set(`${w.evidence.prefix}${'f'.repeat(64)}`, { bytes: Buffer.from('?'), at: 0 });
  const findings = await c.compare(w);
  assert.deepEqual(findings.map((f) => f.code).sort(), ['HEAD_CONFLICT', 'OBJECT_CORRUPT', 'OBJECT_MISSING', 'OBJECT_ORPHAN', 'REMOTE_AHEAD', 'UNKNOWN_TASK']);
  assert.deepEqual(await c.repair(findings, w), findings, 'none of these is repaired without a person');
  assert.deepEqual(await c.compare(w), findings);
});

test('a receipt is created once, survives a lost answer, and never replaces other content', async () => {
  const w = world();
  w.objects.loseNextAnswer = true;
  await assert.rejects(w.evidence.put(w.published()), rejects('ADAPTER_UNAVAILABLE'));
  assert.deepEqual((await c.compare(w)).map((f) => f.code), ['WRITE_UNFINISHED']);
  assert.deepEqual(await c.repair(await c.compare(w), w), []);
  const key = await w.evidence.put(w.published());
  assert.equal(w.objects.objects.size, 1);
  assert.equal((await w.evidence.get(key)).digest, w.published().digest);

  const body = canonicalize(w.published(7));
  const taken = w.evidence.prefix + sha256(body).slice(7);
  w.objects.objects.set(taken, { bytes: Buffer.from('someone else'), at: 0 });
  await assert.rejects(w.evidence.put(w.published(7)), rejects('DIGEST_CONFLICT'));
  assert.equal(Buffer.from(w.objects.objects.get(taken)?.bytes ?? []).toString(), 'someone else');
});

test('a changed object is quarantined at the next read', async () => {
  const w = world();
  const key = await w.evidence.put(w.published());
  (w.objects.objects.get(key) as { bytes: Uint8Array }).bytes = Buffer.from('changed');
  await assert.rejects(w.evidence.get(key), rejects('DIGEST_MISMATCH'));
  await assert.rejects(w.evidence.get(key), rejects('QUARANTINED'));
});

test('expired and revoked receipts are unreadable at once and deleted when the lock ends', async () => {
  const w = world({ lockMs: 10 * DAY });
  const revoked = await w.evidence.put(w.published(1));
  const expiring = await w.evidence.put(w.published(2));
  w.evidence.revoke(revoked);
  await assert.rejects(w.evidence.get(revoked), rejects('REVOKED'));
  assert.deepEqual(await w.evidence.sweep(), { deleted: 0, locked: 1, unavailable: 0 });
  await assert.rejects(w.evidence.put(w.published(1)), rejects('EVIDENCE_WITHDRAWN'));
  w.clock.advance(30 * DAY);
  await assert.rejects(w.evidence.get(expiring), rejects('EXPIRED'));
  w.authority.stop('ROLLBACK');
  w.objects.down = true;
  assert.deepEqual(await w.evidence.sweep(), { deleted: 0, locked: 0, unavailable: 2 });
  w.objects.down = false;
  assert.deepEqual(await w.evidence.sweep(), { deleted: 2, locked: 0, unavailable: 0 });
  assert.equal(w.objects.objects.size, 0);
  assert.deepEqual(w.evidence.metadata().map((m) => m.state), ['deleted', 'deleted'], 'tombstones stay');
});

test('namespaces do not mix', async () => {
  const w = world();
  assert.throws(() => new c.AuthorityLedger(w.evidenceDb, PROJECT, w.rules), rejects('NAMESPACE_DENIED'));
  assert.throws(() => new c.Inbox(w.authorityDb, { clock: w.clock, project: PROJECT, approvals: w.authority }), rejects('NAMESPACE_DENIED'));
  assert.throws(() => new c.Inbox(w.evidenceDb, { clock: w.clock, project: 'other-project', approvals: w.authority }), rejects('NAMESPACE_DENIED'));
  await assert.rejects(w.evidence.get(`other-project/evidence/${'0'.repeat(64)}`), rejects('NAMESPACE_DENIED'));
  assert.throws(() => c.sealMessage('ObjectCreate', { project: PROJECT, objectKey: `${PROJECT}/authority/${'0'.repeat(64)}`, contentDigest: digestOf(1), bytes: 1, ifNoneMatch: '*', retainUntil: T2 }), rejects('SCHEMA_INVALID'));
});

test('intake accepts one fresh, signed body from a known key', () => {
  const w = world();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keys: Record<string, c.IntakeKey> = { 'engineer-1': { project: PROJECT, publicKey, revokedAt: null }, 'engineer-2': { project: 'other-project', publicKey, revokedAt: null }, 'engineer-3': { project: PROJECT, publicKey, revokedAt: T0 } };
  const body = canonicalize(w.sealed(1));
  let nonce = 0;
  const header = (over: Partial<c.SignedIntake> = {}): c.SignedIntake => {
    const h = { schemaVersion: '1.0.0', kind: 'SignedIntake' as const, project: PROJECT, keyId: 'engineer-1', nonce: String(++nonce).padStart(32, '0'), issuedAt: toUtc(w.clock.nowMs()), bodyDigest: sha256(body), ...over };
    const { schemaVersion: _v, kind: _k, ...rest } = h;
    return over.signature === undefined ? c.sealIntake(rest, privateKey) : c.sealMessage('SignedIntake', { ...rest, signature: over.signature });
  };
  const check = (h: c.SignedIntake, text = body): c.SignedIntake => c.verifyIntake(h, text, { db: w.evidenceDb, clock: w.clock, project: PROJECT, key: (id) => keys[id] });
  const good = header();
  assert.equal(check(good).keyId, 'engineer-1');
  assert.throws(() => check(good), rejects('NONCE_REUSED'));
  assert.throws(() => check(header({ keyId: 'engineer-9' })), rejects('KEY_UNKNOWN'));
  assert.throws(() => check(header({ keyId: 'engineer-3' })), rejects('KEY_UNKNOWN'));
  assert.throws(() => check(header({ keyId: 'engineer-2' })), rejects('NAMESPACE_DENIED'));
  assert.throws(() => check(header({ signature: 'A'.repeat(86) })), rejects('SIGNATURE_INVALID'));
  assert.throws(() => check(header(), `${body} `), rejects('DIGEST_MISMATCH'));
  assert.throws(() => check(header({ issuedAt: T2 })), rejects('EXPIRED'));
  w.clock.advance(6 * 60_000);
  assert.throws(() => check(good), rejects('EXPIRED'));
});

test('the alternatives: a fence refuses the old holder, a checkpoint does not repeat a step', async () => {
  const clock = new ManualClock(T0);
  const fence = new FenceDouble(clock);
  const first = fence.grant('worktree:1', 1000);
  assert.throws(() => fence.grant('worktree:1', 1000), rejects('LEASE_HELD'));
  clock.advance(1000);
  assert.equal(fence.refusal('worktree:1', first), 'LEASE_EXPIRED');
  assert.equal(fence.grant('worktree:1', 1000), 2);
  assert.equal(fence.refusal('worktree:1', first), 'STALE_FENCE');

  const flow = new CheckpointDouble(clock, DAY);
  let effects = 0;
  const effect = async (): Promise<number> => ++effects;
  assert.equal(flow.start('run-1'), 'started');
  await assert.rejects(flow.step('run-1', 'publish', 1, async () => { throw new Error('crash'); }), /crash/);
  assert.equal(await flow.step('run-1', 'publish', 1, effect), 1);
  assert.equal(flow.start('run-1'), 'resumed');
  assert.equal(await flow.step('run-1', 'publish', 1, effect), 1);
  await assert.rejects(flow.step('run-1', 'publish', 2, effect), rejects('DIGEST_CONFLICT'));
  clock.advance(DAY);
  assert.throws(() => flow.start('run-1'), rejects('CHECKPOINT_EXPIRED'));
  assert.equal(effects, 1);
});

test('every contract has a published example that validates', () => {
  const root = new URL('../../fixtures/coordination/', import.meta.url);
  const kinds = globSync('*.json', { cwd: root }).map((name) => {
    const value = JSON.parse(readFileSync(new URL(name, root), 'utf8')) as { kind: c.MessageKind };
    c.assertMessage(value.kind, value, PROJECT);
    assert.equal(name, `${c.MESSAGE_FILES[value.kind]}.json`);
    return value.kind;
  });
  assert.deepEqual(kinds.sort(), Object.keys(c.MESSAGE_FILES).sort());
});

test('every service in the decision table has one verdict, evidence and an owner', () => {
  const text = readFileSync(new URL('../../docs/cloudflare/decisions.md', import.meta.url), 'utf8');
  const rows = text.split('\n').filter((l) => /^\| \*\*/.test(l)).map((l) => l.split('|').slice(1, -1).map((x) => x.trim()));
  assert.ok(rows.length >= 15);
  for (const [service, verdict, reason, evidence, owner] of rows) {
    assert.match(verdict ?? '', /^(Adopt|Defer|Reject)$/, service);
    for (const cell of [reason, evidence, owner]) assert.ok(cell, service);
  }
});

test('a withdrawal during a dispatch stops the rest, and a message already on its way is recorded as sent', async () => {
  const w = world();
  for (let r = 1; r <= 3; r += 1) w.outbox.enqueue(w.envelope(r));
  const send = w.queue.send.bind(w.queue);
  w.queue.send = async (id, body) => { w.outbox.withdraw('ROLLBACK'); await send(id, body); };
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 1, stopped: null });
  assert.equal(w.queue.messages.length, 1);
  assert.deepEqual(w.outbox.events().map((e) => [e.state, e.lastCode]), [['sent', 'ROLLBACK'], ['withdrawn', 'ROLLBACK'], ['withdrawn', 'ROLLBACK']]);
  assert.equal(w.outbox.resend(task(), 0), 0, 'a resend does not undo the withdrawal');
});

test('a withdrawal stays when the message on its way fails', async () => {
  const w = world({ maxAttempts: 1 });
  w.outbox.enqueue(w.envelope(1));
  w.queue.send = async () => { w.outbox.withdraw('ROLLBACK'); throw new Error('synthetic'); };
  assert.deepEqual(await w.outbox.dispatch(w.queue), { sent: 0, stopped: 'UNAVAILABLE' });
  assert.deepEqual(w.outbox.events().map((e) => [e.state, e.lastCode]), [['withdrawn', 'ROLLBACK']]);
});

test('a revocation that arrives before its approval still counts', () => {
  const w = world();
  const subject = { id: `art_${'b'.repeat(32)}`, digest: digestOf('another plan'), project: PROJECT };
  const late = w.decide(subject, 'plan.run');
  w.authority.revoke(late.digest);
  assert.equal(w.authority.isCurrent(late.digest), false);
  w.authority.recordApproval(late, subject, 'plan.run');
  assert.equal(w.authority.isCurrent(late.digest), false);
  assert.equal(w.authority.isCurrent(w.approval.digest), true);
});

test('an older decision cannot bring back an earlier config', () => {
  const w = world({ enable: false });
  const { schemaVersion: _v, kind: _k, digest: _d, ...body } = w.config;
  const strict = c.sealMessage('RemoteConfig', { ...body, maxMessagesPerRun: 1 });
  const first = w.decide(w.config, 'coordination.enable');
  const sameMoment = w.decide(strict, 'coordination.enable');
  w.authority.enable(w.config, first);
  assert.throws(() => w.authority.enable(strict, sameMoment), rejects('REAUTHORIZATION_REQUIRED'), 'nobody can say which came first');
  w.clock.advance(1);
  w.authority.enable(strict, w.decide(strict, 'coordination.enable'));
  assert.throws(() => w.authority.enable(w.config, first), rejects('REAUTHORIZATION_REQUIRED'));
  assert.equal(w.authority.remote()?.maxMessagesPerRun, 1);
  w.clock.advance(1);
  w.enable();
  assert.equal(w.authority.remote()?.maxMessagesPerRun, 50, 'a newer decision may');
});
