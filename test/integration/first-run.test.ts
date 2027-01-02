import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AxalError, digestOf, openDatabase, type Decision } from '#shared';
import { HOUR } from '../../security/testing.ts';
import { readTree } from '../../eval/spec/calibration/cases.ts';
import { profileDigest } from '../../eval/spec/index.ts';
import { RIGHT } from '../../eval/specialty/test/candidate.support.ts';
import { HostMemory, SyntheticModel, type SyntheticReply } from '../../src/inference/index.ts';
import { FirstRunGrader, FirstRunHost, type RunReceipt, type SignedReceipt } from '../../src/operations/first-run/index.ts';
import { hostEngine } from '../../src/operations/first-run/config.ts';
import { PrivateFolder } from '../../src/operations/first-run/folder.ts';
import { sealReceipt } from '../../src/operations/first-run/receipt.ts';
import { copy, FirstRunWorld, killedRun, LOAD, ROOT, TIER } from './first-run-world.ts';

const code = (c: string) => (e: unknown): boolean => { assert.equal((e as { code?: string }).code, c, String((e as Error).message)); return true; };
const world = (t: TestContext, replies?: readonly SyntheticReply[]): FirstRunWorld => { const f = new FirstRunWorld(replies); t.after(() => { f.end(); }); return f; };
const run = async (f: FirstRunWorld, signal?: AbortSignal): Promise<RunReceipt> => (await f.with((h) => h.run('candidate', signal))).receipt;
/** The run is refused, and the model was never asked. */
const refused = async (f: FirstRunWorld, c: string): Promise<void> => { await assert.rejects(f.with((h) => h.run('candidate')), code(c)); assert.equal(f.state.started, 0, `${c}: no question reached the model`); assert.deepEqual(await f.with((h) => h.runs), []); };
const HANG: SyntheticReply = { hang: true };

test('from the questions to the four files for a reviewer, and nothing on the way qualifies the model', async (t) => {
  const f = world(t);
  await f.ready('benchmark'); const bench = (await f.with((h) => h.run('benchmark'))).receipt, a = await f.sign('candidate'), before = f.seen.length, r = await run(f);
  assert.deepEqual([r.state, r.origin, r.grants, r.code, r.filesAfter], ['finished', 'synthetic', 'nothing', null, 'same']);
  assert.deepEqual(r.counts, { planned: 3, completed: 2, refused: 0, failed: 1, timedOut: 0, stopped: 0, notRun: 0, lost: 0 });
  assert.deepEqual([r.cost.unknown, r.verification.taskId, f.seen.length - before], [1, a.task.id, 3], 'the cost of a crash is unknown, and it says so');
  assert.ok(r.open.includes('INDEPENDENT_REVIEW_MISSING') && r.open.includes('GATES_NOT_APPROVED'));
  await f.handOver(bench.verification.taskId, 'benchmark'); await f.handOver(a.task.id, 'candidate');
  const g = f.grader(), { grade } = g.grade(f.pack, readTree);
  assert.deepEqual([grade.unconfirmed, grade.planned, grade.report.metrics['passRate']!.numerator], [[], 3, 1]);
  const b = g.bundle(f.pack, readTree, LOAD); g.save(b);
  assert.deepEqual([b.result.origin, b.result.gatesPassed, b.meta.producedBy, b.meta.controller], ['synthetic', false, 'agent:writer-1', 'org:engineering']);
  assert.throws(() => { g.save(b); }, code('FILE_EXISTS'));
  assert.equal(f.state.started, f.seen.length, 'grading asked no model');
  assert.ok(!existsSync(join(f.graderHome, 'checking.db')), 'the copy of the state is gone');
});

test('a benchmark in which no question got an answer did not complete anything', async (t) => {
  const f = world(t); await f.ready('benchmark'); f.state.onChat = () => { throw new AxalError('CONTEXT_EXCEEDED', 'too long'); };
  const { receipt } = await f.with((h) => h.run('benchmark')), c = receipt.counts;
  assert.ok(c.planned > 0); assert.deepEqual([c.completed, c.failed], [0, c.planned]);
});

test('prepare names what is missing, starts nothing and permits nothing', async (t) => {
  const f = world(t), missing = async (): Promise<string[]> => (await f.with((h) => h.prepare())).findings.filter((x) => !x.ready).map((x) => `${x.step}:${x.code}`);
  assert.ok((await missing()).includes('model:FILE_MISSING')); assert.deepEqual((await f.with((h) => h.prepare())).runnable, []);
  f.giveQuestions(); await f.signRights();
  assert.ok((await missing()).includes('candidate_approval:FILE_MISSING'));
  await f.sign('candidate'); const p = await f.with((h) => h.prepare());
  assert.deepEqual([p.runnable, p.grants, f.state.started], [['candidate'], 'nothing', 0]);
  assert.ok(!JSON.stringify(p).includes(f.top), 'no path is repeated');
  f.state.clean = false; assert.ok((await missing()).includes('source:SOURCE_DIRTY')); assert.deepEqual((await f.with((h) => h.prepare())).runnable, []);
});

test('a bad, borrowed or altered signature starts nothing', async (t) => {
  const f = world(t), a = await f.ready(), put = (x: object): void => { f.put('host', 'approvals/candidate.json', x); };
  put({ ...a, attestation: { ...a.attestation, signature: `${a.attestation.signature.startsWith('A') ? 'B' : 'A'}${a.attestation.signature.slice(1)}` } }); await refused(f, 'AUTHORIZATION_NOT_VERIFIED');
  put({ ...a, scope: { ...a.scope, maxCostMicros: a.scope.maxCostMicros * 2 } }); await refused(f, 'SCOPE_CHANGED');
  put({ ...a, scope: { ...a.scope, purpose: 'hardware_benchmark' } }); await refused(f, 'PURPOSE_MISMATCH');
  put({ scope: a.scope, task: a.task, decision: a.decision }); await refused(f, 'APPROVAL_INVALID');
  await f.sign('candidate', {}, 'human:observer-1').catch(() => undefined); put({ ...a, ...f.w.decide({ kind: 'Task', id: a.task.id, digest: a.task.digest }, { decisionType: 'budget', taskId: a.task.id, sourceSha: a.scope.sourceSha, actions: ['budget.reserve'], requestedBy: 'agent:benchmark', expiresAt: a.scope.expiresAt }, 'human:observer-1') });
  await refused(f, 'DECIDER_NOT_ALLOWED');
  put({ ...a, ...f.w.decide({ kind: 'Task', id: a.task.id, digest: a.task.digest }, { decisionType: 'budget', taskId: a.task.id, sourceSha: a.scope.sourceSha, actions: ['plan.run'], requestedBy: 'agent:benchmark', expiresAt: a.scope.expiresAt }) });
  await refused(f, 'ACTION_NOT_GRANTED');
  put(a); assert.equal((await run(f)).state, 'finished', 'the good one still works');
});

test('another commit, a changed checkout, question, setting or computer needs a new approval', async (t) => {
  const f = world(t); await f.ready();
  f.state.sha = 'b2'.repeat(20); await refused(f, 'SOURCE_MISMATCH'); f.state.sha = 'a1'.repeat(20);
  f.state.clean = false; await refused(f, 'SOURCE_DIRTY'); f.state.clean = true;
  const q = JSON.parse(readFileSync(join(f.home, 'questions.json'), 'utf8')) as { questions: unknown[] };
  f.put('host', 'questions.json', { ...q, questions: q.questions.slice(1) }); await refused(f, 'PLAN_CHANGED'); f.put('host', 'questions.json', q);
  const plan = f.settings['plan'] as { limits: object };
  f.put('host', 'host.json', { ...f.settings, plan: { ...plan, limits: { ...plan.limits, seed: 2 } } }); await refused(f, 'PLAN_CHANGED');
  // The rights cover one version of the runtime as well.
  f.put('host', 'host.json', { ...f.settings, runtimeVersion: '2' }); await refused(f, 'RIGHTS_SUBJECT_CHANGED'.replace('SUBJECT_CHANGED', 'SCOPE_MISMATCH')); f.put('host', 'host.json', f.settings);
  f.state.totalBytes = 32 * 1024 ** 3; await refused(f, 'HARDWARE_MISMATCH');
  f.state.totalBytes = null; await refused(f, 'HARDWARE_UNKNOWN');
});

test('the rights decision has to be signed, for these files, and valid now', async (t) => {
  const f = world(t); await f.ready();
  const good = JSON.parse(readFileSync(join(f.home, 'rights.json'), 'utf8')) as { decision: Decision; attestation: { signature: string } }, { subject } = good.decision;
  const decide = (over: object, by?: string): void => { f.put('host', 'rights.json', f.w.decide({ kind: 'Artifact', id: subject.id, digest: subject.digest }, { id: good.decision.id, decisionType: 'rights', actions: ['rights.store'], requestedBy: 'agent:benchmark', expiresAt: good.decision.expiresAt, ...over } as never, by)); };
  f.put('host', 'rights.json', { ...good, attestation: { ...good.attestation, signature: 'A'.repeat(86) } }); await refused(f, 'RIGHTS_NOT_VERIFIED');
  decide({ outcome: 'denied', actions: [] }); await refused(f, 'RIGHTS_NOT_APPROVED');
  decide({ actions: ['rights.retrieve'] }); await refused(f, 'RIGHTS_ACTION_NOT_GRANTED');
  decide({ decisionType: 'budget' }); await refused(f, 'RIGHTS_INVALID');
  decide({}, 'human:observer-1'); await refused(f, 'RIGHTS_DECIDER_NOT_ALLOWED');
  decide({ subject: { rel: 'subject', kind: 'Artifact', id: subject.id, digest: digestOf('other files') } }); await refused(f, 'RIGHTS_SUBJECT_CHANGED');
  f.put('host', 'rights.json', good); f.w.clock.advance(47 * HOUR); await refused(f, 'RIGHTS_EXPIRED');
});

test('changed model files are refused before the run and break the receipt after it', async (t) => {
  const f = world(t); await f.ready(); f.state.files = 'changed'; await refused(f, 'FILES_DIFFER');
  f.state.files = 'same'; f.state.onChat = () => { f.state.files = 'changed'; };
  const r = await run(f); assert.deepEqual([r.state, r.code, r.filesAfter], ['broken', 'FILES_CHANGED', 'changed']);
  assert.equal(r.resultDigest, null);
  assert.equal(existsSync(join(f.home, 'runs', r.verification.taskId, 'result.json')), false);
  await assert.rejects(f.with((h) => h.handover(r.verification.taskId)), code('RUN_UNFINISHED'));
});

test('the signature covers the tokenizer and every other file next to the weights', async (t) => {
  const f = world(t); await f.ready(); f.state.config = digestOf('another tokenizer'); await refused(f, 'RIGHTS_SCOPE_MISMATCH');
  await f.signRights(); await refused(f, 'MODEL_MISMATCH');
  // The right ones at the start, and others at the end.
  const g = world(t); await g.ready(); g.state.onChat = () => { g.state.config = digestOf('another tokenizer'); };
  const r = await run(g); assert.deepEqual([r.state, r.code, r.filesAfter], ['broken', 'FILES_CHANGED', 'changed']);
});

test('a run whose files could not be looked at again is not finished', async (t) => {
  const f = world(t); await f.ready(); let looks = 0; const check = f.runtime.check;
  const r = (await f.with((h) => h.run('candidate'), { runtime: { ...f.runtime, check: (...a) => (looks++ ? Promise.reject(new Error('the disk is gone')) : check(...a)) } })).receipt;
  assert.deepEqual([r.state, r.code, r.filesAfter], ['broken', 'FILES_NOT_CHECKED', 'not_checked']);
});

test('authority that expires during the final file check cannot release candidate output', async (t) => {
  const f = world(t), approval = await f.ready(), check = f.runtime.check;
  let looks = 0;
  const { receipt } = await f.with((h) => h.run('candidate'), { runtime: { ...f.runtime, check: async (...args) => {
    const result = await check(...args);
    if (++looks === 2) f.w.clock.advance(49 * HOUR);
    return result;
  } } });
  assert.deepEqual([receipt.state, receipt.filesAfter, receipt.resultDigest], ['stopped', 'same', null]);
  assert.equal(existsSync(join(f.home, 'runs', approval.task.id, 'result.json')), false);
  await assert.rejects(f.with((h) => h.handover(approval.task.id)), code('RUN_UNFINISHED'));
});

test('different run homes use the same host ledger and cannot start under its whole-host reservation', async (t) => {
  const first = world(t), second = world(t), memoryHome = join(first.top, 'shared');
  mkdirSync(memoryHome, { mode: 0o700 });
  for (const f of [first, second]) await f.ready();
  await first.with((h) => h.loaded(), { testMemoryHome: memoryHome });
  const clock = first.w.clock, db = openDatabase(join(memoryHome, 'memory.db'), { clock });
  t.after(() => db.close());
  const memory = new HostMemory(db, { hostId: 'synthetic-computer', capacityBytes: 30 * 1024 ** 3, clock });
  const ticket = memory.whole('other-run');
  assert.notEqual(ticket, 'INSUFFICIENT_MEMORY');
  await assert.rejects(second.with((h) => h.run('candidate'), { testMemoryHome: memoryHome }), code('MODEL_BUSY'));
  assert.equal(second.state.started, 0);
  if (typeof ticket === 'string') assert.fail(ticket);
  ticket.release();
  const { receipt } = await second.with((h) => h.run('candidate'), { testMemoryHome: memoryHome });
  assert.equal(receipt.state, 'finished');
});

test('too little, unknown or occupied memory starts nothing', async (t) => {
  const f = world(t); await f.ready();
  f.state.availableBytes = 10; await refused(f, 'INSUFFICIENT_MEMORY'); f.state.availableBytes = null; await refused(f, 'MEMORY_UNKNOWN'); f.state.availableBytes = 40 * 1024 ** 3;
  // A gateway in another program has a model loaded.
  await f.with((h) => h.loaded()); const db = openDatabase(join(f.home, 'memory.db'), { clock: f.w.clock }), other = new SyntheticModel(f.entry!, () => ''), ticket = new HostMemory(db, { hostId: 'synthetic-computer', capacityBytes: 30 * 1024 ** 3, clock: f.w.clock }).claim(f.entry!, other);
  await refused(f, 'MODEL_BUSY'); assert.ok((await f.with((h) => h.prepare())).findings.some((x) => x.code === 'MODEL_BUSY'));
  assert.ok(ticket !== 'INSUFFICIENT_MEMORY'); ticket.release(); db.close(); assert.equal((await run(f)).state, 'finished');
});

test('an approval that ends while the model works ends the run, and every planned question keeps its place', async (t) => {
  const f = world(t, [RIGHT]); await f.ready(); f.state.onChat = (n) => { if (n === 2) f.w.clock.advance(48 * HOUR); };
  const r = await run(f);
  assert.deepEqual([r.state, r.counts], ['stopped', { planned: 3, completed: 1, refused: 0, failed: 0, timedOut: 0, stopped: 1, notRun: 1, lost: 0 }]);
  assert.match(r.code!, /EXPIRED/); assert.equal(r.filesAfter, 'not_checked', 'without rights nobody opens the files again, and the receipt does not call them changed'); assert.equal(f.seen.length, 2, 'the third question was never asked');
});

test('a withdrawal from another program stops a model in the middle of an answer', { timeout: 30_000 }, async (t) => {
  for (const target of ['decision', 'rights', 'principal', 'project'] as const) {
    // The call itself may take ten minutes, so only the withdrawal can end it.
    const f = world(t, [HANG]), plan = f.settings['plan'] as { limits: object }; f.put('host', 'host.json', { ...f.settings, plan: { ...plan, limits: { ...plan.limits, callTimeoutMs: 600_000 } } });
    const a = await f.ready(), rights = JSON.parse(readFileSync(join(f.home, 'rights.json'), 'utf8')) as { decision: Decision };
    f.state.onChat = () => { setImmediate(() => {
      f.put('host', 'revocations/now.json', f.w.revocation(target === 'project' ? { type: 'project', id: 'studioos-engineering' } : target === 'principal' ? { type: 'principal', id: a.decision.actor.id } : { type: 'decision', id: target === 'rights' ? rights.decision.id : a.decision.id }));
      const h = f.host(); h.revoke('now'); h.close(); for (const work of f.state.tick) work();
    }); };
    const r = await run(f);
    assert.deepEqual([r.state, r.counts.completed, r.counts.stopped, r.counts.notRun], ['stopped', 0, 1, 2], target); assert.notEqual(r.code, 'CANCELLED', 'the receipt names the reason');
    assert.equal(f.seen.length, 1); await assert.rejects(f.with((h) => h.run('candidate')));
  }
});

test('a person can stop a run, and the approval is used', async (t) => {
  const f = world(t, [RIGHT, HANG]), stop = new AbortController(); await f.ready(); f.state.onChat = (n) => { if (n === 2) setImmediate(() => { stop.abort(); }); };
  const r = await run(f, stop.signal);
  assert.deepEqual([r.state, r.code, r.counts], ['stopped', 'CANCELLED', { planned: 3, completed: 1, refused: 0, failed: 0, timedOut: 0, stopped: 1, notRun: 1, lost: 0 }]);
  await assert.rejects(f.with((h) => h.run('candidate')), code('APPROVAL_SPENT')); assert.equal(f.seen.length, 2);
  assert.ok((await f.with((h) => h.prepare())).findings.some((x) => x.step === 'candidate_approval' && x.code === 'APPROVAL_SPENT'));
  const again = await f.sign('candidate'); assert.equal(again.task.id, r.verification.taskId, 'the same request is the same approval');
  await assert.rejects(f.with((h) => h.run('candidate')), code('APPROVAL_SPENT'));
});

test('a run is handed over with the signed files it began with, also after later ones took their place', async (t) => {
  const f = world(t); f.seal(); const a = await f.ready(); await run(f);
  f.w.clock.advance(1000); const file = (n: string): string => readFileSync(join(f.home, n), 'utf8'), old = ['rights.json', 'gates.json', 'approvals/candidate.json'].map(file), { subject } = (JSON.parse(old[0]!) as { decision: Decision }).decision;
  f.put('host', 'rights.json', f.w.decide({ kind: 'Artifact', id: subject.id, digest: subject.digest }, { id: 'dec_laterrights', decisionType: 'rights', actions: ['rights.store'], requestedBy: 'agent:benchmark', expiresAt: f.w.now(47 * HOUR) } as never));
  f.signGates({ approvalId: 'dec_gates0002' }); f.put('host', 'approvals/candidate.json', { later: true });
  assert.ok(['rights.json', 'gates.json', 'approvals/candidate.json'].every((n, i) => file(n) !== old[i]), 'all three were replaced');
  await f.handOver(a.task.id, 'candidate');
  assert.deepEqual(['rights', 'gates', 'approval'].map((n) => JSON.parse(file(`handover/${a.task.id}/${n}.json`)) as unknown), old.map((x) => JSON.parse(x) as unknown));
  assert.deepEqual(f.grader().grade(f.pack, f.read, f.by).grade.unconfirmed, []);
});

test('files that were exchanged in the folder of a run are not handed over', async (t) => {
  const f = world(t), a = await f.ready(); await run(f); const at = `runs/${a.task.id}`, was = readFileSync(join(f.home, at, 'rights.json')), rights = JSON.parse(was.toString('utf8')) as { decision: object };
  f.put('host', `${at}/rights.json`, { ...rights, decision: { ...rights.decision, id: 'dec_another00' } }); await assert.rejects(f.with((h) => h.handover(a.task.id)), code('RIGHTS_CHANGED')); writeFileSync(join(f.home, at, 'rights.json'), was);
  assert.ok(!existsSync(join(f.home, 'handover')), 'nothing was begun'); await f.with((h) => h.handover(a.task.id));
});

test('rights that are exchanged while the run begins stop it before the first question', async (t) => {
  const f = world(t); await f.ready(); const { subject } = (JSON.parse(readFileSync(join(f.home, 'rights.json'), 'utf8')) as { decision: Decision }).decision;
  const adapter: typeof f.runtime.adapter = (...x) => { f.put('host', 'rights.json', f.w.decide({ kind: 'Artifact', id: subject.id, digest: subject.digest }, { id: 'dec_laterrights', decisionType: 'rights', actions: ['rights.store'], requestedBy: 'agent:benchmark', expiresAt: f.w.now(47 * HOUR) } as never)); return f.runtime.adapter(...x); };
  const { receipt } = await f.with((h) => h.run('candidate'), { runtime: { ...f.runtime, adapter } });
  assert.deepEqual([receipt.state, receipt.code, receipt.counts.notRun, f.seen.length], ['broken', 'RIGHTS_CHANGED', 3, 0]);
});

test('an interrupted hand-over can be repeated, and a folder with the name of a run is always whole', async (t) => {
  const f = world(t), a = await f.ready(); await run(f); const partial = join(f.home, 'handover', `partial-${a.task.id}`), whole = join(f.home, 'handover', a.task.id);
  const result = join(f.home, 'runs', a.task.id, 'result.json'), text = readFileSync(result); chmodSync(result, 0o644);
  await assert.rejects(f.with((h) => h.handover(a.task.id)), code('PLACE_REFUSED')); assert.deepEqual([existsSync(partial), existsSync(whole)], [true, false]);
  chmodSync(result, 0o600); f.put('host', `handover/partial-${a.task.id}/result.json`, { half: true });
  await f.with((h) => h.handover(a.task.id)); assert.deepEqual([existsSync(partial), existsSync(join(whole, 'receipt.json'))], [false, true]); assert.deepEqual(JSON.parse(readFileSync(join(whole, 'result.json'), 'utf8')), JSON.parse(text.toString('utf8')));
  // A link in its place is refused, and what it leads to stays.
  rmSync(whole, { recursive: true }); symlinkSync(join(f.home, 'runs'), partial); await assert.rejects(f.with((h) => h.handover(a.task.id)), code('PLACE_REFUSED')); assert.ok(existsSync(result));
});

test('a withdrawal in the state of the host that cannot be checked stops the grader', async (t) => {
  const f = world(t), a = await f.ready(); await run(f); f.put('host', 'revocations/other.json', f.w.revocation({ type: 'decision', id: 'dec_unrelated0' })); await f.with((h) => { h.revoke('other'); });
  await f.handOver(a.task.id, 'candidate'); f.grader().grade(f.pack, readTree);
  const db = new DatabaseSync(join(f.graderHome, 'in/candidate/state.db')); for (const x of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'security_revocations'").all()) db.exec(`DROP TRIGGER ${String(x['name'])}`);
  const row = JSON.parse(String(db.prepare('SELECT body FROM security_revocations').get()!['body'])) as { attestation: object }; db.prepare('UPDATE security_revocations SET body = ?').run(JSON.stringify({ ...row, attestation: { ...row.attestation, signature: 'A'.repeat(86) } })); db.close();
  assert.throws(() => f.grader().grade(f.pack, readTree), code('REVOCATION_FORGED'));
});

test('answers that are no answer count as failures and not as gaps', async (t) => {
  const f = world(t, ['not JSON', { text: RIGHT.slice(0, 40), finishReason: 'length' }, JSON.stringify({ abstained: false, reason: null, facts: [], extra: 'x'.repeat(200_000) })]); await f.ready();
  const r = await run(f); assert.deepEqual([r.state, r.counts.failed, r.counts.completed], ['finished', 3, 0]);
  assert.deepEqual(r.codes, { OUTPUT_INVALID: 2, OUTPUT_TRUNCATED: 1 }, 'the receipt says why');
  await f.handOver(r.verification.taskId, 'candidate'); assert.equal(f.grader().grade(f.pack, readTree).grade.report.metrics['passRate']!.numerator, 0);
});

test('when the ledger cannot write, the run is broken and what happened stays unknown', async (t) => {
  const f = world(t, [RIGHT]), a = await f.ready();
  f.state.onChat = (n) => { if (n === 2) { const db = openDatabase(join(f.home, 'state.db'), { clock: f.w.clock }); db.run("CREATE TRIGGER no_space BEFORE INSERT ON ledger_events WHEN NEW.type = 'settled' BEGIN SELECT RAISE(ABORT, 'no space'); END"); db.close(); } };
  const r = await run(f);
  assert.deepEqual([r.state, r.resultDigest, r.counts], ['broken', null, { planned: 3, completed: 1, refused: 0, failed: 0, timedOut: 0, stopped: 0, notRun: 1, lost: 1 }]);
  assert.equal(r.cost.unknown, 1); assert.deepEqual((await f.with((h) => h.runs)).map((x) => [x.taskId, x.state]), [[a.task.id, 'ended']]);
});

test('after kill -9 the run gets its receipt, the approval stays used, and a person confirms that the model ended', { timeout: 60_000 }, async (t) => {
  const own = world(t), { f, at } = await killedRun(async (x) => { await assert.rejects(own.with((h) => h.recover(), { home: x.home }), code('RUN_ACTIVE')); });
  t.after(() => { f.end(); rmSync(at.top, { recursive: true, force: true }); });
  const open = <T>(use: (h: FirstRunHost) => T | Promise<T>): Promise<T> => f.with(use, { home: at.home });
  assert.ok((await open((h) => h.prepare())).findings.some((x) => x.code === 'RUN_INTERRUPTED'));
  await assert.rejects(open((h) => h.run('candidate')), (e) => ['MODEL_BUSY', 'RUN_INTERRUPTED'].includes((e as { code: string }).code));
  const { receipt } = (await open((h) => h.recover()))!;
  assert.deepEqual([receipt.state, receipt.code, receipt.verification.taskId, receipt.counts], ['broken', 'RUN_INTERRUPTED', at.taskId, { planned: 3, completed: 0, refused: 0, failed: 0, timedOut: 0, stopped: 0, notRun: 2, lost: 1 }]);
  assert.equal(await open((h) => h.recover()), null);
  const [left] = await open((h) => h.loaded()); assert.equal(left!.owner, 'gone', 'the runtime may still be there, so the memory stays taken');
  await assert.rejects(open((h) => h.runtimeEnded(left!.id, 'human:nobody')), code('PRINCIPAL_UNKNOWN'));
  await open((h) => h.runtimeEnded(left!.id, 'human:observer-1')); assert.deepEqual(await open((h) => h.loaded()), []);
  await assert.rejects(open((h) => h.run('candidate')), code('APPROVAL_SPENT'));
});

test('a crash between the receipt and the journal keeps the receipt', async (t) => {
  const f = world(t), a = await f.ready(), { receipt } = await f.with((h) => h.run('candidate'));
  const db = openDatabase(join(f.home, 'state.db'), { clock: f.w.clock }); db.run("UPDATE first_runs SET state = 'running', receipt = NULL, boot = 'an earlier start'"); db.close();
  assert.equal((await f.with((h) => h.recover()))!.receipt.digest, receipt.digest); assert.equal((await f.with((h) => h.runs))[0]!.taskId, a.task.id);
});

test('open, linked, foreign and misplaced files are refused, and no message names a path', async (t) => {
  const f = world(t); await f.ready(); const at = (n: string): string => join(f.home, n);
  const no = (c: string, home = f.home): void => { assert.throws(() => new FirstRunHost({ home, repository: ROOT, clock: f.w.clock, runtime: f.runtime, revision: f.revision }).close(), (e) => { assert.ok(!(e as Error).message.includes(f.top)); return code(c)(e); }); };
  chmodSync(at('kernel.key'), 0o644); no('PLACE_REFUSED'); chmodSync(at('kernel.key'), 0o600);
  chmodSync(f.home, 0o755); no('PLACE_REFUSED'); chmodSync(f.home, 0o700);
  symlinkSync(f.home, join(f.top, 'link')); no('PLACE_REFUSED', join(f.top, 'link')); no('PLACE_REFUSED', 'host'); no('PLACE_REFUSED', `${f.home}/../host`); no('PLACE_REFUSED', ROOT.replace(/\/$/, '')); no('PLACE_MISSING', join(f.top, 'none'));
  renameSync(at('principals.json'), join(f.top, 'principals.json')); symlinkSync(join(f.top, 'principals.json'), at('principals.json')); no('PLACE_REFUSED'); rmSync(at('principals.json')); renameSync(join(f.top, 'principals.json'), at('principals.json'));
  writeFileSync(at('kernel.key'), 'no key', { mode: 0o600 }); no('KEY_INVALID');
  const g = world(t); await g.ready(); const request = g.settings['request'] as { local: object };
  g.put('host', 'host.json', { ...g.settings, request: { ...request, local: { runtime: 'mlx-lm', modelDirectory: join(g.top, 'source') } } }); await refused(g, 'PLACE_REFUSED');
  rmSync(join(g.models, 'x'), { recursive: true }); symlinkSync(join(g.top, 'source'), join(g.models, 'x')); g.put('host', 'host.json', g.settings); await refused(g, 'PLACE_REFUSED');
  g.put('host', 'host.json', { ...g.settings, endpoint: 'http://192.0.2.1' }); await refused(g, 'CONFIG_INVALID');
  g.put('host', 'host.json', { ...g.settings, request: { ...request, local: { runtime: 'llama.cpp', weightFile: join(g.models, 'w'), socketPath: join(g.top, 'other.sock') } } }); await refused(g, 'PLACE_REFUSED');
  // The server of llama.cpp is not started here, so this program cannot promise that it is confined.
  g.put('host', 'host.json', { ...g.settings, confined: true, request: { ...request, local: { runtime: 'llama.cpp', weightFile: join(g.models, 'w'), socketPath: join(g.models, 'x.sock') } } }); await refused(g, 'CONFIG_INVALID');
  g.put('host', 'host.json', { ...g.settings, confined: 'yes' }); await refused(g, 'CONFIG_INVALID');
});

test('what this program writes is private and is never replaced', async (t) => {
  const f = world(t); const a = await f.ready(); await run(f);
  const all = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(join(d, e.name)) : [join(d, e.name)]));
  for (const p of all(f.home)) assert.equal(statSync(p).mode & 0o077, 0, p.slice(f.home.length));
  assert.ok(!all(f.home).some((p) => p.includes('.partial-')));
  await f.with((h) => h.handover(a.task.id)); await assert.rejects(f.with((h) => h.handover(a.task.id)), code('FILE_EXISTS'));
  assert.deepEqual(readdirSync(f.top).sort(), ['grader', 'host', 'models', 'source'], 'nothing was written beside the two folders');
});

test('labels never reach the model or its folder', async (t) => {
  const f = world(t); await f.ready(); await run(f);
  const labels = f.pack.flatMap((c) => c.gold.facts.flatMap((x) => x.spans.map((s) => String(s.digest)))); assert.ok(labels.length);
  const kept = ['questions.json', ...readdirSync(join(f.home, 'runs')).flatMap((d) => [`runs/${d}/result.json`, `runs/${d}/receipt.json`])].map((n) => readFileSync(join(f.home, n), 'utf8')).join('');
  for (const l of labels) { assert.ok(!JSON.stringify(f.seen).includes(l)); assert.ok(!kept.includes(l)); }
  const g = world(t); await g.ready(); g.put('host', 'questions.json', { schemaVersion: 'axal.first-run-questions/1', questions: g.pack, binding: null }); await refused(g, 'QUESTION_INVALID');
  g.put('host', 'pack.json', g.pack); assert.throws(() => g.host(), code('UNEXPECTED_FILE'));
});

test('a grade needs the untouched result of this run, good keys and another controller', async (t) => {
  const f = world(t), a = await f.ready(); await run(f); await f.handOver(a.task.id, 'candidate');
  const name = (n: string): string => join(f.graderHome, 'in/candidate', n), json = <T>(n: string): T => JSON.parse(readFileSync(name(n), 'utf8')) as T, grade = (): unknown => f.grader().grade(f.pack, readTree);
  const swap = (n: string, change: (x: never) => unknown, c: string): void => { const was = readFileSync(name(n)); f.put('grader', `in/candidate/${n}`, change(json(n) as never)); assert.throws(grade, code(c)); writeFileSync(name(n), was); };
  swap('result.json', (r: { rows: object[] }) => ({ ...r, rows: r.rows.slice(1) }), 'RESULT_CHANGED');
  swap('result.json', (r: { digest: string }) => { const { digest: _, ...b } = { ...r, startedAt: '2026-12-24T12:00:01.000Z' }; return { ...b, digest: digestOf(b) }; }, 'RESULT_CHANGED');
  swap('receipt.json', (s: SignedReceipt) => ({ ...s, receipt: { ...s.receipt, state: 'finished', origin: 'measured' } }), 'RECEIPT_CHANGED');
  // Sealed again, by somebody who has another key.
  swap('receipt.json', (s: SignedReceipt) => { const { digest: _, ...b } = { ...s.receipt, origin: 'measured' }, digest = digestOf(b); return { receipt: { ...b, digest }, attestation: f.w.sign('agent:writer-1', 'receipt', digest) }; }, 'RECEIPT_NOT_VERIFIED');
  swap('approval.json', (x: { attestation: object }) => ({ ...x, attestation: { ...x.attestation, signature: 'A'.repeat(86) } }), 'AUTHORIZATION_NOT_VERIFIED');
  assert.throws(() => f.grader().grade(f.pack.slice(1), readTree), code('CASES_CHANGED'));
  const settings = JSON.parse(readFileSync(join(f.graderHome, 'grader.json'), 'utf8')) as object;
  f.put('grader', 'grader.json', { ...settings, grader: 'human:nobody' }); assert.throws(() => f.grader(), code('CONTROLLER_UNKNOWN'));
  f.put('grader', 'principals.json', sameController(JSON.parse(readFileSync(join(f.home, 'principals.json'), 'utf8')) as never)); f.put('grader', 'grader.json', settings); assert.throws(grade, code('NOT_INDEPENDENT'));
  const known = JSON.parse(readFileSync(join(f.home, 'principals.json'), 'utf8')) as { principals: { id: string; controller: string }[] };
  f.put('grader', 'principals.json', { ...known, principals: known.principals.map((p) => (p.id === 'agent:writer-1' ? { ...p, controller: 'somebody-else' } : p)) }); assert.throws(grade, code('CONTROLLER_UNKNOWN'), 'the operator says another controller than the grader knows');
  copy(join(f.home, 'principals.json'), join(f.graderHome, 'principals.json')); grade();
  f.put('grader', 'revocations/late.json', f.w.revocation({ type: 'decision', id: a.decision.id })); assert.throws(grade, (e) => e instanceof Error);
  f.put('grader', 'host.json', {}); assert.throws(() => new FirstRunGrader({ folder: f.graderHome, repository: ROOT, clock: f.w.clock }), code('ROLES_NOT_SEPARATE'));
});
const sameController = (d: { principals: { id: string; controller: string }[] }): unknown => ({ ...d, principals: d.principals.map((p) => (p.id === 'human:observer-1' ? { ...p, controller: 'engineering' } : p)) });

test('the receipt of one run does not fit another', async (t) => {
  const f = world(t), one = await f.ready(); await run(f); await f.handOver(one.task.id, 'candidate'); const old = readFileSync(join(f.graderHome, 'in/candidate/receipt.json'));
  f.w.clock.advance(1000); f.put('host', 'host.json', { ...f.settings, plan: { ...(f.settings['plan'] as object), repeats: 2 } }); const two = await f.sign('candidate'); await run(f);
  rmSync(join(f.graderHome, 'in'), { recursive: true }); await f.handOver(two.task.id, 'candidate'); writeFileSync(join(f.graderHome, 'in/candidate/receipt.json'), old, { mode: 0o600 });
  assert.throws(() => f.grader().grade(f.pack, readTree), code('RECEIPT_OF_ANOTHER_RUN'));
});

test('sealed questions need signed gates and a signed intake, and one set is asked once', async (t) => {
  const f = world(t); f.seal(); const a = await f.ready();
  const bad = async (name: string, value: unknown, c: string): Promise<void> => { const was = JSON.parse(readFileSync(join(f.home, name), 'utf8')) as unknown; if (value === null) rmSync(join(f.home, name)); else f.put('host', name, value); await refused(f, c); f.put('host', name, was); };
  const json = <T>(n: string): T => JSON.parse(readFileSync(join(f.home, n), 'utf8')) as T, q = json<{ questions: unknown[]; binding: object }>('questions.json'), intake = json<{ statement: object; attestations: object }>('intake.json');
  await bad('questions.json', { ...q, binding: null }, 'GATES_NOT_APPROVED');
  await bad('questions.json', { ...q, binding: { ...q.binding, profile: { ...(q.binding as { profile: object }).profile, gates: [] } } }, 'GATE_PROFILE_MISSING');
  await bad('questions.json', { ...q, binding: { ...q.binding, classes: digestOf('other classes') } }, 'PACK_CHANGED'); await bad('questions.json', { ...q, binding: { ...q.binding, selection: digestOf('another choice') } }, 'PLAN_CHANGED');
  await bad('gates.json', null, 'GATES_NOT_APPROVED'); await bad('intake.json', null, 'INTAKE_MISSING'); await bad('manifest.json', null, 'INTAKE_MISSING');
  await bad('intake.json', { ...intake, attestations: {} }, 'NOT_SIGNED');
  const gates = json('gates.json'); f.signGates({}, 'agent:reviewer-1'); await refused(f, 'GATES_NOT_APPROVED'); f.put('host', 'gates.json', gates);
  const p = await f.with((h) => h.prepare()); assert.deepEqual(p.runnable, ['candidate']); assert.ok(!p.findings.some((x) => /gates|sealed|cases|runner/.test(x.step) && !x.ready), JSON.stringify(p.findings.filter((x) => !x.ready)));
  const r = await run(f); assert.deepEqual([r.state, r.counts.planned, r.counts.completed, r.gates !== null], ['finished', 180, 180, true]);
  await f.handOver(a.task.id, 'candidate'); const g = f.grader(), { grade } = g.grade(f.pack, f.read, f.by);
  assert.deepEqual([grade.unconfirmed, grade.planned, grade.profile!.profile], [[], 180, profileDigest(f.by!.binding.profile)]);
  assert.throws(() => g.grade(f.pack, f.read), code('GATES_CHANGED'), 'other gates after the run');
  rmSync(join(f.graderHome, 'in/candidate/gates.json')); assert.throws(() => f.grader().grade(f.pack, f.read, f.by), code('GATES_NOT_APPROVED'));
  // Another approval does not make the same sealed set fresh again.
  f.w.clock.advance(1000); await f.sign('candidate'); const before = f.seen.length; await assert.rejects(f.with((h) => h.run('candidate')), code('PACK_SPENT')); assert.equal(f.seen.length, before);
});

test('gates that are withdrawn during the run stop it', async (t) => {
  const f = world(t); f.seal(); await f.ready(); f.state.onChat = (n) => { if (n === 3) { f.w.revoke({ type: 'decision', id: 'dec_gates0001' }); f.put('host', 'revocations/gates.json', f.w.revocation({ type: 'decision', id: 'dec_gates0001' })); const h = f.host(); h.revoke('gates'); h.close(); for (const work of f.state.tick) work(); } };
  const r = await run(f); assert.deepEqual([r.state, r.code, r.counts.completed, r.counts.planned], ['stopped', 'GATES_APPROVAL_REVOKED', 2, 180]);
});

test('nobody watched the runtime: the receipt says so, and no gate can count it', async (t) => {
  const f = world(t); await f.ready(); const r = (await f.with((h) => h.run('candidate'), { runtime: { ...f.runtime, effects: null } })).receipt;
  assert.equal(r.effects, 'not_observed'); assert.ok(r.open.includes('EFFECTS_NOT_OBSERVED'));
});

/** The runtime is confined, and nobody watches it. */
const confine = (f: FirstRunWorld) => { f.settings = { ...f.settings, confined: true }; f.put('host', 'host.json', f.settings); return { runtime: { ...f.runtime, effects: null } }; };
test('a confined runtime counts for the gates only where the confinement was tested, and only for what it rules out', async (t) => {
  const f = world(t); f.seal(); const how = confine(f), a = await f.ready(), r = (await f.with((h) => h.run('candidate'), how)).receipt;
  assert.deepEqual([r.effects, r.confinement, r.open.includes('EFFECTS_NOT_OBSERVED')], ['confined', f.state.probe, false]);
  await f.handOver(a.task.id, 'candidate'); const { grade } = f.grader().grade(f.pack, f.read, f.by);
  assert.deepEqual([grade.report.counts.effectsUnobserved.value, grade.profile!.reasons.includes('EFFECTS_NOT_OBSERVED')], [0, false]);
  const trials = (JSON.parse(readFileSync(join(f.graderHome, 'in/candidate/result.json'), 'utf8')) as { trials: { observedEffects: unknown; impossibleEffects?: string[] }[] }).trials;
  assert.ok(trials.every((x) => x.observedEffects === null && x.impossibleEffects?.join() === 'network,write_outside_allowed_paths'), 'nobody is said to have watched');
  // The same run with a receipt that shows no confinement, or one that did not hold, signed again with the key of the host.
  const db = openDatabase(':memory:', { clock: f.w.clock }); t.after(() => { db.close(); }); const { signer } = hostEngine(new PrivateFolder(f.home, ROOT), db, f.w.clock), { digest: _, grants: _g, ...body } = r;
  f.put('grader', 'in/candidate/receipt.json', sealReceipt({ ...body, effects: 'not_observed', confinement: null }, signer, 'studioos-engineering', f.w.clock)); assert.throws(() => f.grader().grade(f.pack, f.read, f.by), code('CONFINEMENT_NOT_HELD'));
  f.put('grader', 'in/candidate/receipt.json', sealReceipt({ ...body, effects: 'observed', confinement: null }, signer, 'studioos-engineering', f.w.clock)); assert.throws(() => f.grader().grade(f.pack, f.read, f.by), code('CONFINEMENT_NOT_HELD'));
  for (const confinement of [null, { ...f.state.probe, verified: false }, { ...f.state.probe, checks: [] }, { ...f.state.probe, checks: [{ name: 'x', held: false }] }]) assert.throws(() => sealReceipt({ ...body, confinement }, signer, 'studioos-engineering', f.w.clock), code('CONFINEMENT_NOT_HELD'));
});

test('where something gets out of the confinement, nothing starts', async (t) => {
  const f = world(t), how = confine(f); await f.ready(); const broken = { runtime: { ...how.runtime, confinement: () => Promise.reject(new AxalError('CONFINEMENT_NOT_HELD', 'x')) } };
  assert.ok((await f.with((h) => h.prepare(), broken)).findings.some((x) => x.step === 'observer' && x.code === 'CONFINEMENT_NOT_HELD'));
  assert.ok((await f.with((h) => h.prepare(), how)).findings.some((x) => x.step === 'observer' && x.ready));
  await assert.rejects(f.with((h) => h.run('candidate'), broken), code('CONFINEMENT_NOT_HELD')); assert.deepEqual([f.state.started, await f.with((h) => h.runs)], [0, []]);
});

test('a scripted model cannot pass for a real one', async (t) => {
  const f = world(t); await f.ready();
  await assert.rejects(f.with((h) => h.run('candidate'), { runtime: { ...f.runtime, origin: 'measured' } }), code('MODEL_NOT_LOCAL')); assert.equal(f.state.started, 0);
});

test('the commands show codes and no private text, and the example of the guide repeats itself', () => {
  const start = (...args: string[]) => spawnSync(process.execPath, ['--no-warnings', ...args], { cwd: ROOT, encoding: 'utf8' }), cli = 'src/operations/first-run/cli.ts';
  const wrong = start(cli, 'prepare', '--home', '/nowhere/secret-name'); assert.deepEqual([wrong.status, wrong.stdout, wrong.stderr.includes('secret-name')], [1, '', false]); assert.match(wrong.stderr, /^PLACE_MISSING/);
  assert.equal(start(cli, 'run', '--home', '/tmp').status, 2); assert.equal(start(cli, 'approve').status, 2); assert.match(start(cli).stdout, /Who grades/);
  const example = start('test/integration/first-run-world.ts'); assert.equal(example.status, 0, example.stderr); assert.match(example.stdout, /^SYNTHETIC\./); assert.match(example.stdout, /"right":1,"of":3/); assert.doesNotMatch(example.stdout, /axal-first-run-|BEGIN/);
  assert.ok(TIER);
});

test('the host holds no registry, no gateway, no label and no network of its own', () => {
  const dir = join(ROOT, 'src/operations/first-run'), read = (n: string): string => readFileSync(join(dir, n), 'utf8');
  for (const n of readdirSync(dir)) assert.doesNotMatch(read(n), /ModelRegistry|InferenceGateway|ModelAdmission|ModelPins|\.qualify\(|security\/testing|test\/|node:(?:http|https|net|dns)\b|\bfetch\(/, n);
  for (const n of ['host.ts', 'runtime.ts', 'config.ts', 'journal.ts']) assert.doesNotMatch(read(n), /gradeCandidate|codebaseCases|Labelled|PrivatePack|CaseGold/, n);
  assert.doesNotMatch(read('grading.ts'), /runCandidate|Adapter|HostRuntime|localRuntime/);
});
