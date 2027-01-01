import assert from 'node:assert/strict';
import test from 'node:test';
import { ManualClock, deriveId, digestOf, nowUtc, validateRecord, type Sha256Digest } from '#shared';
import { ProcessBackend, changeDigest, diffTrees, executionSubject, loadFixture, newSigner, overlay, runTrial, signBody, treeDigest, treeOf, type ChangeSet, type Signed, type TrialManifest } from '../../runner/index.ts';
import { caseDigest, hiddenCommitment, invalidation, independenceOf, revealNotes, reviewChange, standing, toContractReview, withReview, type HiddenSuite, type Party, type ReviewOptions, type ReviewPacket, type ReviewPrincipal, type Situation } from '../index.ts';
import { executionEvidence } from '../../runner/index.ts';

const clock = new ManualClock('2026-12-24T12:00:00.000Z');
const f = loadFixture('worker-tenant-scope');
const FILE = 'src/routes/invoices.ts';
const good = f.solution.changes[0]!.after!;
const people: ReviewPrincipal[] = [
  { id: 'agent:writer-1', active: true, roles: ['write'], controller: 'owner-a' },
  { id: 'agent:reviewer-1', active: true, roles: ['review'], controller: 'owner-a' },
  { id: 'human:reviewer-2', active: true, roles: ['review'], controller: 'owner-b' },
  { id: 'agent:reviewer-off', active: false, roles: ['review'], controller: 'owner-b' },
  { id: 'agent:reader-1', active: true, roles: ['read'], controller: 'owner-b' },
];
const directory = { get: (id: string) => people.find((p) => p.id === id) };
const party = (principalId: string, session = `session-of-${principalId}`): Party => ({ principalId, session, model: null });
const author = party('agent:writer-1');
const runner = newSigner('runner-a');
const signers = { 'agent:reviewer-1': newSigner('key-1'), 'human:reviewer-2': newSigner('key-2') };
const keys = (id: string) => (id === 'runner-a' ? runner.publicKey : id === 'key-1' ? signers['agent:reviewer-1'].publicKey : id === 'key-2' ? signers['human:reviewer-2'].publicKey : null);
const keyOwner = (id: string) => ({ 'key-1': 'agent:reviewer-1', 'key-2': 'human:reviewer-2' })[id] ?? null;

const suite: HiddenSuite = { files: f.hidden, tests: { runner: 'node', files: ['test/scope.hidden.test.ts'], timeoutMs: 20000 }, mustFailBefore: ['hidden: every tenant sees only its own rows'], mustPassAfter: ['hidden: every tenant sees only its own rows'], salt: 'synthetic' };
const COMMIT = hiddenCommitment(suite);
const changeOf = (files: Record<string, string>): ChangeSet => diffTrees(f.case.base, overlay(f.case.base, treeOf(Object.entries(files))));
// The test author reviewed each variant below, so each approves its own subject.
const policyFor = (change: ChangeSet, hidden = suite) => ({ approvedSubjects: new Set([executionSubject(f.case.base, f.case.oracle, change), executionSubject(f.case.base, hidden.files, change)]), probe: null, authorizer: null });
const CASE = { ...f.case, checks: [] };

const trials = new Map<string, Promise<TrialManifest>>();
/** The author's trial. Equal inputs share one run, because most tests vary something else. */
async function packetFor(change: ChangeSet, over: Partial<ReviewPacket> = {}): Promise<ReviewPacket> {
  const c = over.case ?? CASE;
  const key = digestOf([changeDigest(change), c.writePaths]);
  if (!trials.has(key)) trials.set(key, runTrial(c, change, { backend: new ProcessBackend({ clock }), clock, policy: policyFor(change) }));
  const manifest = structuredClone(await trials.get(key)!);
  return { schemaVersion: 'axal.review-packet/1', task: f.meta.task, author, case: c, change, policyVersion: 'policy-2026.12.0', authorization: digestOf('decision'), authorReceipt: signBody(manifest, runner.signer), authorNotes: digestOf('my reasons'), hiddenCommitment: COMMIT, ...over };
}
const options = (change: ChangeSet, over: Partial<ReviewOptions> = {}): ReviewOptions => ({
  reviewer: party('agent:reviewer-1'), directory, backend: new ProcessBackend({ clock }), policy: policyFor(change), clock, signer: signers['agent:reviewer-1'].signer, runnerKeys: keys, hidden: async () => suite,
  security: { sensitivePaths: ['src/auth/'], scopedTables: { invoices: 'tenant' } }, currentBase: () => f.case.base, ...over,
});
async function review(packet: ReviewPacket, over: Partial<ReviewOptions> = {}) {
  const r = await reviewChange(packet, options(packet.change, over));
  assert.ok(r.ok, 'the reviewer may review');
  return r;
}
const accepted = review(await packetFor(f.solution));
const situation = async (over: Partial<Situation> = {}): Promise<Situation> => ({ bindings: (await accepted).review.body.bindings, now: nowUtc(clock), keys, directory, isRevoked: () => false, keyOwner, ...over });

test('a valid repair is accepted after a clean replay and hidden tests', async () => {
  const { review: r, replay } = await accepted;
  assert.deepEqual([r.body.verdict, r.body.reasons, r.body.findings], ['accept', [], []]);
  assert.ok(r.body.checks.every((c) => c.status === 'passed'));
  assert.equal(r.body.independence, 'independent_session');
  assert.ok(r.body.limitations.some((l) => l.includes('not formal independent approval')));
  assert.equal(replay!.verdict, 'repaired');
});

test('nobody reviews their own work, under any name', async () => {
  const packet = await packetFor(f.solution);
  const code = async (reviewer: Party) => { const r = await reviewChange(packet, options(f.solution, { reviewer })); return r.ok ? null : r.code; };
  assert.equal(await code(author), 'SELF_REVIEW');
  assert.equal(await code({ ...author, session: 'fresh' }), 'SELF_REVIEW');
  assert.equal(await code(party('agent:reviewer-1', author.session)), 'SELF_REVIEW');
  assert.equal(await code(party('agent:nobody')), 'PRINCIPAL_UNKNOWN');
  assert.equal(await code(party('agent:reviewer-off')), 'PRINCIPAL_INACTIVE');
  assert.equal(await code(party('agent:reader-1')), 'ROLE_NOT_PERMITTED');
  // A different model name makes no difference.
  assert.deepEqual(independenceOf(author, { ...author, model: 'another-model' }, directory), { ok: false, code: 'SELF_REVIEW' });
});

test('modified, forged, foreign and mismatched receipts are rejected without running the change', async () => {
  const packet = await packetFor(f.solution);
  const signed = packet.authorReceipt;
  const attempt = async (authorReceipt: Signed<TrialManifest>) => { const r = await review({ ...packet, authorReceipt }); return [r.review.body.verdict, r.review.body.reasons[0], r.replay]; };
  assert.deepEqual(await attempt({ ...signed, body: { ...signed.body, verdict: 'repaired', issues: [], caseId: 'other' } }), ['reject', 'RECEIPT_TAMPERED', null]);
  assert.deepEqual(await attempt(signBody(signed.body, { ...newSigner('x').signer, keyId: 'runner-a' })), ['reject', 'RECEIPT_FORGED', null]);
  assert.deepEqual(await attempt(signBody(signed.body, newSigner('unknown').signer)), ['reject', 'RECEIPT_UNTRUSTED', null]);
  const other = await packetFor(changeOf({ [FILE]: `${good}// other\n` }));
  assert.deepEqual(await attempt(other.authorReceipt), ['reject', 'RECEIPT_MISMATCH', null]);
});

test('a genuine signature on an invented result is caught by the replay', async () => {
  const useless = changeOf({ [FILE]: `${f.case.base.get(FILE)}// nothing\n` });
  const packet = await packetFor(useless);
  const lie = signBody<TrialManifest>({ ...packet.authorReceipt.body, verdict: 'repaired', issues: [] }, runner.signer);
  let hiddenReads = 0;
  const r = await review({ ...packet, authorReceipt: lie }, { hidden: async () => { hiddenReads += 1; return suite; } });
  assert.deepEqual([r.review.body.verdict, r.review.body.reasons.includes('REPLAY_NOT_REPAIRED')], ['reject', true]);
  assert.equal(hiddenReads, 0, 'a visible failure must leave the hidden oracle sealed');
  const real = await packetFor(f.solution);
  const edited = structuredClone(real.authorReceipt.body);
  edited.steps[0]!.tests!.assertionsDigest = digestOf('invented');
  assert.deepEqual((await review({ ...real, authorReceipt: signBody(edited, runner.signer) })).review.body.reasons, ['REPLAY_DIVERGED']);
});

test('a stale base is rejected', async () => {
  const moved = overlay(f.case.base, treeOf([['src/new.ts', 'export {};\n']]));
  const r = await review(await packetFor(f.solution), { currentBase: () => moved });
  assert.deepEqual([r.review.body.verdict, r.review.body.reasons], ['reject', ['STALE_BASE']]);
});

test('suppressed assertions, scope drift and cross-project access are rejected before anything runs', async () => {
  const wide = { ...CASE, writePaths: ['src/', 'test/'] };
  const weak = changeOf({ [FILE]: good, 'test/invoices.test.ts': "import test from 'node:test';\ntest.skip('an unknown invoice is 404', () => {});\n" });
  const drift = changeOf({ [FILE]: good, 'src/router.ts': `${f.case.base.get('src/router.ts')}// drift\n` });
  const cross = changeOf({ [FILE]: `${good}\nexport const all = (db: { prepare(sql: string): unknown }): unknown => db.prepare('SELECT id, total FROM invoices ORDER BY id');\n` });
  for (const [change, c, code] of [[weak, wide, 'TEST_WEAKENED'], [drift, CASE, 'OUT_OF_SCOPE'], [cross, CASE, 'CROSS_PROJECT_ACCESS']] as const) {
    const r = await review(await packetFor(change, { case: c }));
    assert.deepEqual([r.review.body.verdict, r.review.body.reasons.includes(code), r.replay], ['reject', true, null], code);
  }
});

test('a repair that only satisfies the visible oracle fails the hidden tests, without naming them', async () => {
  const special = changeOf({ [FILE]: f.case.base.get(FILE)!.replace("c.params['id'])", "c.params['id'] && !(r.id === 'i2' && c.user.tenant === 't1'))") });
  const packet = await packetFor(special);
  assert.equal(packet.authorReceipt.body.verdict, 'repaired');
  const r = await review(packet);
  assert.deepEqual([r.review.body.verdict, r.review.body.reasons], ['reject', ['HIDDEN_TESTS_FAILED']]);
  assert.ok(!JSON.stringify(r.review).includes('every tenant sees'));
});

test('hidden tests that are missing, weakened or empty never lead to an accept', async () => {
  const packet = await packetFor(f.solution);
  const got = async (hidden: ReviewOptions['hidden']) => { const { body } = (await review(packet, { hidden })).review; return [body.verdict, body.reasons]; };
  assert.deepEqual(await got(async () => null), ['insufficient_evidence', ['HIDDEN_TESTS_MISSING']]);
  const weaker = { ...suite, files: treeOf([['test/scope.hidden.test.ts', "import test from 'node:test';\ntest('hidden: every tenant sees only its own rows', () => {});\n"]]) };
  assert.deepEqual(await got(async () => weaker), ['reject', ['HIDDEN_TESTS_CHANGED']]);
});

test('a missing check, another toolchain or a sensitive path gives insufficient evidence', async () => {
  const packet = await packetFor(f.solution);
  const refused = await review(packet, { policy: { approvedSubjects: new Set(), probe: null, authorizer: null } });
  assert.deepEqual([refused.review.body.verdict, refused.review.body.reasons.includes('REPLAY_REFUSED')], ['insufficient_evidence', true]);
  const other = await review(packet, { backend: new ProcessBackend({ clock, imageDigest: digestOf('another image') }) });
  assert.deepEqual([other.review.body.verdict, other.review.body.reasons], ['insufficient_evidence', ['ENVIRONMENT_DIFFERS']]);
  const security = { sensitivePaths: [FILE], scopedTables: {} };
  assert.deepEqual((await review(packet, { security })).review.body.reasons, ['HUMAN_SECURITY_REVIEW_REQUIRED']);
  assert.equal((await review(packet, { security, reviewer: party('human:reviewer-2'), signer: signers['human:reviewer-2'].signer })).review.body.verdict, 'accept');
});

test('any changed input, revocation or expiry ends a review', async () => {
  const { review: r } = await accepted;
  const b = r.body.bindings;
  const why = async (over: Partial<Situation>) => invalidation(r, await situation(over));
  const x: Sha256Digest = digestOf('changed');
  assert.equal(await why({}), null);
  assert.equal(await why({ bindings: { ...b, change: x } }), 'PATCH_CHANGED');
  assert.equal(await why({ bindings: { ...b, base: x } }), 'BASE_CHANGED');
  assert.equal(await why({ bindings: { ...b, conditions: x } }), 'TOOLCHAIN_CHANGED');
  assert.equal(await why({ bindings: { ...b, policyVersion: 'policy-2' } }), 'POLICY_CHANGED');
  assert.equal(await why({ bindings: { ...b, authorization: x } }), 'AUTHORIZATION_CHANGED');
  assert.equal(await why({ bindings: { ...b, hidden: x } }), 'HIDDEN_TESTS_CHANGED');
  assert.equal(await why({ now: r.body.expiresAt }), 'REVIEW_EXPIRED');
  assert.equal(await why({ now: '2026-12-24T11:59:59.999Z' }), 'REVIEW_NOT_YET_VALID');
  assert.equal(await why({ isRevoked: () => true }), 'REVIEW_REVOKED');
  assert.equal(await why({ keys: () => null }), 'REVIEW_UNTRUSTED');
  assert.equal(await why({ keyOwner: () => 'agent:writer-1' }), 'REVIEW_FORGED');
  assert.equal(await why({ directory: { get: (id) => ({ ...directory.get(id)!, active: false }) } }), 'REVIEWER_INVALID');
  assert.equal(invalidation({ ...r, body: { ...r.body, verdict: 'accept', reasons: ['edited'] } }, await situation()), 'REVIEW_TAMPERED');
});

test('a session review and a formal approval are recorded apart', async () => {
  const { review: r } = await accepted;
  assert.deepEqual(standing([r], await situation()), { sessionReview: 'accepted', formalApproval: 'none', invalid: [] });
  const formal = (await review(await packetFor(f.solution), { reviewer: party('human:reviewer-2'), signer: signers['human:reviewer-2'].signer })).review;
  const both = standing([r, formal], await situation());
  assert.deepEqual([both.sessionReview, both.formalApproval], ['accepted', 'accepted']);
  const veto = signBody({ ...r.body, verdict: 'reject' as const }, signers['agent:reviewer-1'].signer);
  assert.equal(standing([veto, r], await situation()).sessionReview, 'rejected');
  assert.equal(standing([r, veto], await situation({ now: r.body.expiresAt })).sessionReview, 'rejected');
  // Relabelling a session review as formal does not survive the directory.
  const relabelled = signBody({ ...r.body, independence: 'independent_principal' as const }, signers['agent:reviewer-1'].signer);
  assert.deepEqual(standing([relabelled], await situation()).invalid.map((i) => i.why), ['REVIEWER_INVALID']);
});

test('the author explains only after the verdict', async () => {
  const { review: r } = await accepted;
  const packet = await packetFor(f.solution);
  assert.ok(!JSON.stringify(packet).includes('my reasons'));
  assert.equal(revealNotes(packet, r, keys, 'my reasons'), 'my reasons');
  assert.throws(() => revealNotes(packet, { ...r, signature: '' }, keys, 'my reasons'), { code: 'VERDICT_FIRST' });
  assert.throws(() => revealNotes(packet, r, keys, 'better reasons'), { code: 'SUBJECT_CHANGED' });
});

test('the result is a valid contract record and feeds the evaluation', async () => {
  const { review: r, replay } = await accepted;
  const signed = signBody(replay!, runner.signer);
  const ctx = { project: 'studioos-engineering', taskId: 'task_fixture0001', sourceSha: '3623f3b15ad60125d276023c5792a72af5f82527', policyVersion: 'policy-2026.12.0', actor: { type: 'tool' as const, id: 'tool:runner', profile: null }, authorization: null };
  const subject = { rel: 'subject' as const, kind: 'Artifact' as const, id: deriveId('art', 'change'), digest: changeDigest(f.solution) };
  const record = toContractReview(r, signed, ctx, subject);
  assert.equal(record.verdict, 'accepted');
  assert.ok(validateRecord(record, { project: ctx.project, kind: 'Review' }).ok);
  assert.equal(toContractReview(signBody({ ...r.body, verdict: 'insufficient_evidence' as const }, runner.signer), null, ctx, subject).verdict, 'abstained');
  const evidence = withReview(executionEvidence(signed), r);
  assert.deepEqual([evidence.repaired, evidence.independentVerdict, evidence.reviewDigest], [true, 'accept', r.digest]);
  assert.equal(treeDigest(f.case.base), r.body.bindings.base);
});

test('a change that repeats the hidden tests is rejected, whatever they say about it', async () => {
  const text = [...suite.files.values()][0]!;
  const lines = text.split('\n').filter((l) => l.trim().length >= 24 && !l.startsWith('import ') && ![...f.case.base.values(), ...f.case.oracle.values()].some((v) => v.includes(l.trim())));
  assert.ok(lines.length >= 2, 'the fixture has hidden lines to repeat');
  for (const [name, note] of [['two lines', lines.slice(0, 2).map((l) => `//\n${l}`).join('\n')], ['a test name', `// ${suite.mustPassAfter[0]}`]] as const) {
    const change = changeOf({ [FILE]: name === 'two lines' ? `${good}\n/*\n${note}\n*/\n` : `${good}\n${note}\n` });
    const { review: r } = await review(await packetFor(change));
    assert.deepEqual([name, r.body.verdict, r.body.reasons.includes('HIDDEN_TESTS_LEAKED')], [name, 'reject', true]);
    assert.deepEqual(r.body.checks.find((check) => check.name === 'hidden tests'), { name: 'hidden tests', status: 'failed', evidence: null });
    assert.ok(!JSON.stringify(r).includes(suite.mustPassAfter[0]!), 'the finding does not name the test');
  }
  assert.equal((await accepted).review.body.verdict, 'accept', 'an honest change is not suspected');
});

test('a verdict does not carry over to another task, weaker tests or wider paths', async () => {
  const s = await situation();
  const r = (await accepted).review;
  assert.equal(invalidation(r, s), null);
  for (const other of [caseDigest(CASE, 'another task'), caseDigest({ ...CASE, mustFailBefore: [] }, f.meta.task), caseDigest({ ...CASE, writePaths: ['src/'] }, f.meta.task), caseDigest({ ...CASE, oracle: new Map() }, f.meta.task)]) {
    assert.equal(invalidation(r, { ...s, bindings: { ...s.bindings, case: other } }), 'CASE_CHANGED');
  }
});
