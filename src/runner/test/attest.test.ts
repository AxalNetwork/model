/** The canonical patch, the signed replay of it, and its use by the handoff (#17, #18, #19). Every record is synthetic. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { deriveId, digestOf, nowUtc, seal, toUtc, type Sha256Digest } from '#shared';
import { packetIdOf, patchDigestOf } from '../../github/handoff/index.ts';
import { CONFIG, HandoffWorld, ISSUE, subjectOf } from '../../github/handoff/testing.ts';
import { POLICY, PROJECT, TASK_ID, World, signerOf } from '../../../security/testing.ts';
import { FILES, FIXED, SandboxWorld, sandboxSkip, snapshot } from '../../sandbox/testing.ts';
import { handoffReview, hiddenCommitment, reviewChange, type HiddenSuite, type JudgedChange, type Party } from '../../review/index.ts';
import {
  ReplayChallenges, attestJudgement, attestReplay, changeDigest, contentDigest, diffTrees, executionSubject, gitTreeId, judgeSubject, loadJudgePlan, newSigner, overlay, patchManifestOf, readCommit, replayIssues, runTrial, signBody, treeDigest, treeOf, verifyReplay,
  type BaseCommit, type ChangeSet, type ReplayExpectation, type ReplayReceipt, type ReplayRefusal, type ReplaySubject, type Tree, type TrialCase,
} from '../index.ts';
import { changeOf, fast, processBackend, tenant } from './support.ts';

const FILE = 'src/routes/invoices.ts';
const codeOf = (f: () => unknown): string => { try { f(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const commitOf = (tree: string, parents: string[] = []): Buffer => Buffer.from(`tree ${tree}\n${parents.map((p) => `parent ${p}\n`).join('')}author Synthetic <synthetic@example.invalid> 1766577600 +0000\ncommitter Synthetic <synthetic@example.invalid> 1766577600 +0000\n\nsynthetic\n`);
const baseOf = (tree: Tree, executable: readonly string[] = []): BaseCommit => {
  const files = [...tree].map(([path, text]) => ({ path, content: Buffer.from(text), executable: executable.includes(path) }));
  return { files, commit: commitOf(gitTreeId(files)) };
};
const c = fast(tenant, { neighborTests: null });
const base = baseOf(c.base);
const patch = patchManifestOf(base, tenant.solution);

test('tree and commit ids are the ones that Git computes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-git-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const env = { PATH: process.env['PATH'] ?? '', HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'S', GIT_AUTHOR_EMAIL: 's@example.invalid', GIT_COMMITTER_NAME: 'S', GIT_COMMITTER_EMAIL: 's@example.invalid', GIT_AUTHOR_DATE: '1766577600 +0000', GIT_COMMITTER_DATE: '1766577600 +0000' };
  const git = (...args: string[]): Buffer => execFileSync('git', args, { cwd: dir, env });
  // `a.b` sorts before the folder `a`, and `a0` after it. That is where a plain sort goes wrong.
  const files = { 'a/x': '1', 'a.b': '2', a0: '3', 'z/é.txt': 'ü', 'z/deep/run.sh': '#!/bin/sh\n' };
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  chmodSync(join(dir, 'z/deep/run.sh'), 0o755);
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'one');
  const mine = baseOf(treeOf(Object.entries(files)), ['z/deep/run.sh']);
  assert.equal(gitTreeId(mine.files), git('rev-parse', 'HEAD^{tree}').toString().trim());
  const raw = git('cat-file', 'commit', 'HEAD');
  const read = readCommit(raw);
  assert.deepEqual([read.sha, read.parents], [git('rev-parse', 'HEAD').toString().trim(), []]);
  git('commit', '-q', '--allow-empty', '-m', 'two');
  assert.deepEqual(readCommit(git('cat-file', 'commit', 'HEAD')).parents, [read.sha]);
});

test('the manifest is derived from the base commit: sorted paths, both digests, and the executable flag', () => {
  const tree = treeOf([['b.txt', 'b'], ['a.sh', 'a'], ['gone.sh', 'x'], ['same', 's']]);
  const from = baseOf(tree, ['a.sh', 'gone.sh']);
  const change = diffTrees(tree, treeOf([['b.txt', 'B'], ['a.sh', 'A'], ['new/n', 'n'], ['same', 's']]));
  const shuffled: ChangeSet = { ...change, changes: [...change.changes].reverse() };
  const p = patchManifestOf(from, shuffled);
  assert.deepEqual(p.manifest.files, [
    { path: 'a.sh', before: contentDigest('a'), after: contentDigest('A'), executable: true }, { path: 'b.txt', before: contentDigest('b'), after: contentDigest('B'), executable: false },
    { path: 'gone.sh', before: contentDigest('x'), after: null, executable: false }, { path: 'new/n', before: null, after: contentDigest('n'), executable: false },
  ]);
  assert.deepEqual([p.digest, p.manifest.sourceSha], [patchManifestOf(from, change).digest, readCommit(from.commit).sha]);
  assert.equal(p.digest, patchDigestOf(p.base.sha, p.manifest), 'the handoff computes the same digest');
  assert.notEqual(p.digest, patchManifestOf(baseOf(tree, ['gone.sh']), change).digest, 'another file mode is another patch');
});

test('a wrong base, an ambiguous path or another commit makes no manifest', () => {
  const change = tenant.solution;
  const other = baseOf(overlay(c.base, treeOf([['extra', 'x']])));
  const at = (path: string): ChangeSet => ({ ...change, changes: [{ path, before: null, after: 'x' }] });
  const cases: [string, () => unknown, string][] = [
    ['files of another commit', () => patchManifestOf({ files: base.files, commit: other.commit }, change), 'BASE_MISMATCH'],
    ['one file left out', () => patchManifestOf({ files: base.files.slice(1), commit: base.commit }, change), 'BASE_MISMATCH'],
    ['a change for another base', () => patchManifestOf(other, change), 'STALE_BASE'],
    ['a file listed twice', () => patchManifestOf({ files: [...base.files, base.files[0]!], commit: base.commit }, change), 'PATH_INVALID'],
    ['names that differ in case', () => patchManifestOf(base, at(FILE.toUpperCase())), 'PATH_INVALID'],
    ['a file inside a file', () => patchManifestOf(base, at(`${FILE}/x`)), 'PATH_INVALID'],
    ['a way out', () => patchManifestOf(base, at('../x')), 'PATH_INVALID'],
    ['the Git folder', () => patchManifestOf(base, at('.git/config')), 'PATH_INVALID'],
    ['one path twice', () => patchManifestOf(base, { ...change, changes: [...change.changes, ...change.changes] }), 'PATH_INVALID'],
    ['bytes that are not text', () => { const files = [{ path: 'x', content: Buffer.from([255]), executable: false }]; return patchManifestOf({ files, commit: commitOf(gitTreeId(files)) }, at('y')); }, 'UNSUPPORTED_FILE'],
    ['something else than a commit', () => patchManifestOf({ ...base, commit: Buffer.from('blob') }, change), 'COMMIT_INVALID'],
    ['a candidate with another tree', () => patchManifestOf(base, change, commitOf(patch.base.tree, [patch.base.sha])), 'CANDIDATE_MISMATCH'],
    ['a candidate on another base', () => patchManifestOf(base, change, commitOf(patch.candidate.tree, ['1'.repeat(40)])), 'CANDIDATE_MISMATCH'],
    ['a merge as candidate', () => patchManifestOf(base, change, commitOf(patch.candidate.tree, [patch.base.sha, '1'.repeat(40)])), 'CANDIDATE_MISMATCH'],
  ];
  assert.deepEqual(cases.map(([name, f]) => [name, codeOf(f)]), cases.map(([name, , code]) => [name, code]));
  const commit = commitOf(patch.candidate.tree, [patch.base.sha]);
  const p = patchManifestOf(base, change, commit);
  assert.deepEqual([p.candidate.sha, p.digest], [readCommit(commit).sha, patch.digest]);
});

test('the sandbox names the same files with the same digests', { skip: await sandboxSkip() }, async () => {
  const w = await SandboxWorld.isolated();
  const id = await w.opened({}, snapshot());
  assert.ok((await w.write(id, 'src/add.mjs', FIXED, FILES['src/add.mjs'] ?? '')).ok);
  const theirs = w.executor.patch(id).manifest;
  const tree = treeOf(Object.entries(FILES));
  const ours = patchManifestOf(baseOf(tree), diffTrees(tree, overlay(tree, treeOf([['src/add.mjs', FIXED]])))).manifest;
  assert.deepEqual({ ...ours, sourceSha: '' }, { ...theirs, sourceSha: '' });
  await w.executor.destroy(id);
});

const world = new World();
const { clock } = world;
const nonces = (): (() => string) => { let n = 0; return () => `synthetic-nonce-${String(++n).padStart(8, '0')}`; };
const challenges = new ReplayChallenges({ clock, nonce: nonces() });
const approve = (q: TrialCase, change: ChangeSet) => ({ approvedSubjects: new Set([executionSubject(q.base, q.oracle, change)]), probe: null, authorizer: null });
async function replayed(change: ChangeSet = tenant.solution, q: TrialCase = c, challenge = challenges.issue(patchManifestOf(base, change).digest)) {
  return attestReplay({ case: q, base, change, challenge, project: PROJECT, taskId: TASK_ID, policyVersion: POLICY }, { backend: processBackend, policy: approve(q, change), clock, signer: signerOf('tool:test-runner') });
}
const good = await replayed();
const want = (over: Partial<ReplayExpectation> = {}): ReplayExpectation => ({ case: c, patch, change: changeDigest(tenant.solution), policyVersion: POLICY, challenge: good.receipt.subject.challenge, now: nowUtc(clock), isolation: ['none'], ...over });
const by = { engine: world.engine, authorId: 'agent:writer-1', taskId: TASK_ID };
/** What a trusted runner would have signed about this subject. */
const signed = (edit: (s: ReplaySubject) => void, record: object = {}, who: 'tool:test-runner' | 'agent:writer-1' = 'tool:test-runner'): ReplayReceipt => {
  const subject = structuredClone(good.receipt.subject);
  edit(subject);
  const { digest: _digest, schemaVersion: _version, ...body } = good.receipt.record;
  const sealed = seal<'OperationReceipt'>({ ...body, inputDigest: digestOf(subject), outputDigest: subject.trial, ...record } as never);
  return { subject, record: sealed, attestation: world.sign(who, 'receipt', sealed.digest) };
};

test('a fresh replay of a repair is a receipt that names change, candidate, commands and assertions', () => {
  const { subject: s, record } = good.receipt;
  assert.deepEqual(verifyReplay(good.receipt, want(), by), []);
  assert.deepEqual([s.patchDigest, s.base, s.candidate, record.sourceSha], [patch.digest, patch.base, patch.candidate, patch.base.sha]);
  assert.deepEqual(s.expected, [{ name: 'another tenant gets 404 and no content', before: 'failed', after: 'passed' }, { name: 'the owner reads the invoice', before: 'any', after: 'passed' }]);
  assert.deepEqual(s.observed.before.map((r) => [r.name, r.outcome]).sort(), [['another tenant gets 404 and no content', 'failed'], ['the owner reads the invoice', 'passed']]);
  assert.ok(s.observed.after.every((r) => r.outcome === 'passed'));
});

test('a signed subject that differs in one point is refused for that point', () => {
  const x = digestOf('other');
  const oracle = (s: ReplaySubject, phase: 'before' | 'after') => s.steps.find((y) => y.phase === phase && y.name === 'oracle')!;
  const recount = (s: ReplaySubject, phase: 'before' | 'after'): void => {
    const rows = s.observed[phase];
    Object.assign(oracle(s, phase), { assertions: digestOf(rows.map(({ id, outcome }) => ({ id, outcome }))), passed: rows.filter((r) => r.outcome === 'passed').length, failed: rows.filter((r) => r.outcome === 'failed').length });
  };
  const cases: [string, (s: ReplaySubject) => void, ReplayRefusal[]][] = [
    ['another patch', (s) => { s.patchDigest = x; }, ['REPLAY_OTHER_PATCH']],
    ['another change', (s) => { s.change = x; }, ['REPLAY_OTHER_PATCH']],
    ['another base commit', (s) => { s.base.sha = '1'.repeat(40); }, ['REPLAY_OTHER_BASE']],
    ['another candidate tree', (s) => { s.candidate.tree = '1'.repeat(40); }, ['REPLAY_OTHER_CANDIDATE']],
    ['a candidate commit nobody asked for', (s) => { s.candidate.sha = '1'.repeat(40); }, ['REPLAY_OTHER_CANDIDATE']],
    ['another judge', (s) => { s.plan = x; }, ['REPLAY_OTHER_PLAN']],
    ['fewer expected assertions', (s) => { s.expected.pop(); }, ['REPLAY_OTHER_PLAN']],
    ['another policy', (s) => { s.policyVersion = 'policy-2020.01.0'; }, ['REPLAY_OTHER_POLICY']],
    ['another harness', (s) => { s.runner = x; }, ['REPLAY_OTHER_RUNNER']],
    ['an old challenge', (s) => { s.challenge = 'chl_from-last-week'; }, ['REPLAY_CHALLENGE_UNKNOWN']],
    ['no isolation where it is needed', (s) => { s.isolation = 'namespace'; }, ['REPLAY_NOT_ISOLATED']],
    ['an earlier run', (s) => { s.startedAt = s.finishedAt = toUtc(clock.nowMs() - 7_200_000); }, ['REPLAY_STALE']],
    ['a run in the future', (s) => { s.finishedAt = toUtc(clock.nowMs() + 60_000); }, ['REPLAY_STALE']],
    ['an expired receipt', (s) => { s.expiresAt = nowUtc(clock); }, ['REPLAY_STALE']],
    ['times that are no times', (s) => { s.finishedAt = 'soon'; }, ['REPLAY_STALE']],
    ['another verdict', (s) => { s.verdict = 'incomplete'; }, ['REPLAY_NOT_PASSED']],
    ['a step left out', (s) => { s.steps.pop(); }, ['REPLAY_INCOMPLETE', 'REPLAY_ASSERTIONS_DIFFER']],
    ['a step that did not finish', (s) => { oracle(s, 'after').status = 'timeout'; }, ['REPLAY_INCOMPLETE']],
    ['a step that failed', (s) => { oracle(s, 'after').exitCode = 1; }, ['REPLAY_NOT_PASSED']],
    ['a green exit before the change', (s) => { oracle(s, 'before').exitCode = 0; }, ['REPLAY_NOT_PASSED']],
    ['another command after the change', (s) => { oracle(s, 'after').command = x; }, ['REPLAY_INCOMPLETE']],
    ['no assertion at all', (s) => { s.observed.after = []; recount(s, 'after'); }, ['REPLAY_INCOMPLETE', 'REPLAY_ASSERTIONS_DIFFER']],
    ['an expected assertion left out', (s) => { s.observed.after.pop(); recount(s, 'after'); }, ['REPLAY_ASSERTIONS_DIFFER']],
    ['a failed assertion', (s) => { s.observed.after[0]!.outcome = 'failed'; recount(s, 'after'); }, ['REPLAY_NOT_PASSED', 'REPLAY_ASSERTIONS_DIFFER']],
    ['a skipped assertion', (s) => { s.observed.after[0]!.outcome = 'skipped'; recount(s, 'after'); }, ['REPLAY_ASSERTIONS_DIFFER']],
    ['the defect was not there before', (s) => { for (const r of s.observed.before) r.outcome = 'passed'; recount(s, 'before'); }, ['REPLAY_NOT_PASSED', 'REPLAY_ASSERTIONS_DIFFER']],
    ['a test of another file under this name', (s) => { s.observed.after[0]!.file = 'test/other.test.ts'; }, ['REPLAY_ASSERTIONS_DIFFER']],
    ['one assertion twice', (s) => { s.observed.after.push({ ...s.observed.after[0]! }); recount(s, 'after'); }, ['REPLAY_ASSERTIONS_DIFFER']],
    ['another assertion twice', (s) => { const row = { ...s.observed.after[0]!, id: 'asrt_other', name: 'other' }; s.observed.after.push(row, { ...row }); recount(s, 'after'); }, ['REPLAY_ASSERTIONS_DIFFER']],
    ['another assertion skipped', (s) => { s.observed.after.push({ ...s.observed.after[0]!, id: 'asrt_other', name: 'other', outcome: 'skipped' }); recount(s, 'after'); }, ['REPLAY_ASSERTIONS_DIFFER']],
    ['rows that the step did not count', (s) => { s.observed.after[0]!.outcome = 'failed'; }, ['REPLAY_ASSERTIONS_DIFFER']],
    ['a field too many', (s) => { Object.assign(s, { note: 'trust me' }); }, ['REPLAY_INVALID']],
    ['a field too few', (s) => { delete (s as Partial<ReplaySubject>).challenge; }, ['REPLAY_INVALID']],
  ];
  for (const [name, edit, codes] of cases) {
    const isolation = name.startsWith('no isolation') ? { isolation: ['external'] as const } : {};
    assert.deepEqual(verifyReplay(signed(edit), want(isolation), by).sort(), [...codes].sort(), name);
  }
  assert.deepEqual(verifyReplay(signed(() => {}), want(), by), [], 'the unedited subject passes the same way');
  assert.deepEqual(replayIssues(null, want()), ['REPLAY_INVALID']);
  assert.deepEqual(replayIssues(good.receipt.subject, want({ patch: { ...patch, candidate: { ...patch.candidate, sha: '2'.repeat(40) } } })), ['REPLAY_OTHER_CANDIDATE'], 'a verifier that knows the commit needs a replay of that commit');
});

test('only a live test runner that is not the author can sign, for this record and no other', () => {
  const r = good.receipt;
  assert.deepEqual(verifyReplay({ ...r, attestation: world.sign('tool:test-runner', 'receipt', digestOf('other')) }, want(), by), ['REPLAY_FORGED']);
  assert.deepEqual(verifyReplay({ ...r, attestation: world.sign('tool:test-runner', 'review', r.record.digest) }, want(), by), ['REPLAY_FORGED'], 'a signature for another purpose');
  assert.deepEqual(verifyReplay({ ...r, attestation: world.sign('agent:writer-1', 'receipt', r.record.digest) }, want(), by), ['REPLAY_FORGED']);
  assert.deepEqual(verifyReplay({ ...r, subject: { ...r.subject, challenge: 'chl_swapped' } }, want({ challenge: 'chl_swapped' }), by), ['REPLAY_FORGED'], 'a subject that was not signed');
  assert.deepEqual(verifyReplay({ ...r, record: { ...r.record, exitCode: 1 } }, want(), by), ['REPLAY_INVALID'], 'an edited record');
  assert.deepEqual(verifyReplay(signed(() => {}, { operation: 'sandbox.exec' }), want(), by), ['REPLAY_FORGED']);
  assert.deepEqual(verifyReplay(signed(() => {}, { sourceSha: '1'.repeat(40) }), want(), by), ['REPLAY_FORGED']);
  assert.deepEqual(verifyReplay(signed(() => {}, { taskId: deriveId('task', 'other') }), want(), by), ['REPLAY_FORGED']);
  assert.deepEqual(verifyReplay(signed(() => {}, { actor: { type: 'agent', id: 'agent:writer-1', profile: null } }, 'agent:writer-1'), want(), by), ['REPLAY_SIGNER_NOT_ALLOWED']);
  assert.deepEqual(verifyReplay(signed(() => {}, { outputDigest: digestOf('another trial') }), want(), by), ['REPLAY_FORGED']);
  const directory = (over: object) => ({ project: PROJECT, get: (id: string) => { const p = world.engine.directory.get(id); return p && id === 'tool:test-runner' ? { ...p, ...over } : p; } });
  for (const over of [{ controller: 'engineering' }, { roles: ['read' as const] }, { active: false }]) assert.deepEqual(verifyReplay(r, want(), { ...by, engine: { project: PROJECT, directory: directory(over), signatureRefusal: () => null } }), ['REPLAY_SIGNER_NOT_ALLOWED'], JSON.stringify(over));
  assert.deepEqual(verifyReplay(r, want(), { ...by, authorId: 'tool:test-runner' }), ['REPLAY_SIGNER_NOT_ALLOWED']);
  assert.deepEqual(verifyReplay(r, want(), { ...by, authorId: 'agent:nobody' }), ['REPLAY_SIGNER_NOT_ALLOWED']);
  assert.deepEqual(verifyReplay(r, want(), { ...by, engine: { project: PROJECT, directory: world.engine.directory, signatureRefusal: () => 'KEY_REVOKED' } }), ['REPLAY_FORGED'], 'a revoked key');
});

test('a replay that failed is signed as a failure and passes nowhere', async () => {
  const change = changeOf(tenant, { [FILE]: `${tenant.case.base.get(FILE)}// no effect\n` });
  const { receipt } = await replayed(change);
  assert.deepEqual([receipt.record.status, receipt.record.exitCode, receipt.subject.verdict], ['failed', null, 'not_repaired']);
  const issues = verifyReplay(receipt, want({ patch: patchManifestOf(base, change), change: changeDigest(change), challenge: receipt.subject.challenge }), by);
  assert.ok(issues.includes('REPLAY_NOT_PASSED') && issues.includes('REPLAY_ASSERTIONS_DIFFER'), issues.join());
  await assert.rejects(attestReplay({ case: { ...c, base: overlay(c.base, treeOf([['extra', 'x']])) }, base, change: tenant.solution, challenge: 'x', project: PROJECT, taskId: TASK_ID, policyVersion: POLICY }, { backend: processBackend, policy: approve(c, tenant.solution), clock, signer: signerOf('tool:test-runner') }), { code: 'BASE_MISMATCH' });
});

test('a challenge serves one patch and one use', () => {
  const w = new World();
  const own = new ReplayChallenges({ clock: w.clock, nonce: nonces(), ttlMs: 1000 });
  const [a, b] = [digestOf('a'), digestOf('b')];
  const id = own.issue(a);
  assert.deepEqual([own.redeem(id, b, 'packet-1'), own.redeem('chl_guess', a, 'packet-1'), own.redeem(id, a, 'packet-1'), own.redeem(id, a, 'packet-1'), own.redeem(id, a, 'packet-2')], ['REPLAY_CHALLENGE_UNKNOWN', 'REPLAY_CHALLENGE_UNKNOWN', null, null, 'REPLAY_CHALLENGE_USED']);
  w.clock.advance(1000);
  assert.equal(own.redeem(id, a, 'packet-1'), 'REPLAY_CHALLENGE_UNKNOWN');
  assert.throws(() => new ReplayChallenges({ clock: w.clock, nonce: () => 'short' }).issue(a), { code: 'CHALLENGE_INVALID' });
  const same = new ReplayChallenges({ clock: w.clock, nonce: () => 'the-same-nonce-every-time' }); same.issue(a);
  assert.throws(() => same.issue(a), { code: 'CHALLENGE_INVALID' });
});

test('replay, independent review and handoff: one mock draft, and nothing without each of them', async () => {
  const w = new HandoffWorld(world, { replays: { wanted: (challenge, digest, packetId) => (challenges.redeem(challenge, digest as Sha256Digest, packetId) ? null : { case: c, patch, change: changeDigest(tenant.solution), isolation: ['none'] }) } });
  const at = patch.base.sha;
  w.state.main.sha = at;
  for (const check of w.state.checks) check.headSha = at;
  const hidden: HiddenSuite = { files: tenant.hidden, tests: { runner: 'node', files: ['test/scope.hidden.test.ts'], timeoutMs: 20_000 }, mustFailBefore: ['hidden: every tenant sees only its own rows'], mustPassAfter: ['hidden: every tenant sees only its own rows'], salt: 'synthetic' };
  const commitment = hiddenCommitment(hidden);
  const [runner, key] = [newSigner('runner-a'), newSigner('review-key')];
  const party = (principalId: string): Party => ({ principalId, session: `session-of-${principalId}`, model: null });
  const policy = { approvedSubjects: new Set([c.oracle, hidden.files].map((o) => executionSubject(c.base, o, tenant.solution))), probe: null, authorizer: null };
  const trial = signBody(await runTrial(c, tenant.solution, { backend: processBackend, policy, clock }), runner.signer);
  const keys = (id: string) => (id === 'runner-a' ? runner.publicKey : id === 'review-key' ? key.publicKey : null);
  const result = await reviewChange(
    { schemaVersion: 'axal.review-packet/1', task: tenant.meta.task, author: party('agent:writer-1'), case: c, change: tenant.solution, policyVersion: POLICY, authorization: digestOf('decision'), authorReceipt: trial, authorNotes: null, hiddenCommitment: commitment },
    { reviewer: party('agent:reviewer-1'), directory: world.engine.directory, backend: processBackend, policy, clock, signer: key.signer, runnerKeys: keys, hidden: async () => hidden, security: { sensitivePaths: [], scopedTables: { invoices: 'tenant' } }, currentBase: () => c.base });
  assert.ok(result.ok && result.review.body.verdict === 'accept', JSON.stringify(result));
  const { review } = result;
  const situation = { bindings: review.body.bindings, now: nowUtc(clock), keys, directory: world.engine.directory, isRevoked: () => false, keyOwner: (id: string) => (id === 'review-key' ? 'agent:reviewer-1' : null) };
  const ctx = { project: PROJECT, taskId: TASK_ID, sourceSha: at, policyVersion: POLICY, actor: { type: 'agent' as const, id: 'agent:reviewer-1', profile: null }, authorization: null };

  // A review that is unfinished, or about something else, never becomes a contract review.
  const again = (over: object) => signBody({ ...review.body, ...over }, key.signer);
  const plan = loadJudgePlan('worker-tenant-scope')!;
  const judging = async (change: ChangeSet): Promise<JudgedChange> => {
    const challenge = `chl_synthetic-${changeDigest(change).slice(-8)}`;
    const { receipt, patch: judgedPatch } = await attestJudgement({ plan, base, change, challenge, project: PROJECT, taskId: TASK_ID, policyVersion: POLICY }, { backend: processBackend, policy: { approvedSubjects: new Set([judgeSubject(plan, change)]), probe: null, authorizer: null }, clock, nonce: nonces(), signer: signerOf('tool:test-runner') });
    return { receipt, want: { plan, patch: judgedPatch, change: changeDigest(change), policyVersion: POLICY, challenge, isolation: ['none'] }, by };
  };
  const judged = await judging(tenant.solution);
  const convert = (r: typeof review, receipt: ReplayReceipt = good.receipt, j: JudgedChange = judged) => codeOf(() => handoffReview(r, receipt, j, ctx, situation));
  // Without a judge outside the process of the change, a passed replay and an accepting review are not enough.
  const otherChange = await judging(changeOf(tenant, { [FILE]: `${tenant.solution.changes[0]!.after!}\n` }));
  assert.deepEqual([
    convert(review, good.receipt, null as never), convert(review, good.receipt, { ...judged, want: { ...judged.want, challenge: 'chl_other' } }), convert(review, good.receipt, { ...judged, want: { ...judged.want, isolation: ['namespace'] } }),
    convert(review, good.receipt, otherChange), convert(review, good.receipt, { ...judged, by: { ...by, authorId: 'agent:writer-2' } }),
  ], ['JUDGE_MISSING', 'JUDGE_REFUSED', 'JUDGE_REFUSED', 'REVIEW_OTHER_EVIDENCE', 'REVIEW_OTHER_EVIDENCE']);
  assert.deepEqual([
    convert(review), convert(again({ checks: review.body.checks.slice(1) })), convert(again({ checks: review.body.checks.map((k, i) => (i === 6 ? { ...k, status: 'unavailable' } : k)) })), convert(again({ checks: [...review.body.checks.slice(1), review.body.checks[1]] })), convert(again({ checks: [...review.body.checks, { name: 'own check', status: 'failed', evidence: null }] })), convert(again({ replay: null })),
    convert(again({ verdict: 'insufficient_evidence' })), convert(again({ reasons: ['HIDDEN_TESTS_MISSING'] })), convert(again({ independence: 'independent_session' })), convert({ ...review, digest: digestOf('x') }), convert(review, signed((s) => { s.change = digestOf('x'); })), convert(review, signed(() => {}, { status: 'failed', exitCode: 1, error: { code: 'STEP_FAILED', message: 'x', retryable: false } })),
  ], ['OK', 'REVIEW_INCOMPLETE', 'REVIEW_INCOMPLETE', 'REVIEW_INCOMPLETE', 'REVIEW_INCOMPLETE', 'REVIEW_INCOMPLETE', 'REVIEW_NOT_ACCEPTED', 'REVIEW_NOT_ACCEPTED', 'REVIEWER_INVALID', 'REVIEW_TAMPERED', 'REVIEW_OTHER_EVIDENCE', 'REVIEW_OTHER_EVIDENCE']);

  const record = handoffReview(review, good.receipt, judged, ctx, situation);
  const receipt = { ...good.receipt, subject: { ...good.receipt.subject } as Record<string, unknown> };
  const packetPatch = { digest: patch.digest, baseTreeDigest: patch.manifest.baseTreeDigest, files: patch.manifest.files };
  // The sandbox names the commit, the base and the candidate tree of the same patch.
  const about = { ...subjectOf('security', packetPatch), sourceSha: at, treeDigest: patch.candidate.digest };
  const security = w.receipt('security', { sourceSha: at }, about);
  const evidence = { receipts: [receipt, security], review: { record, attestation: world.sign('agent:reviewer-1', 'review', record.digest) } };
  const draft = w.draft({ base: { branch: 'main', sha: at }, branch: `agent/axal-model/${ISSUE}-scope-invoices`, patch: packetPatch });
  // The synthetic grants name another commit, so this packet gets its own.
  const packetId = packetIdOf({ repository: CONFIG.repository, ...draft });
  for (const [who, capability] of [['agent:coordinator-1', 'handoff.prepare'], ['system:publisher-1', 'handoff.publish_mock']] as const) w.grants.set(`${who} ${packetId}`, world.issue(who, { sourceSha: at, capabilities: [capability], resources: [{ type: 'artifact', id: packetId }], dataClasses: ['task_state'] }).grant);
  const bundle = await w.prepared(draft, evidence);
  assert.deepEqual(bundle.packet.receipts.map((r) => r.name), ['signed replay', `node.test ${Object.keys(CONFIG.securityTests).join(' ')}`]);
  const { challenge } = good.receipt.subject;
  assert.deepEqual([challenges.redeem(challenge, patch.digest, bundle.packet.id), verifyReplay(good.receipt, want(), by)], [null, []]);
  const published = await w.publish(bundle, w.approve(bundle.packet, { sourceSha: at }));
  assert.ok(published.ok, JSON.stringify(published));
  assert.deepEqual(w.drafts.created.map((d) => [d.patchDigest, d.base.sha]), [[patch.digest, at]]);
  assert.equal(challenges.redeem(challenge, patch.digest, 'another packet'), 'REPLAY_CHALLENGE_USED');

  const without = await w.prepare(draft, { ...evidence, receipts: [security, w.receipt('security', { sourceSha: at, id: deriveId('rcp', 'second') }, about)] });
  assert.equal(without.ok ? 'OK' : without.code, 'RECEIPT_MISSING');
  const digest: Sha256Digest = treeDigest(c.base);
  assert.notEqual(digest, patch.base.digest, 'the digest of the runner is not the one of the sandbox, so the manifest is needed');
});
