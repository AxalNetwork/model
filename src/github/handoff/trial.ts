import { AxalError, deriveId, digestOf, nowUtc, parseUtc, seal, sha256, testId, testRunProblem, type Clock, type Link, type OperationReceipt, type TestRef, type TestRun } from '#shared';
import { attest, type Signer } from '../../../security/index.ts';
import { applyChange, changeDigest, RUNNER_DIGEST, signatureIssue, treeDigest, type ChangeSet, type KeyResolver, type Signed, type TrialCase, type TrialManifest } from '../../runner/index.ts';
import { manifestOf, treeDigestOf, type PatchManifest, type Snapshot } from '../../sandbox/index.ts';
import type { ReceiptEvidence } from './contract.ts';

export type TrialRefusal =
  | 'TRIAL_FORGED' | 'TRIAL_OTHER_CHANGE' | 'TRIAL_OTHER_RUNNER' | 'TRIAL_NOT_REPAIRED' | 'TRIAL_NOT_ISOLATED' | 'TRIAL_STALE'
  | 'BASE_MISMATCH' | 'TESTS_NOT_PROVEN';
const refuse = (code: TrialRefusal, message: string): never => { throw new AxalError(code, message); };

/** Version 1 of what a trial receipt is about. Its digest is the receipt's `inputDigest`. */
export type TrialEvidence = {
  schemaVersion: 'axal.trial-evidence/1';
  sourceSha: string; baseTreeDigest: string; patchDigest: string;
  /** The tree with the change, without the judge's own files. Every receipt of one packet must name the same. */
  treeDigest: string;
  changeDigest: string; oracleDigest: string; caseId: string; trialDigest: string; runnerDigest: string; conditions: string;
  command: { argv: string[]; cwd: string; envNames: string[]; timeoutMs: number };
  files: string[]; expected: TestRef[];
  isolation: { backend: string; level: string; probe: string; decision: string };
};
/** What the trial saw. Its digest is the receipt's `outputDigest`. */
export type TrialResult = { verdict: 'repaired'; tests: TestRun };

const compare = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * The sandbox's identity for a change of the trial runner. It goes one way: the runner knows no executable flags, so
 * they come from the snapshot of the base commit, and that snapshot must hold exactly the files that the trial started from.
 */
export function patchManifestOf(source: { sha: string; snapshot: Snapshot }, base: TrialCase['base'], change: ChangeSet): { manifest: PatchManifest; digest: string; treeDigest: string } {
  const entries = manifestOf(source.snapshot.files);
  if (treeDigestOf(entries) !== source.snapshot.treeDigest || entries.length !== base.size || entries.some((e) => { const text = base.get(e.path); return text === undefined || sha256(text) !== e.digest; })) refuse('BASE_MISMATCH', 'the trial did not start from this snapshot');
  const was = new Map(entries.map((e) => [e.path, e]));
  const after = [...applyChange(base, change)].map(([path, text]) => ({ path, digest: sha256(text), executable: was.get(path)?.executable ?? false }));
  const now = new Map(after.map((e) => [e.path, e]));
  const files = change.changes.map(({ path }) => ({ path, before: was.get(path)?.digest ?? null, after: now.get(path)?.digest ?? null, executable: now.get(path)?.executable ?? false })).sort(compare);
  const manifest: PatchManifest = { schemaVersion: '1.0.0', kind: 'PatchManifest', sourceSha: source.sha, baseTreeDigest: source.snapshot.treeDigest, files };
  return { manifest, digest: digestOf(manifest), treeDigest: treeDigestOf(after) };
}

export type TrialAttestation = {
  trial: Signed<TrialManifest>; case: TrialCase; change: ChangeSet;
  /** The base commit as the mirror (#7) delivers it. */
  source: { sha: string; snapshot: Snapshot };
  /** Keys of the trial runner itself. */
  keys: KeyResolver;
  /** The runner's key in the central directory. Only this signature counts at the handoff. */
  signer: Signer;
  project: string; taskId: string; policyVersion: string; authorization: Link | null; clock: Clock; maxAgeMs?: number;
};

/**
 * Turns one finished trial into a receipt that the handoff accepts. Everything is recomputed from the case and the
 * change; from the manifest come only the results. It signs nothing unless the trial ran in a verified sandbox, repaired the
 * fault, and reported a pass for every test that the case names.
 */
export function attestTrial(o: TrialAttestation): { patch: ReturnType<typeof patchManifestOf>; evidence: ReceiptEvidence } {
  const { case: c, change, clock } = o;
  const forged = signatureIssue(o.trial, o.keys);
  if (forged) refuse('TRIAL_FORGED', forged.message);
  const m = o.trial.body;
  if (m.schemaVersion !== 'axal.trial/1' || m.runnerDigest !== RUNNER_DIGEST) refuse('TRIAL_OTHER_RUNNER', 'another version of the trial runner made this');
  if (m.caseId !== c.id || m.digests.base !== treeDigest(c.base) || m.digests.oracle !== treeDigest(c.oracle) || m.digests.change !== changeDigest(change) || m.digests.after !== treeDigest(applyChange(c.base, change))) refuse('TRIAL_OTHER_CHANGE', 'the trial is about another case or change');
  const age = clock.nowMs() - parseUtc(m.finishedAt);
  if (age < -5000 || age > (o.maxAgeMs ?? 3_600_000)) refuse('TRIAL_STALE', 'the trial is too old');
  const { admission, backend } = m;
  if (!admission.admitted || admission.basis !== 'verified_sandbox' || !admission.decision || backend.isolation === 'none' || !backend.probe) return refuse('TRIAL_NOT_ISOLATED', 'the change did not run in a verified sandbox');
  const steps = m.steps.filter((s) => s.phase === 'after' && s.kind === 'oracle'), step = steps[0];
  if (m.verdict !== 'repaired' || m.issues.length || !m.conditions || steps.length !== 1 || !step || step.issues.length || step.result.status !== 'exited' || step.result.exitCode !== 0) return refuse('TRIAL_NOT_REPAIRED', 'the trial did not show a repair');
  const observed = step.tests?.assertions ?? [];
  if (!step.tests || step.tests.listed !== observed.length || step.tests.assertionsDigest !== digestOf(observed)) refuse('TESTS_NOT_PROVEN', 'the list of tests is cut or changed');
  // The case names its tests without their files, so each name must belong to exactly one of the judge's files.
  const ids = new Set(observed.map((a) => a.id));
  const expected = [...new Set([...c.mustFailBefore, ...c.mustPassAfter])].sort().map((name): TestRef => {
    const files = [...c.oracle.keys()].filter((file) => ids.has(testId(file, name)));
    return files.length === 1 ? { file: files[0]!, name } : refuse('TESTS_NOT_PROVEN', 'an expected test did not report, or two files have a test of that name');
  });
  const tests: TestRun = { schemaVersion: 'axal.test-run/1', observed: observed.map(({ id, outcome }) => ({ id, outcome })) };
  const problem = testRunProblem(expected, tests);
  if (problem) refuse('TESTS_NOT_PROVEN', `the expected tests did not all report a pass: ${problem}`);

  const patch = patchManifestOf(o.source, c.base, change);
  const subject: TrialEvidence = {
    schemaVersion: 'axal.trial-evidence/1', sourceSha: o.source.sha, baseTreeDigest: patch.manifest.baseTreeDigest, patchDigest: patch.digest, treeDigest: patch.treeDigest, changeDigest: m.digests.change, oracleDigest: m.digests.oracle,
    caseId: c.id, trialDigest: o.trial.digest, runnerDigest: m.runnerDigest, conditions: m.conditions, command: { argv: step.argv, cwd: step.cwd, envNames: step.envNames, timeoutMs: step.timeoutMs },
    files: [...new Set(expected.map((e) => e.file))].sort(), expected, isolation: { backend: backend.id, level: backend.isolation, probe: backend.probe, decision: admission.decision },
  };
  const result: TrialResult = { verdict: 'repaired', tests };
  const id = deriveId('rcp', 'trial', o.trial.digest, patch.digest, o.taskId);
  const record: OperationReceipt = seal<'OperationReceipt'>({
    kind: 'OperationReceipt', id, project: o.project, taskId: o.taskId, sourceSha: o.source.sha, policyVersion: o.policyVersion, createdAt: nowUtc(clock), actor: { type: 'tool', id: o.signer.principalId, profile: null }, links: [],
    operation: 'trial.run', idempotencyKey: `trial:${id}`, attempt: 1, status: 'succeeded', effect: 'none', startedAt: m.startedAt, finishedAt: m.finishedAt, authorization: o.authorization, fence: null,
    inputDigest: digestOf(subject), outputDigest: digestOf(result), exitCode: 0, cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null }, error: null, evidenceState: 'observed',
  });
  return { patch, evidence: { record, attestation: attest(o.signer, { purpose: 'receipt', project: o.project, digest: record.digest }, clock), subject, result } };
}
