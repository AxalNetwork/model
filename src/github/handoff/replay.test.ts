/** A signed replay of the trial runner as evidence for a handoff. The replays are real and run reviewed fixture code. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, seal, systemClock, type OperationReceipt } from '#shared';
import { POLICY, PROJECT, signerOf, TASK_ID } from '../../../security/testing.ts';
import { attestReplay, executionSubject, gitTreeId, loadFixture, overlay, ProcessBackend, treeOf, type BaseCommit, type ChangeSet, type ReplaySubject, type TrialCase } from '../../runner/index.ts';
import { packetIdOf, ReplayBook, type HandoffBundle, type ReceiptEvidence } from './index.ts';
import { HandoffWorld, ISSUE, subjectOf } from './testing.ts';

const fixture = loadFixture('worker-tenant-scope');
const trialCase: TrialCase = { ...fixture.case, checks: [], neighborTests: null };
const files = [...trialCase.base].map(([path, text]) => ({ path, content: Buffer.from(text), executable: false }));
const who = 'Synthetic <synthetic@example.invalid> 1766577600 +0000';
const base: BaseCommit = { files, commit: Buffer.from(`tree ${gitTreeId(files)}\nauthor ${who}\ncommitter ${who}\n\nsynthetic\n`) };
const backend = new ProcessBackend({ clock: systemClock });

/** A handoff whose host asked for one replay of the reference repair. */
async function asked(o: { isolation?: ('none' | 'external')[]; judge?: TrialCase; change?: ChangeSet } = {}) {
  let n = 0;
  const c = o.judge ?? trialCase, change = o.change ?? fixture.solution;
  // Its clock comes from the world, which does not exist yet.
  const late: { book?: ReplayBook } = {};
  const w = new HandoffWorld(undefined, { replays: { wanted: (...a) => late.book!.wanted(...a) } });
  const { clock } = w.world;
  const book = late.book = new ReplayBook({ clock, nonce: () => `synthetic-nonce-${++n}`.padEnd(32, '0'), isolation: o.isolation ?? ['none'] });
  const { challenge, patch } = book.ask(c, base, change);
  const run = async (q = c) => attestReplay({ case: q, base, change, challenge, project: PROJECT, taskId: TASK_ID, policyVersion: POLICY }, { backend, clock, signer: signerOf('tool:test-runner'), policy: { approvedSubjects: new Set([executionSubject(q.base, q.oracle, change)]), probe: null, authorizer: null } });
  const at = patch.base.sha;
  w.state.main.sha = at;
  for (const check of w.state.checks) check.headSha = at;
  const packetPatch = { digest: patch.digest, baseTreeDigest: patch.manifest.baseTreeDigest, files: patch.manifest.files };
  const draft = w.draft({ base: { branch: 'main', sha: at }, branch: `agent/axal-model/${ISSUE}-scope-invoices`, patch: packetPatch });
  const id = packetIdOf({ repository: w.state.repository, ...draft });
  for (const [by, capability] of [['agent:coordinator-1', 'handoff.prepare'], ['system:publisher-1', 'handoff.publish_mock']] as const) w.grants.set(`${by} ${id}`, w.world.issue(by, { sourceSha: at, capabilities: [capability], resources: [{ type: 'artifact', id }], dataClasses: ['task_state'] }).grant);
  const security = w.receipt('security', { sourceSha: at }, { ...subjectOf('security', packetPatch), sourceSha: at, treeDigest: patch.candidate.digest });
  const prepare = (evidence: ReceiptEvidence) => w.prepare(draft, { receipts: [evidence, security], review: w.review(evidence.record, { sourceSha: at }, undefined, patch.digest) });
  const code = async (evidence: ReceiptEvidence): Promise<string> => { const r = await prepare(evidence); return r.ok ? 'OK' : `${r.code} ${/: (.*)/.exec(r.message)?.[1] ?? ''}`.trim(); };
  return { w, book, run, patch, at, draft, prepare, code, challenge };
}
const evidenceOf = (r: { record: OperationReceipt; attestation: ReceiptEvidence['attestation']; subject: ReplaySubject }): ReceiptEvidence => ({ ...r, subject: r.subject as unknown as Record<string, unknown> });

test('a replay that this host asked for carries a repair to one draft', async () => {
  const s = await asked();
  const evidence = evidenceOf((await s.run()).receipt);
  const answer = await s.prepare(evidence);
  assert.ok(answer.ok, JSON.stringify(answer));
  const { packet } = answer.bundle;
  assert.deepEqual(packet.receipts[0]!.tests.map((t) => t.split(' > ').slice(1).join(' > ')), [...new Set([...trialCase.mustFailBefore, ...trialCase.mustPassAfter])].sort());
  const published = await s.w.publish(answer.bundle, s.w.approve(packet, { sourceSha: s.at }));
  assert.ok(published.ok, JSON.stringify(published));
  assert.equal(s.w.drafts.created.length, 1);
  // The same replay cannot serve another packet.
  assert.equal(s.book.wanted(s.challenge, s.patch.digest, 'another-packet'), null);
});

test('the receipt never says what it proves: the host compares it with its own case, now', async () => {
  const s = await asked();
  const good = (await s.run()).receipt;
  /** What a trusted runner would have signed about this content. */
  const said = (edit: (x: ReplaySubject) => void, over: object = {}): ReceiptEvidence => {
    const subject = structuredClone(good.subject);
    edit(subject);
    const { digest: _digest, schemaVersion: _version, ...body } = good.record;
    const record = seal<'OperationReceipt'>({ ...body, inputDigest: digestOf(subject), outputDigest: subject.trial, ...over } as never);
    return evidenceOf({ record, subject, attestation: s.w.world.sign('tool:test-runner', 'receipt', record.digest) });
  };
  const x = digestOf('other');
  const cases: [string, ReceiptEvidence, RegExp][] = [
    ['a challenge of nobody', said((r) => { r.challenge = 'chl_somebody-else-asked-for-this'; }), /^REPLAY_UNKNOWN/],
    ['another judge', said((r) => { r.plan = x; }), /REPLAY_OTHER_PLAN/],
    ['another runner', said((r) => { r.runner = x; }), /REPLAY_OTHER_RUNNER/],
    ['another patch', said((r) => { r.patchDigest = x; }), /REPLAY_OTHER_PATCH/],
    ['another commit', said((r) => { r.base.sha = 'f'.repeat(40); }), /REPLAY_OTHER_BASE/],
    ['another policy', said((r) => { r.policyVersion = 'policy-2025.1.0'; }), /REPLAY_OTHER_POLICY/],
    ['a failed test under a good verdict', said((r) => { r.observed.after[0]!.outcome = 'failed'; }), /REPLAY_ASSERTIONS_DIFFER/],
    ['a step that is gone', said((r) => { r.steps.pop(); }), /REPLAY_INCOMPLETE/],
    ['a verdict that is no repair', said((r) => { r.verdict = 'regressed'; }), /REPLAY_NOT_PASSED/],
    ['no tests at all', said((r) => { r.observed.after = []; }), /^RECEIPT_WITHOUT_TESTS/],
    ['a subject that is not the signed one', { ...evidenceOf(good), subject: { ...good.subject, trial: x } }, /REPLAY_FORGED/],
    ['a subject without a shape', { ...evidenceOf(good), subject: { schemaVersion: 'axal.replay/1' } }, /^RECEIPT_WITHOUT_TESTS/],
  ];
  for (const [why, evidence, expected] of cases) assert.match(await s.code(evidence), expected, why);
  assert.equal(await s.code(evidenceOf(good)), 'OK');
  s.w.world.clock.advance(3_600_001);
  s.w.state.readAt = '';
  assert.match(await s.code(evidenceOf(good)), /REPLAY_STALE/);
});

test('without isolation, without a port or after a restart no replay counts', async () => {
  const strict = await asked({ isolation: ['external'] });
  assert.match(await strict.code(evidenceOf((await strict.run()).receipt)), /REPLAY_NOT_ISOLATED/);
  const s = await asked();
  const evidence = evidenceOf((await s.run()).receipt);
  const answer = await s.prepare(evidence);
  assert.ok(answer.ok);
  const bundle: HandoffBundle = answer.bundle, approval = s.w.approve(bundle.packet, { sourceSha: s.at });
  // The next process has the same database and an empty book.
  const next = new HandoffWorld(s.w.world, { replays: new ReplayBook({ clock: s.w.world.clock, nonce: () => 'n'.repeat(32), isolation: ['none'] }) });
  next.state = s.w.state;
  for (const [k, v] of s.w.grants) next.grants.set(k, v);
  const refused = await next.publish(bundle, approval);
  assert.deepEqual([refused.ok ? 'OK' : refused.code, next.drafts.created.length], ['REPLAY_UNKNOWN', 0]);
  const none = new HandoffWorld(s.w.world);
  none.state = s.w.state;
  for (const [k, v] of s.w.grants) none.grants.set(k, v);
  const without = await none.publish(bundle, approval);
  assert.equal(without.ok ? 'OK' : without.code, 'REPLAY_UNKNOWN');
});

test('a judge that ends early leaves an exit code of zero and no evidence, and nobody may edit the judge', async () => {
  const [file, text] = [...trialCase.oracle].find(([path]) => trialCase.oracleTests.files.includes(path))!;
  const judge = { ...trialCase, oracle: overlay(trialCase.oracle, treeOf([[file, `process.exit(0);\n${text}`]])) };
  const s = await asked({ judge });
  const { receipt, trial } = await s.run();
  assert.notEqual(trial.verdict, 'repaired');
  assert.notEqual(await s.code(evidenceOf(receipt)), 'OK');
  const { clock } = s.w.world;
  const book = new ReplayBook({ clock, nonce: () => 'n'.repeat(32), isolation: ['none'] });
  assert.throws(() => book.ask(trialCase, base, { ...fixture.solution, changes: [...fixture.solution.changes, { path: file, before: null, after: '' }] }), { code: 'PATH_NOT_ALLOWED' });
});
