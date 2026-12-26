/** The trial runner's result as evidence for a handoff. The trials are real and run reviewed fixture code. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, ManualClock, sha256, systemClock } from '#shared';
import { POLICY, PROJECT, signerOf, SOURCE_SHA, TASK_ID, World } from '../../../security/testing.ts';
import { loadFixture, newSigner, overlay, ProcessBackend, runTrial, signBody, treeOf, type ExecutionBackend, type TrialManifest } from '../../runner/index.ts';
import { snapshotOf, type Snapshot } from '../../sandbox/index.ts';
import { attestTrial, patchDigestOf, patchManifestOf, type TrialAttestation } from './index.ts';
import { HandoffWorld } from './testing.ts';

const fixture = loadFixture('worker-tenant-scope'), change = fixture.solution;
const trialCase = { ...fixture.case, checks: [], neighborTests: null };
const local = new ProcessBackend({ clock: systemClock });
/** Stands for a verified sandbox. The code is a reviewed fixture, so it may run without one. */
const backend: ExecutionBackend = { id: 'synthetic-sandbox', isolation: 'external', environment: () => local.environment(), run: (...a) => local.run(...a) };
const probe = { backend: backend.id, verified: true, probedAt: new Date(systemClock.nowMs()).toISOString(), environmentDigest: digestOf(backend.environment()) } as never;
const trialOf = (c = trialCase, x = change, over: Partial<Parameters<typeof runTrial>[2]> = {}): Promise<TrialManifest> =>
  runTrial(c, x, { backend, clock: systemClock, policy: { approvedSubjects: new Set(), probe, authorizer: async () => ({ authorized: true, decision: digestOf('synthetic decision') }) }, ...over });
const manifest = await trialOf();
const runner = newSigner('key_trial_runner');
const EXECUTABLE = [...trialCase.base.keys()][0]!;
const snapshot = (tree = trialCase.base): Snapshot => snapshotOf([...tree].map(([path, text]) => ({ path, content: Buffer.from(text), executable: path === EXECUTABLE })));
const clock = new ManualClock(manifest.finishedAt);
const input = (body: TrialManifest = manifest, over: Partial<TrialAttestation> = {}): TrialAttestation => ({
  trial: signBody(body, runner.signer), keys: (id) => (id === 'key_trial_runner' ? runner.publicKey : null), case: trialCase, change, source: { sha: SOURCE_SHA, snapshot: snapshot() },
  signer: signerOf('tool:test-runner'), project: PROJECT, taskId: TASK_ID, policyVersion: POLICY, authorization: null, clock, ...over,
});
const codeOf = (o: TrialAttestation): string => { try { attestTrial(o); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

test('a real trial becomes evidence that the handoff accepts, with the identity that the sandbox gives', async () => {
  assert.equal(manifest.verdict, 'repaired');
  const { patch, evidence } = attestTrial(input());
  assert.equal(patch.digest, patchDigestOf(SOURCE_SHA, patch.manifest));
  assert.deepEqual(patch.manifest.files.map((f) => f.path), change.changes.map((c) => c.path).sort());

  const w = new HandoffWorld(new World({ clock: new ManualClock(manifest.finishedAt) }));
  const packetPatch = { digest: patch.digest, baseTreeDigest: patch.manifest.baseTreeDigest, files: patch.manifest.files };
  const security = w.receipt('security');
  const subject = { ...security.subject, baseTreeDigest: packetPatch.baseTreeDigest, patchDigest: patch.digest, treeDigest: patch.treeDigest };
  const receipts = [evidence, w.receipt('security', {}, subject)];
  const answer = await w.prepare(w.draft({ patch: packetPatch }), { receipts, review: w.review(evidence.record, {}, undefined, patch.digest) });
  assert.ok(answer.ok, JSON.stringify(answer));
  for (const name of trialCase.mustPassAfter) assert.ok(answer.bundle.packet.receipts[0]?.tests.some((t) => t.endsWith(` > ${name}`)), name);

  const edited = { ...evidence, result: { ...evidence.result, tests: { schemaVersion: 'axal.test-run/1', observed: [] } } };
  const no = await w.prepare(w.draft({ patch: packetPatch }), { receipts: [edited, receipts[1]!], review: w.review(evidence.record, {}, undefined, patch.digest) });
  assert.equal(no.ok ? 'OK' : no.code, 'RECEIPT_WITHOUT_TESTS');
});

test('the patch names files, contents and executable flags of the base commit', () => {
  const base = treeOf([['a.sh', 'one'], ['b.txt', 'two'], ['c.txt', 'three']]);
  const files = snapshotOf([...base].map(([path, text]) => ({ path, content: Buffer.from(text), executable: path === 'a.sh' })));
  const x = { schemaVersion: 'axal.change/1' as const, baseTree: digestOf([...base].map(([p, t]) => [p, sha256(t)])), changes: [{ path: 'c.txt', before: sha256('three'), after: null }, { path: 'a.sh', before: sha256('one'), after: 'ONE' }, { path: 'd.txt', before: null, after: 'new' }] };
  const got = patchManifestOf({ sha: SOURCE_SHA, snapshot: files }, base, x);
  assert.deepEqual(got.manifest.files, [
    { path: 'a.sh', before: sha256('one'), after: sha256('ONE'), executable: true }, { path: 'c.txt', before: sha256('three'), after: null, executable: false }, { path: 'd.txt', before: null, after: sha256('new'), executable: false },
  ]);
  assert.equal(got.treeDigest, snapshotOf([['a.sh', 'ONE', true], ['b.txt', 'two', false], ['d.txt', 'new', false]].map(([path, text, executable]) => ({ path: String(path), content: Buffer.from(String(text)), executable: executable === true }))).treeDigest);
  // Another base, a path that differs only in case, and a file that is also a folder.
  assert.throws(() => patchManifestOf({ sha: SOURCE_SHA, snapshot: files }, treeOf([...base, ['e.txt', 'x']]), x), { code: 'BASE_MISMATCH' });
  assert.throws(() => patchManifestOf({ sha: SOURCE_SHA, snapshot: { ...files, treeDigest: digestOf('other') } }, base, x), { code: 'BASE_MISMATCH' });
  for (const path of ['B.TXT', 'b.txt/x', '../x', 'a//b']) assert.throws(() => patchManifestOf({ sha: SOURCE_SHA, snapshot: files }, base, { ...x, changes: [{ path, before: null, after: 'new' }] }), { code: 'PATH_INVALID' }, path);
});

test('a trial that is forged, mixed, old, unisolated or without its named tests is never signed', () => {
  const after = manifest.steps.findIndex((s) => s.phase === 'after' && s.kind === 'oracle');
  /** The trial runner's own signature is good. Only what it says differs. */
  const said = (edit: (m: TrialManifest) => void): TrialAttestation => { const m = structuredClone(manifest); edit(m); return input(m); };
  const tests = (edit: (a: { id: string; outcome: string }[]) => object[]) => said((m) => { const t = m.steps[after]!.tests!; t.assertions = edit(t.assertions) as never; t.assertionsDigest = digestOf(t.assertions); t.listed = t.assertions.length; });
  const other = newSigner('key_trial_runner');
  const cases: [string, string, TrialAttestation][] = [
    ['the signature of another key', 'TRIAL_FORGED', input(manifest, { trial: signBody(manifest, other.signer) })],
    ['an unknown key', 'TRIAL_FORGED', input(manifest, { keys: () => null })],
    ['edited after signing', 'TRIAL_FORGED', input(manifest, { trial: { ...signBody(manifest, runner.signer), body: { ...manifest, caseId: 'x' } } })],
    ['another version of the runner', 'TRIAL_OTHER_RUNNER', said((m) => { m.runnerDigest = digestOf('old'); })],
    ['another case', 'TRIAL_OTHER_CHANGE', said((m) => { m.caseId = 'other'; })],
    ['another candidate tree', 'TRIAL_OTHER_CHANGE', said((m) => { m.digests.after = digestOf('other'); })],
    ['another judge', 'TRIAL_OTHER_CHANGE', input(manifest, { case: { ...trialCase, oracle: overlay(trialCase.oracle, treeOf([['test/extra.test.ts', '']])) } })],
    ['a base that moved', 'BASE_MISMATCH', input(manifest, { source: { sha: SOURCE_SHA, snapshot: snapshot(overlay(trialCase.base, treeOf([['new.txt', 'x']]))) } })],
    ['a verdict that is no repair', 'TRIAL_NOT_REPAIRED', said((m) => { m.verdict = 'regressed'; })],
    ['an open issue', 'TRIAL_NOT_REPAIRED', said((m) => { m.steps[after]!.issues = [{ code: 'TEST_SKIPPED', message: '', path: '' }]; })],
    ['a cancelled step', 'TRIAL_NOT_REPAIRED', said((m) => { m.steps[after]!.result.status = 'interrupted'; m.steps[after]!.result.exitCode = null; })],
    ['no step after the change', 'TRIAL_NOT_REPAIRED', said((m) => { m.steps.splice(after, 1); })],
    ['the step twice', 'TRIAL_NOT_REPAIRED', said((m) => { m.steps.push(m.steps[after]!); })],
    ['no isolation', 'TRIAL_NOT_ISOLATED', said((m) => { m.backend.isolation = 'none'; })],
    ['approved code instead of a sandbox', 'TRIAL_NOT_ISOLATED', said((m) => { m.admission = { admitted: true, basis: 'approved_subject', decision: null }; })],
    ['no tests', 'TESTS_NOT_PROVEN', tests(() => [])],
    ['an expected test is missing', 'TESTS_NOT_PROVEN', tests((a) => a.slice(1))],
    ['a skipped test', 'TESTS_NOT_PROVEN', tests((a) => [{ ...a[0]!, outcome: 'skipped' }, ...a.slice(1)])],
    ['a result twice', 'TESTS_NOT_PROVEN', tests((a) => [...a, a[0]!])],
    ['a cut list', 'TESTS_NOT_PROVEN', said((m) => { m.steps[after]!.tests!.listed += 1; })],
    ['a list that is not the one measured', 'TESTS_NOT_PROVEN', said((m) => { m.steps[after]!.tests!.assertionsDigest = digestOf('other'); })],
  ];
  assert.equal(codeOf(input()), 'OK');
  for (const [why, code, o] of cases) assert.equal(codeOf(o), code, why);
  clock.advance(3_600_001);
  assert.equal(codeOf(input()), 'TRIAL_STALE');
});

test('a judge that ends early leaves an exit code of zero and no evidence', async () => {
  const [file, text] = [...trialCase.oracle].find(([path]) => trialCase.oracleTests.files.includes(path))!;
  const c = { ...trialCase, oracle: overlay(trialCase.oracle, treeOf([[file, `process.exit(0);\n${text}`]])) };
  const m = await trialOf(c);
  assert.notEqual(m.verdict, 'repaired');
  assert.equal(codeOf(input(m, { case: c, clock: new ManualClock(m.finishedAt) })), 'TRIAL_NOT_REPAIRED');
});
