import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { digestOf, nowUtc, testId } from '#shared';
import { HOUR, SOURCE_SHA, TASK_ID } from '../../../security/testing.ts';
import { withDigest } from '../../../security/index.ts';
import * as handoff from './index.ts';
import { assertAdmissible, HandoffDesk, packetIdOf, renderBody, requiredChecks, stageReport, type HandoffBundle, type HandoffPacket, type ProductState } from './index.ts';
import { APP, CONFIG, HandoffWorld, ISSUE, MockDrafts, PATCH, patchOf, resultOf, subjectOf } from './testing.ts';

const codeOf = (a: { ok: boolean; code?: string }): string => (a.ok ? 'OK' : a.code ?? '');
const OTHER_SHA = 'b'.repeat(40);

test('one valid packet yields one mock draft, and a replay yields the same identifier', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  const first = await w.publish(bundle, approval);
  assert.ok(first.ok && !first.replayed);
  // The draft is visible in the product now. It is ours, so it does not count as somebody else's work.
  w.state.pulls = [{ number: 9, state: 'open', draft: true, headSha: OTHER_SHA, baseRef: 'main', headRef: bundle.packet.branch, closes: [ISSUE] }];
  for (let n = 0; n < 3; n += 1) assert.deepEqual(await w.publish(bundle, approval), { ok: true, draftId: first.draftId, replayed: true });
  assert.equal(w.drafts.created.length, 1);
  const [draft] = w.drafts.created;
  assert.ok(draft);
  assert.deepEqual([draft.branch, draft.base, draft.patchDigest], [`agent/axal-model/${ISSUE}-return-404`, { branch: 'main', sha: SOURCE_SHA }, PATCH.digest]);
  assert.match(draft.body, new RegExp(`Closes #${ISSUE}`));
});

test('two publications at the same time create one draft', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  w.drafts.before = () => new Promise((r) => setTimeout(r, 20));
  const answers = await Promise.all([w.publish(bundle, approval), w.publish(bundle, approval)]);
  assert.deepEqual(answers.map(codeOf).sort(), ['HANDOFF_IN_FLIGHT', 'OK']);
  assert.equal(w.drafts.created.length, 1);
});

/** Each case changes the product after approval. Preparing must refuse it as well, before anybody is asked. */
const product: [string, string, (s: ProductState) => void][] = [
  ['a missing check', 'CHECK_MISSING', (s) => { s.checks.pop(); }],
  ['a check from another app', 'CHECK_WRONG_APP', (s) => { s.checks[0]!.appId = APP + 1; }],
  ['a check without an app', 'CHECK_WRONG_APP', (s) => { s.checks[0]!.appId = null; }],
  ['a check on another commit', 'CHECK_MISSING', (s) => { s.checks[0]!.headSha = OTHER_SHA; }],
  ['a queued run', 'CHECK_PENDING', (s) => { s.checks[0]! = { ...s.checks[0]!, status: 'queued', conclusion: null }; }],
  ['a newer failed run after a green one', 'CHECK_FAILED', (s) => { s.checks.push({ ...s.checks[0]!, conclusion: 'failure', checkId: 99 }); }],
  ['a newer run that is still queued', 'CHECK_PENDING', (s) => { s.checks.push({ ...s.checks[0]!, status: 'queued', conclusion: null, checkId: 99 }); }],
  ['a skipped check', 'CHECK_SKIPPED', (s) => { s.checks[0]!.conclusion = 'skipped'; }],
  ['a cancelled check', 'CHECK_FAILED', (s) => { s.checks[0]!.conclusion = 'cancelled'; }],
  ['a moved main', 'MAIN_MOVED', (s) => { s.main.sha = OTHER_SHA; }],
  ['rules without required checks', 'RULES_INCOMPLETE', (s) => { s.rules.requiredChecks = []; }],
  ['rules without pull requests', 'RULES_INCOMPLETE', (s) => { s.rules.requiresPullRequest = false; }],
  ['a prior draft for the issue', 'EXISTING_WORK', (s) => { s.pulls = [{ number: 7, state: 'open', draft: true, headSha: OTHER_SHA, baseRef: 'main', headRef: 'agent/other/1', closes: [ISSUE] }]; }],
  ['a pull request on the same branch', 'EXISTING_WORK', (s) => { s.pulls = [{ number: 7, state: 'open', draft: true, headSha: OTHER_SHA, baseRef: 'main', headRef: `agent/axal-model/${ISSUE}-return-404`, closes: [] }]; }],
  ['a closed issue', 'ISSUE_NOT_OPEN', (s) => { s.issue.state = 'closed'; }],
  ['the state of another issue', 'ISSUE_NOT_OPEN', (s) => { s.issue.number = 1; }],
  ['a claim of somebody else', 'CLAIMED_ELSEWHERE', (s) => { s.claim = { holder: 'S05' }; }],
  ['a red main', 'MAIN_RED', (s) => { s.redMain = { repairPull: null }; }],
  ['a partial read', 'STATE_UNAVAILABLE', (s) => { s.complete = false; }],
  ['another repository', 'STATE_UNAVAILABLE', (s) => { s.repository = 'AxalNetwork/model'; }],
  ['an old read', 'STATE_STALE', (s) => { s.readAt = '2026-12-24T11:00:00.000Z'; }],
  ['a read from the future', 'STATE_STALE', (s) => { s.readAt = '2026-12-24T13:00:00.000Z'; }],
  ['an unreadable time', 'STATE_', (s) => { s.readAt = 'yesterday'; }],
];
for (const [name, code, change] of product) test(`blocked: ${name}`, async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  change(w.state);
  const published = codeOf(await w.publish(bundle, approval));
  assert.ok(published.startsWith(code), published);
  const early = new HandoffWorld();
  change(early.state);
  assert.ok(codeOf(await early.prepare()).startsWith(code));
  assert.deepEqual([w.drafts.created, early.drafts.created], [[], []]);
});

test('changed branch rules or policy need a new packet', async () => {
  for (const change of [(s: ProductState) => { s.rules.requiresMergeQueue = false; }, (s: ProductState) => { s.rules.requiredApprovals = 1; }, (s: ProductState) => { s.rules.requiredChecks.push({ context: 'new gate', appId: APP }); }]) {
    const w = new HandoffWorld();
    const bundle = await w.prepared();
    const approval = w.approve(bundle.packet);
    change(w.state);
    assert.equal(codeOf(await w.publish(bundle, approval)), 'RULES_CHANGED');
  }
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const packet = withDigest({ ...bundle.packet, policyVersion: 'policy-2026.11.0' });
  assert.equal(codeOf(await w.publish({ ...bundle, packet }, w.approve(packet))), 'POLICY_CHANGED');
});

test('approvals: missing, expired, revoked, for another packet, or from the wrong principal', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const reads = w.reads;
  assert.equal(codeOf(await w.publish(bundle, 'dec_0000000000000000')), 'APPROVAL_UNKNOWN');
  const revoked = w.approve(bundle.packet);
  w.world.revoke({ type: 'decision', id: revoked });
  assert.equal(codeOf(await w.publish(bundle, revoked)), 'APPROVAL_REVOKED');
  const old = w.approve(withDigest({ ...bundle.packet, title: 'An earlier version of this title' }));
  assert.equal(codeOf(await w.publish(bundle, old)), 'APPROVAL_STALE');
  assert.equal(codeOf(await w.publish(bundle, old, digestOf('older packet'))), 'REQUEST_MISMATCH');
  const short = w.approve(bundle.packet, { expiresAt: w.world.now(1000) });
  w.world.clock.advance(1000);
  assert.equal(codeOf(await w.publish(bundle, short)), 'APPROVAL_EXPIRED');
  // The agent that prepared the packet cannot publish it, even with a good approval.
  const good = w.approve(bundle.packet);
  assert.throws(() => w.signedFor('agent:writer-1', 'handoff.publish_mock', bundle.packet), /refused/);
  const own = w.signedFor('agent:coordinator-1', 'handoff.prepare', bundle.packet);
  assert.equal(codeOf(await w.desk.publish({ signed: own, bundle })), 'REQUEST_MISMATCH');
  assert.equal(w.reads, reads, 'denied publications do not read product state');
  assert.equal(w.drafts.created.length, 0);
  assert.equal(codeOf(await w.publish(bundle, good)), 'OK');
});

test('preparation checks its scoped authorization before reading product state', async () => {
  const w = new HandoffWorld();
  const draft = w.draft(), bundle = await w.prepared(draft);
  const signed = w.signedFor('agent:coordinator-1', 'handoff.prepare', bundle.packet);
  w.world.revoke({ type: 'grant', id: signed.request.grantId });
  const reads = w.reads;
  assert.equal(codeOf(await w.desk.prepare({ signed, draft, evidence: bundle })), 'GRANT_REVOKED');
  assert.equal(w.reads, reads);
  assert.deepEqual(w.drafts.created, []);
});

test('authority that ends while the product is being read stops the publication', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  w.onRead = () => { w.onRead = () => {}; w.world.revoke({ type: 'decision', id: approval }); };
  assert.equal(codeOf(await w.publish(bundle, approval)), 'APPROVAL_REVOKED');
  const second = new HandoffWorld();
  const other = await second.prepared();
  const good = second.approve(other.packet);
  second.onRead = () => { second.world.revoke({ type: 'grant', id: [...second.grants.values()].at(-1)!.id }); };
  assert.equal(codeOf(await second.publish(other, good)), 'GRANT_REVOKED');
  assert.deepEqual([w.drafts.created, second.drafts.created], [[], []]);
});

test('the caller cannot swap the packet while it is being checked', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  w.onRead = () => { bundle.packet.title = 'Something nobody approved'; bundle.packet.branch = 'main'; };
  assert.equal(codeOf(await w.publish(bundle, approval)), 'OK');
  assert.deepEqual([w.drafts.created[0]?.title, w.drafts.created[0]?.branch], ['Return 404 for an unknown synthetic id', `agent/axal-model/${ISSUE}-return-404`]);
});

test('another packet for the same issue is a duplicate, whatever changed in it', async () => {
  const w = new HandoffWorld();
  const first = await w.prepared();
  assert.equal(codeOf(await w.publish(first, w.approve(first.packet))), 'OK');
  const second = await w.prepared(w.draft({ title: 'Return 404 for an unknown id, second try' }));
  assert.equal(second.packet.id, first.packet.id);
  assert.equal(codeOf(await w.publish(second, w.approve(second.packet))), 'DUPLICATE_HANDOFF');
  assert.equal(w.drafts.created.length, 1);
});

test('receipts must be signed by a runner, passed, recent and about this change', async () => {
  const cases: [string, (w: HandoffWorld, e: ReturnType<HandoffWorld['evidence']>) => void][] = [
    ['PACKET_INVALID', (_, e) => { e.receipts.pop(); }], // the schema asks for two
    ['RECEIPT_MISSING', (w, e) => { e.receipts[1] = w.receipt('test', { id: 'rcp_0000000000000002' }); }],
    ['RECEIPT_NOT_PASSED', (w, e) => { e.receipts[0] = w.receipt('test', { status: 'failed', exitCode: 1, error: { code: 'COMMAND_FAILED', message: 'x', retryable: false } }); }],
    ['RECEIPT_NOT_PASSED', (w, e) => { e.receipts[0] = w.receipt('test', { status: 'skipped', exitCode: null, outputDigest: null, evidenceState: 'unavailable', error: { code: 'SKIPPED', message: 'x', retryable: false } }); }],
    ['RECEIPT_NOT_PASSED', (w, e) => { e.receipts[0] = w.receipt('test', { exitCode: null }); }],
    ['RECEIPT_OTHER_CHANGE', (w, e) => { e.receipts[0] = w.receipt('test', {}, subjectOf('test', { ...PATCH, digest: digestOf('another patch') })); }],
    ['RECEIPT_OTHER_CHANGE', (_, e) => { e.receipts[0]!.subject = { ...subjectOf('test'), claimed: true }; }],
    ['RECEIPT_OTHER_CHANGE', (w, e) => { e.receipts[0] = w.receipt('test', { taskId: 'task_00000000000000ff' }); }],
    ['RECEIPT_FORGED', (w, e) => { e.receipts[0]!.attestation = w.world.sign('agent:writer-1', 'receipt', e.receipts[0]!.record.digest); }],
    ['RECEIPT_FORGED', (w, e) => { e.receipts[0]!.attestation = w.world.sign('tool:test-runner', 'review', e.receipts[0]!.record.digest); }],
    ['RECEIPT_FORGED', (_, e) => { e.receipts[0]!.record = { ...e.receipts[0]!.record, exitCode: 0, outputDigest: digestOf('edited') } as never; }],
    ['RECEIPT_FORGED', (w, e) => { e.receipts[0] = w.receipt('test', { actor: { type: 'agent', id: 'agent:writer-1', profile: null } }, undefined, 'agent:writer-1' as never); }],
    ['RECEIPT_FORGED', (w) => { w.world.revoke({ type: 'principal', id: 'tool:test-runner' }); }],
    ['RECEIPT_STALE', (w, e) => { w.world.clock.advance(25 * HOUR); e.review = w.review(e.receipts[0]!.record); }],
  ];
  for (const [i, [code, change]] of cases.entries()) {
    const w = new HandoffWorld();
    const evidence = w.evidence();
    change(w, evidence);
    assert.equal(codeOf(await w.prepare(w.draft(), evidence)), code, `case ${i}`);
  }
});

test('an exit code alone authorizes nothing: a receipt has to show each named test', async () => {
  const seen = (file: string, name: string, outcome = 'passed', n = 0) => ({ id: testId(file, name, n), outcome });
  const run = (...observed: object[]) => ({ tests: { schemaVersion: 'axal.test-run/1', observed } });
  const [FILE, NAME, SAFE] = ['test/example.test.mjs', 'answers 404', 'test/security.test.mjs'];
  const attempt = async (make: (w: HandoffWorld) => HandoffBundle['receipts']): Promise<string> => { const w = new HandoffWorld(); const receipts = make(w); return codeOf(await w.prepare(w.draft(), { receipts, review: w.review(receipts[0]!.record) })); };
  // Each receipt is signed by the runner, says "succeeded" and has exit code 0.
  const results: [string, Record<string, unknown>][] = [
    ['no list of tests', {}], ['no report', { tests: null }], ['an empty run', run()], ['another test', run(seen(FILE, 'answers 200'))], ['only the file', run(seen(FILE, FILE))], ['the file ended early after the test', run(seen(FILE, NAME), seen(FILE, FILE))],
    ['a skipped test', run(seen(FILE, NAME, 'skipped'))], ['a test left as todo', run(seen(FILE, NAME, 'todo'))], ['one more test that failed', run(seen(FILE, NAME), seen(FILE, 'other', 'failed'))],
    ['the same result twice', run(seen(FILE, NAME), seen(FILE, NAME))], ['two tests of the name', run(seen(FILE, NAME), seen(FILE, NAME, 'passed', 1))],
  ];
  for (const [why, result] of results) assert.equal(await attempt((w) => [w.receipt('test', {}, undefined, undefined, result), w.receipt('security')]), 'RECEIPT_WITHOUT_TESTS', why);
  for (const expected of [null, [], 'all', [{ file: FILE }], [{ file: 'test/elsewhere.test.mjs', name: NAME }]]) assert.equal(await attempt((w) => [w.receipt('test', {}, { ...subjectOf('test'), expected }), w.receipt('security')]), 'RECEIPT_WITHOUT_TESTS', JSON.stringify(expected));
  // A result that the runner did not sign.
  assert.equal(await attempt((w) => { const r = w.receipt('test', {}, undefined, undefined, run()); r.result = resultOf('test'); return [r, w.receipt('security')]; }), 'RECEIPT_WITHOUT_TESTS');
  // The operator names the security tests. A run that expects less than that does not count.
  const less = { ...subjectOf('security'), expected: [{ file: SAFE, name: 'something easy' }] };
  assert.equal(await attempt((w) => [w.receipt('test'), w.receipt('security', {}, less, undefined, run(seen(SAFE, 'something easy')))]), 'RECEIPT_WITHOUT_TESTS');
});

test('all receipts of a packet are about one tree on one base', async () => {
  for (const over of [{ treeDigest: digestOf('another tree') }, { treeDigest: null }, { baseTreeDigest: digestOf('another base') }, { sourceSha: OTHER_SHA }]) {
    const w = new HandoffWorld();
    const receipts = [w.receipt('test', {}, { ...subjectOf('test'), ...over }), w.receipt('security')];
    assert.equal(codeOf(await w.prepare(w.draft(), { receipts, review: w.review(receipts[0]!.record) })), 'RECEIPT_OTHER_CHANGE', JSON.stringify(over));
  }
});

test('the review must accept this change, be signed, and come from another controller', async () => {
  const cases: [string, (w: HandoffWorld, e: HandoffBundle['receipts'][number]['record']) => HandoffBundle['review']][] = [
    ['REVIEW_NOT_INDEPENDENT', (w, r) => w.review(r, {}, 'agent:reviewer-same-controller')],
    ['REVIEW_NOT_ACCEPTED', (w, r) => w.review(r, { verdict: 'rejected' })],
    ['REVIEW_NOT_ACCEPTED', (w, r) => w.review(r, { verdict: 'abstained' })],
    ['REVIEW_OTHER_CHANGE', (w, r) => w.review(r, {}, undefined, digestOf('another patch'))],
    ['REVIEW_FORGED', (w, r) => { const v = w.review(r); return { ...v, attestation: w.world.sign('agent:writer-1', 'review', v.record.digest) }; }],
    ['REVIEW_FORGED', (w, r) => { const v = w.review(r, { verdict: 'rejected' }); return { ...v, record: { ...v.record, verdict: 'accepted' } as never }; }],
    ['REVIEW_NOT_INDEPENDENT', (w, r) => w.review(r, { authorId: 'agent:writer-2' })],
  ];
  for (const [i, [code, make]] of cases.entries()) {
    const w = new HandoffWorld();
    const { receipts } = w.evidence();
    assert.equal(codeOf(await w.prepare(w.draft(), { receipts, review: make(w, receipts[0]!.record) })), code, `case ${i}`);
  }
});

test('the review rests on receipts of this packet, and its author is a writer', async () => {
  const w = new HandoffWorld();
  const { receipts } = w.evidence();
  w.world.clock.advance(1);
  assert.equal(codeOf(await w.prepare(w.draft(), { receipts, review: w.review(w.receipt('test').record) })), 'REVIEW_OTHER_EVIDENCE');

  const approver = w.review(receipts[0]!.record, { authorId: 'human:approver-1' });
  assert.equal(codeOf(await w.prepare(w.draft({ authorId: 'human:approver-1' }), { receipts, review: approver })), 'AUTHOR_NOT_A_WRITER');
});

test('an old review does not count, even with new test runs', async () => {
  const w = new HandoffWorld();
  const review = w.review(w.receipt('test').record);
  w.world.clock.advance(24 * HOUR + 1);
  assert.equal(codeOf(await w.prepare(w.draft(), { receipts: [w.receipt('test'), w.receipt('security')], review })), 'REVIEW_STALE');
});

test('a default branch with the name of our branch is never a target', async () => {
  const w = new HandoffWorld();
  const { packet } = await w.prepared();
  const state = { ...w.state, readAt: w.world.now(), main: { ...w.state.main, branch: packet.branch }, rules: { ...w.state.rules, branch: packet.branch } };
  assert.throws(() => assertAdmissible(packet, state, CONFIG, w.world.clock), { code: 'BRANCH_NOT_ALLOWED' });
});

test('a packet cannot name a protected branch, a closed path or a secret', async () => {
  const file = (path: string, before: string | null = null) => ({ patch: patchOf([{ path, before, after: digestOf('x') }]) });
  const token = `ghp_${'a'.repeat(36)}`;
  const cases: [string, Partial<ReturnType<HandoffWorld['draft']>>][] = [
    ...['main', 'gh-readonly-queue/main/pr-1', 'repair/main-1', 'agent/other/4242-x', `agent/axal-model/${ISSUE}`, `agent/axal-model/1-x`, `agent/axal-model/${ISSUE}-../main`, `agent/axal-model/${ISSUE}-A b`].map((branch): [string, object] => ['BRANCH_NOT_ALLOWED', { branch }]),
    ...['.github/workflows/ci.yml', '.git/config', 'AGENTS.md', 'frontend/CLAUDE.md', 'CHANGELOG.md', '.github/CODEOWNERS',
      '.codex/config.toml', '.agents/rules.md', 'frontend/.mcp.json', 'frontend/.gitattributes', '../outside', '/etc/passwd', 'src/',
    ].map((path): [string, object] => ['PATH_NOT_ALLOWED', file(path)]),
    ['PATH_NOT_ALLOWED', file('cloudflare-worker/sql/migrations/202612010000_1_x.sql', digestOf('applied'))],
    ['PACKET_UNSAFE', { summary: `The key is ${token} here.` }], ['PACKET_INVALID', { title: 'two\nlines' }], ['PACKET_INVALID', { rollback: '' }], ['PACKET_INVALID', { patch: { ...PATCH, files: [] } }],
    ['PACKET_EXPIRED', { ttlMs: 25 * HOUR }], ['PACKET_INVALID', { patch: patchOf([{ path: 'a.ts', before: digestOf(1), after: digestOf(1) }]) }], ['MAIN_MOVED', { base: { branch: 'release', sha: SOURCE_SHA } }],
  ];
  for (const [code, over] of cases) {
    const w = new HandoffWorld();
    assert.equal(codeOf(await w.prepare(w.draft(over))), code, JSON.stringify(over).slice(0, 120));
  }
  const w = new HandoffWorld();
  const added = file('cloudflare-worker/sql/migrations/202612240000_4242_x.sql');
  assert.equal(codeOf(await w.prepare(w.draft(added), w.evidence(added.patch))), 'OK');
});

test('an edited, malformed or expired packet is refused at publication', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  const edited = (over: object): HandoffBundle => ({ ...bundle, packet: { ...bundle.packet, ...over } as HandoffPacket });
  assert.equal(codeOf(await w.publish(edited({ title: 'Another title' }), approval)), 'PACKET_CHANGED');
  assert.equal(codeOf(await w.publish(edited({ merge: true }), approval)), 'PACKET_INVALID');
  // Correct digests do not help when the content contradicts itself or belongs elsewhere.
  const sealed = (over: Partial<HandoffPacket>): HandoffBundle => { const packet = { ...bundle.packet, ...over }; return { ...bundle, packet: withDigest({ ...packet, id: packetIdOf(packet) }) as HandoffPacket }; };
  const [file] = PATCH.files;
  assert.ok(file);
  const attempt = async (b: HandoffBundle): Promise<string> => codeOf(await w.publish(b, w.approve(b.packet)));
  assert.equal(codeOf(await w.desk.publish({ signed: w.signedFor('system:publisher-1', 'handoff.publish_mock', bundle.packet), bundle: sealed({ repository: 'AxalNetwork/model' }) })), 'REPOSITORY_NOT_ALLOWED');
  assert.equal(await attempt(sealed({ sourceSha: OTHER_SHA })), 'PACKET_CHANGED');
  assert.equal(await attempt(sealed({ patch: { ...PATCH, files: [file, { ...file, path: file.path.toUpperCase() }] } })), 'PACKET_INVALID');
  assert.equal(codeOf(await w.publish({ ...bundle, receipts: [...bundle.receipts].reverse() }, approval)), 'RECEIPT_MISSING');
  assert.equal(codeOf(await w.desk.publish({ signed: null, bundle: null } as never)), 'STATE_UNAVAILABLE');
  w.world.clock.advance(12 * HOUR);
  assert.equal(codeOf(await w.publish(bundle, approval)), 'PACKET_EXPIRED');
  assert.equal(w.drafts.created.length, 0);
});

test('while main is red, exactly one repair is possible', async () => {
  const repair = { purpose: 'main_repair' as const };
  const w = new HandoffWorld();
  assert.equal(codeOf(await w.prepare(w.draft(repair))), 'MAIN_NOT_RED');
  w.state.redMain = { repairPull: null };
  w.state.checks[0]!.conclusion = 'failure';
  assert.equal(codeOf(await w.prepare()), 'MAIN_RED');
  assert.equal(codeOf(await w.prepare(w.draft(repair))), 'OK');
  w.state.redMain = { repairPull: 12 };
  assert.equal(codeOf(await w.prepare(w.draft(repair))), 'REPAIR_EXISTS');
  w.state.redMain = { repairPull: null };
  w.state.pulls = [{ number: 12, state: 'open', draft: false, headSha: OTHER_SHA, baseRef: 'main', headRef: 'repair/main-abc', closes: [] }];
  assert.equal(codeOf(await w.prepare(w.draft(repair))), 'REPAIR_EXISTS');
});

test('an unclear answer is settled by looking, never by sending again', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  w.drafts.failure = 'lost';
  assert.equal(codeOf(await w.publish(bundle, approval)), 'PUBLISHER_FAILED');
  w.drafts.failure = 'none';
  assert.equal(codeOf(await w.publish(bundle, approval)), 'RECONCILIATION_REQUIRED');
  const settled = await w.desk.reconcile(ISSUE);
  assert.ok(settled.state === 'done');
  assert.deepEqual(await w.publish(bundle, approval), { ok: true, draftId: settled.draftId, replayed: true });
  assert.equal(w.drafts.created.length, 1);

  const refused = new HandoffWorld();
  const other = await refused.prepared();
  const good = refused.approve(other.packet);
  refused.drafts.failure = 'refused';
  assert.equal(codeOf(await refused.publish(other, good)), 'PUBLISHER_FAILED');
  assert.deepEqual(await refused.desk.reconcile(ISSUE), { state: 'not_created' });
  assert.deepEqual(await refused.desk.reconcile(ISSUE), { state: 'nothing_open' });
  refused.drafts.failure = 'none';
  assert.equal(codeOf(await refused.publish(other, good)), 'OK');
});

test('a publisher response without a usable draft identifier keeps the claim unresolved', async (t) => {
  const w = new HandoffWorld();
  const bundle = await w.prepared(), approval = w.approve(bundle.packet);
  const send = t.mock.method(w.drafts, 'createDraft', async () => ({ draftId: '' }));
  t.mock.method(w.drafts, 'find', async () => ({ draftId: '' }));
  assert.equal(codeOf(await w.publish(bundle, approval)), 'PUBLISHER_FAILED');
  assert.deepEqual(await w.desk.reconcile(ISSUE), { state: 'unknown' });
  assert.equal(codeOf(await w.publish(bundle, approval)), 'RECONCILIATION_REQUIRED');
  assert.equal(send.mock.callCount(), 1);
});

test('after a crash in the middle, the same packet waits for reconciliation', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared();
  const approval = w.approve(bundle.packet);
  let release = (): void => {};
  w.drafts.before = () => new Promise<void>((r) => { release = r; });
  const pending = w.publish(bundle, approval);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await w.desk.reconcile(ISSUE), { state: 'unknown' }, 'its own request is still on its way');
  // A second desk over the same database stands for the restarted process.
  const restarted = new HandoffDesk({ db: w.world.db, clock: w.world.clock, engine: w.world.engine, config: CONFIG, reader: { read: async () => ({ ...w.state, readAt: w.world.now() }) }, drafts: w.drafts });
  const signed = w.signedFor('system:publisher-1', 'handoff.publish_mock', bundle.packet, { decisionId: approval, subjectId: bundle.packet.id, subjectDigest: bundle.packet.digest });
  assert.equal(codeOf(await restarted.publish({ signed, bundle })), 'HANDOFF_IN_FLIGHT');
  release();
  assert.equal(codeOf(await pending), 'OK');
});

test('required checks match by name, app and commit, and the newest run decides', () => {
  const rules = { ...new HandoffWorld().state.rules, requiredChecks: [{ context: 'scan', appId: null }] };
  const run = (over: object = {}) => ({ name: 'scan', appId: APP, headSha: SOURCE_SHA, status: 'completed' as const, conclusion: 'success', checkId: 1, ...over });
  const state = (checks: ReturnType<typeof run>[], fallback: number | null = APP): string | undefined => requiredChecks(rules, checks, SOURCE_SHA, fallback)[0]?.state;
  assert.equal(state([run()]), 'satisfied');
  assert.equal(state([run()], null), 'wrong_app', 'a rule without an app trusts nobody unless the operator names one');
  assert.equal(state([run({ checkId: 5, conclusion: 'failure' }), run({ checkId: 9 })]), 'satisfied');
  assert.equal(state([run({ checkId: 9, conclusion: 'failure' }), run({ checkId: 5 })]), 'failed');
  assert.equal(state([run(), run({ conclusion: 'failure' })]), 'failed', 'without an order the worst counts');
  assert.equal(state([run({ name: 'Scan' })]), 'missing');
});

test('each release stage needs its own evidence', async () => {
  const w = new HandoffWorld();
  const { packet } = await w.prepared();
  const head = 'c'.repeat(40);
  w.state.readAt = w.world.now();
  w.state.pulls = [{ number: 9, state: 'open', draft: true, headSha: head, baseRef: 'main', headRef: packet.branch, closes: [ISSUE] }];
  const report = (over: Partial<Parameters<typeof stageReport>[0]> = {}) => stageReport({ packet, draft: { number: 9, headSha: head }, state: w.state, evidence: [], config: CONFIG, clock: w.world.clock, ...over });
  assert.deepEqual(report().map((s) => [s.stage, s.state]), [['pr_head', 'not_satisfied'], ['integration_candidate', 'unavailable'], ['admission', 'unavailable'], ['migration', 'not_required'], ['publication', 'unavailable'], ['worker_receipt', 'unavailable'], ['pages_receipt', 'unavailable']]);
  w.state.checks = w.state.checks.map((c) => ({ ...c, headSha: head }));
  // Everything green on the head changes the first line only.
  assert.deepEqual(report().map((s) => s.state), ['satisfied', 'unavailable', 'unavailable', 'not_required', 'unavailable', 'unavailable', 'unavailable']);
  const deployed = report({ evidence: [{ stage: 'worker_receipt', sha: OTHER_SHA, result: 'success' }] });
  assert.deepEqual(deployed.slice(5).map((s) => [s.state, s.sha]), [['satisfied', OTHER_SHA], ['unavailable', null]], 'one host says nothing about the other');
  const moved = report({ draft: { number: 9, headSha: OTHER_SHA } })[0];
  assert.equal(moved?.state, 'not_satisfied');
  assert.match(moved?.reason ?? '', /HEAD_MISMATCH/);
  assert.equal(report({ state: { ...w.state, rules: { ...w.state.rules, requiresMergeQueue: false } } })[1]?.state, 'not_required', 'the live rules decide about the queue');
  assert.equal(report({ evidence: [{ stage: 'admission', sha: head, result: 'success' }, { stage: 'admission', sha: head, result: 'failure' }] })[2]?.state, 'unavailable');
});

test('the text of a draft cannot mention people, close other issues or hide anything', async () => {
  const w = new HandoffWorld();
  const { packet } = await w.prepared(w.draft({ summary: 'Thanks @octocat. Fixes #1 and closes https://github.com/x/y/issues/2 <!-- hidden --> <img src=x>' }));
  const body = renderBody(packet);
  assert.doesNotMatch(body, /@octocat|<!--|<img|fixes #1|closes https/i);
  assert.deepEqual(body.match(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*#\d+/gi), [`Closes #${ISSUE}`]);
  assert.match(body, /A person must still review and land this draft/);
});

test('there is no way to merge, queue, push to main, deploy or dispatch', () => {
  const names = (value: object): string[] => [...Object.getOwnPropertyNames(Object.getPrototypeOf(value) as object), ...Object.keys(value)];
  const w = new HandoffWorld();
  assert.deepEqual(names(w.desk).filter((n) => n !== 'constructor').sort(), ['prepare', 'publish', 'reconcile', 'rules']);
  assert.deepEqual(Object.getOwnPropertyNames(MockDrafts.prototype).filter((n) => n !== 'constructor').sort(), ['createDraft', 'find']);
  assert.deepEqual(Object.keys(handoff).filter((n) => /merge|queue|push|deploy|dispatch|ready|release/i.test(n)), []);
  for (const id of ['product.merge', 'product.push', 'product.queue', 'product.deploy', 'product.workflow.dispatch', 'production.migrate']) assert.ok(w.world.engine.policy.isForbidden(id), id);
  // The module has no client of any kind: no network, no process, no Git.
  const folder = new URL('./', import.meta.url);
  for (const file of readdirSync(folder).filter((f) => f.endsWith('.ts') && f !== 'handoff.test.ts')) {
    assert.doesNotMatch(readFileSync(new URL(file, folder), 'utf8'), /\bfetch\(|node:(?:https?|net|tls|child_process|dgram)|api\.github\.com|\bgh api\b/, file);
  }
  assert.equal(TASK_ID, w.draft().taskId);
});

test('the files a person sees are the files that were tested', async () => {
  const w = new HandoffWorld();
  const harmless = patchOf([{ path: 'README.txt', before: digestOf('a'), after: digestOf('b') }]);
  const workflow = patchOf([{ path: '.github/workflows/deploy.yml', before: null, after: digestOf('x') }]);
  assert.equal(codeOf(await w.prepare(w.draft({ patch: { ...harmless, digest: workflow.digest } }), w.evidence(workflow))), 'PACKET_CHANGED');
  const [file] = PATCH.files;
  assert.ok(file);
  for (const change of [{ after: digestOf('other') }, { executable: true }, { before: null }]) assert.equal(codeOf(await w.prepare(w.draft({ patch: { ...PATCH, files: [{ ...file, ...change }] } }))), 'PACKET_CHANGED');
  assert.equal(codeOf(await w.prepare(w.draft({ patch: { ...PATCH, baseTreeDigest: digestOf('other') } }))), 'PACKET_CHANGED');
});

test('what a receipt proves comes from the signed run, not from its sender', async () => {
  const attempt = async (make: (w: HandoffWorld) => HandoffBundle['receipts'], patch = PATCH): Promise<string> => { const w = new HandoffWorld(); const receipts = make(w); return codeOf(await w.prepare(w.draft({ patch }), { receipts, review: w.review(receipts[0]!.record, {}, undefined, patch.digest) })); };
  const labelled = (r: HandoffBundle['receipts'][number]): HandoffBundle['receipts'][number] => ({ ...r, type: 'security', name: 'secret scan' }) as never;
  const mixed = { ...subjectOf('security'), files: ['test/security.test.mjs', 'test/example.test.mjs'] };
  assert.equal(await attempt((w) => { const r = w.receipt('test'); return [r, labelled(r)]; }), 'RECEIPT_MISSING', 'one run twice');
  assert.equal(await attempt((w) => [w.receipt('test'), labelled(w.receipt('test', { id: 'rcp_0000000000000002' }))]), 'RECEIPT_MISSING', 'a test run with another label');
  assert.equal(await attempt((w) => { const r = w.receipt('security'); return [w.receipt('test'), r, r]; }), 'RECEIPT_MISSING', 'a receipt listed twice');
  assert.equal(await attempt((w) => [w.receipt('test'), w.receipt('security', {}, mixed)]), 'RECEIPT_MISSING', 'security tests mixed with others');
  assert.equal(await attempt((w) => [w.receipt('test', {}, { ...subjectOf('test'), commandId: 'node.check' }), w.receipt('security')]), 'RECEIPT_MISSING', 'a syntax check is no test');
  const edited = patchOf([{ path: 'test/security.test.mjs', before: digestOf('a'), after: digestOf('b') }]);
  assert.equal(await attempt((w) => w.evidence(edited).receipts, edited), 'RECEIPT_MISSING', 'the change edits the security test itself');
});

test('neither the title nor the text can close an issue or mention a person', async () => {
  const w = new HandoffWorld();
  const text = 'Closes #1, thanks @octocat. It fixes GH-7, resolves owner/name#8 and closes [x](https://github.com/a/b/issues/3)';
  const bundle = await w.prepared(w.draft({ title: `Keep <T> here. ${text}`, summary: text }));
  assert.equal(codeOf(await w.publish(bundle, w.approve(bundle.packet))), 'OK');
  const [draft] = w.drafts.created;
  assert.ok(draft);
  assert.ok(draft.title.includes('<T>'));
  for (const shown of [draft.title, draft.body]) {
    assert.doesNotMatch(shown.replace(`Closes #${ISSUE}`, ''), /#\d|GH-\d|@[a-z]|(?:close|fixe|resolve)s (?:#|\[|GH-|owner)/i);
  }
});

test('a title stays as it was approved, and an entity cannot hide a mention or a closed issue', async () => {
  const w = new HandoffWorld();
  const bundle = await w.prepared(w.draft({ title: 'Print &lt; instead of < in the feed', summary: 'Thanks &#x40;octocat. Fixes &#x23;1 &commat;octocat' }));
  assert.ok((await w.publish(bundle, w.approve(bundle.packet))).ok);
  assert.equal(w.drafts.created[0]!.title, bundle.packet.title);
  assert.match(renderBody(bundle.packet), /Thanks &amp;#x40;octocat\. Fixes &amp;#x23;1 &amp;commat;octocat/);
});

test('our own repair of main is the one allowed repair, until its pull request is seen closed', async () => {
  const w = new HandoffWorld(), number = ISSUE + 1;
  w.state.redMain = { repairPull: null };
  const one = await w.prepared(w.draft({ purpose: 'main_repair' }));
  const patch = patchOf([{ path: 'cloudflare-worker/src/other.ts', before: digestOf('a'), after: digestOf('b') }]);
  const second = async (): Promise<string> => { w.state.issue = { number, state: 'open' }; return codeOf(await w.prepare(w.draft({ purpose: 'main_repair', issue: number, branch: `agent/axal-model/${number}-second-repair`, patch }), w.evidence(patch))); };
  const later = (state: 'open' | 'closed') => { w.world.clock.advance(CONFIG.maxStateAgeMs + 1000); w.state.readAt = nowUtc(w.world.clock); w.state.pulls = [{ number: 9, state, draft: true, headSha: OTHER_SHA, baseRef: 'main', headRef: one.packet.branch, closes: [ISSUE] }]; };
  w.drafts.failure = 'lost';
  assert.equal(codeOf(await w.publish(one, w.approve(one.packet))), 'PUBLISHER_FAILED');
  assert.equal(await second(), 'REPAIR_EXISTS', 'nobody knows yet whether the first draft exists');
  assert.equal((await w.desk.reconcile(ISSUE)).state, 'done');
  assert.equal(await second(), 'REPAIR_EXISTS', 'the product state may be too old to show the draft');
  later('open');
  assert.equal(await second(), 'REPAIR_EXISTS');
  later('closed');
  assert.equal(await second(), 'OK');
});

test('when the runs of a check have no order, the worst one decides', () => {
  const rules = { branch: 'main', requiredChecks: [{ context: 'scan', appId: APP }], requiresPullRequest: true, requiredApprovals: 0, requiresMergeQueue: true, strictUpToDate: false };
  const run = (conclusion: string, checkId?: number) => ({ name: 'scan', appId: APP, headSha: OTHER_SHA, status: 'completed' as const, conclusion, ...(checkId ? { checkId } : {}) });
  const state = (...runs: ReturnType<typeof run>[]) => requiredChecks(rules, runs, OTHER_SHA, null)[0]!.state;
  assert.deepEqual([state(run('success', 5), run('failure')), state(run('success', 5), run('failure', 4)), state(run('success'))], ['failed', 'satisfied', 'satisfied']);
});
