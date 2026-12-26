/** A signed record of one fresh replay, and the reasons why such a record proves nothing. */
import { AxalError, compileSchema, deriveId, digestOf, nowUtc, parseUtc, seal, toUtc, validateRecord, type Clock, type OperationReceipt, type Sha256Digest } from '#shared';
import { attest, type Attestation, type Directory, type PolicyEngine, type Signer as PrincipalSigner } from '../../security/index.ts';
import type { AdmissionPolicy } from './admission.ts';
import type { ExecutionBackend, Isolation } from './exec.ts';
import { patchManifestOf, type BaseCommit, type CanonicalPatch, type TreeIdentity } from './manifest.ts';
import { assertionId, type AssertionRow } from './reports.ts';
import { RUNNER_DIGEST, runTrial, type StepRecord, type TrialCase, type TrialManifest, type TrialVerdict } from './trial.ts';
import { changeDigest, treeDigest, type ChangeSet } from './tree.ts';

export interface ObservedAssertion { id: string; file: string; name: string; outcome: AssertionRow['outcome'] }
export interface ReplayStep { phase: StepRecord['phase']; name: string; /** Digest of the arguments, folder, environment names and time limit. */ command: Sha256Digest; status: string; exitCode: number | null; passed: number | null; failed: number | null; assertions: Sha256Digest | null }
export interface ReplaySubject {
  schemaVersion: 'axal.replay/1';
  /** Digest of the canonical manifest. The handoff reads this name. */
  patchDigest: Sha256Digest;
  change: Sha256Digest;
  step: 'replay';
  base: TreeIdentity;
  candidate: TreeIdentity;
  /** Digest of the judge, its commands, the expected assertions and the write limits. */
  plan: Sha256Digest;
  expected: { name: string; before: 'failed' | 'any'; after: 'passed' }[];
  observed: { before: ObservedAssertion[]; after: ObservedAssertion[] };
  steps: ReplayStep[];
  verdict: TrialVerdict;
  trial: Sha256Digest;
  runner: Sha256Digest;
  isolation: Isolation;
  policyVersion: string;
  /** Given by the verifier for this patch. It shows that the run came after the question. */
  challenge: string;
  startedAt: string;
  finishedAt: string;
  expiresAt: string;
}

/** Everything that decides what is judged and how. Weaker tests or wider paths make another plan. */
export const planDigest = (c: TrialCase): Sha256Digest => digestOf({ id: c.id, oracle: treeDigest(c.oracle), oracleTests: c.oracleTests, neighborTests: c.neighborTests, checks: c.checks, mustFailBefore: c.mustFailBefore, mustPassAfter: c.mustPassAfter, writePaths: c.writePaths, protectedPaths: c.protectedPaths, migration: c.migration });
const expectedOf = (c: TrialCase): ReplaySubject['expected'] => [...new Set([...c.mustFailBefore, ...c.mustPassAfter])].sort().map((name) => ({ name, before: c.mustFailBefore.includes(name) ? 'failed' : 'any', after: 'passed' }));

/** A receipt in the form that the handoff takes: the record, who signed it, and what it is about. */
export interface ReplayReceipt { record: OperationReceipt; attestation: Attestation; subject: ReplaySubject }
export interface ReplayRequest { case: TrialCase; base: BaseCommit; change: ChangeSet; candidateCommit?: Buffer | null; challenge: string; project: string; taskId: string; policyVersion: string }
export interface ReplayOptions { backend: ExecutionBackend; policy: AdmissionPolicy; clock: Clock; /** Key of a principal with the `test` role. It never leaves the runner. */ signer: PrincipalSigner; ttlMs?: number; signal?: AbortSignal }

const HOUR = 3_600_000;
const MAX_OBSERVED = 500;

/** Runs the case again from the base commit and signs what happened, also when it failed. A failure is never a passing receipt. */
export async function attestReplay(q: ReplayRequest, o: ReplayOptions): Promise<{ receipt: ReplayReceipt; trial: TrialManifest; patch: CanonicalPatch }> {
  const patch = patchManifestOf(q.base, q.change, q.candidateCommit ?? null);
  if (treeDigest(patch.text) !== treeDigest(q.case.base)) throw new AxalError('BASE_MISMATCH', 'the case was made for other files than the base commit has');
  const observed: ReplaySubject['observed'] = { before: [], after: [] };
  const trial = await runTrial(q.case, q.change, {
    backend: o.backend, policy: o.policy, clock: o.clock, ...(o.signal ? { signal: o.signal } : {}),
    onStep: (step, rows) => { if (step.kind === 'oracle') observed[step.phase] = rows.map(({ id, file, name, outcome }) => ({ id, file, name, outcome })); },
  });
  if (observed.before.length > MAX_OBSERVED || observed.after.length > MAX_OBSERVED) throw new AxalError('REPLAY_TOO_LARGE', 'the judge reports too many assertions for one receipt');
  const subject: ReplaySubject = {
    schemaVersion: 'axal.replay/1', patchDigest: patch.digest, change: changeDigest(q.change), step: 'replay', base: patch.base, candidate: patch.candidate, plan: planDigest(q.case), expected: expectedOf(q.case), observed,
    steps: trial.steps.map((s) => ({ phase: s.phase, name: s.name, command: digestOf({ argv: s.argv, cwd: s.cwd, envNames: s.envNames, timeoutMs: s.timeoutMs }), status: s.result.status, exitCode: s.result.exitCode, passed: s.tests?.passed ?? null, failed: s.tests?.failed ?? null, assertions: s.tests?.assertionsDigest ?? null })),
    verdict: trial.verdict, trial: digestOf(trial), runner: trial.runnerDigest, isolation: o.backend.isolation, policyVersion: q.policyVersion, challenge: q.challenge, startedAt: trial.startedAt, finishedAt: trial.finishedAt, expiresAt: toUtc(parseUtc(trial.finishedAt) + (o.ttlMs ?? HOUR)),
  };
  const passed = trial.verdict === 'repaired';
  const known = passed || ['not_repaired', 'regressed', 'unsafe_change', 'not_reproduced', 'baseline_broken'].includes(trial.verdict);
  const id = deriveId('rcp', digestOf(subject));
  const record = seal<'OperationReceipt'>({
    kind: 'OperationReceipt', id, project: q.project, taskId: q.taskId, sourceSha: patch.base.sha, policyVersion: q.policyVersion, createdAt: nowUtc(o.clock), actor: { type: 'tool', id: o.signer.principalId, profile: null }, links: [],
    operation: 'trial.replay', idempotencyKey: `replay:${id}`, attempt: 1, status: passed ? 'succeeded' : known ? 'failed' : 'unknown', effect: 'none', startedAt: trial.startedAt, finishedAt: trial.finishedAt, authorization: null, fence: null,
    inputDigest: digestOf(subject), outputDigest: digestOf(trial), exitCode: passed ? 0 : null, cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null },
    error: passed ? null : { code: trial.issues[0]?.code ?? 'REPLAY_FAILED', message: `the replay ended as ${trial.verdict}`, retryable: false }, evidenceState: known ? 'observed' : 'unavailable',
  });
  return { receipt: { record, attestation: attest(o.signer, { purpose: 'receipt', project: q.project, digest: record.digest }, o.clock), subject }, trial, patch };
}

export const REPLAY_REFUSALS = [
  'REPLAY_INVALID', 'REPLAY_FORGED', 'REPLAY_SIGNER_NOT_ALLOWED', 'REPLAY_OTHER_PATCH', 'REPLAY_OTHER_BASE', 'REPLAY_OTHER_CANDIDATE', 'REPLAY_OTHER_PLAN', 'REPLAY_OTHER_POLICY', 'REPLAY_OTHER_RUNNER', 'REPLAY_CHALLENGE_UNKNOWN', 'REPLAY_CHALLENGE_USED',
  'REPLAY_STALE', 'REPLAY_NOT_ISOLATED', 'REPLAY_NOT_PASSED', 'REPLAY_INCOMPLETE', 'REPLAY_ASSERTIONS_DIFFER',
] as const;
export type ReplayRefusal = (typeof REPLAY_REFUSALS)[number];

const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max });
const sha = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const orNull = (s: object) => ({ anyOf: [s, { type: 'null' }] });
const count = { type: 'integer', minimum: 0 };
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const list = (items: object, maxItems: number) => ({ type: 'array', items, maxItems });
const seen = list(closed({ id: text(60), file: text(1000), name: text(4000), outcome: { enum: ['passed', 'failed', 'skipped', 'todo'] } }), MAX_OBSERVED);
const identity = closed({ sha: orNull(sha), tree: sha, digest });
const subjectIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.replay/1' }, patchDigest: digest, change: digest, step: { const: 'replay' }, base: identity, candidate: identity, plan: digest,
  expected: list(closed({ name: text(4000), before: { enum: ['failed', 'any'] }, after: { const: 'passed' } }), MAX_OBSERVED), observed: closed({ before: seen, after: seen }),
  steps: list(closed({ phase: { enum: ['before', 'after'] }, name: text(100), command: digest, status: text(40), exitCode: orNull({ type: 'integer' }), passed: orNull(count), failed: orNull(count), assertions: orNull(digest) }), 100),
  verdict: text(40), trial: digest, runner: digest, isolation: { enum: ['none', 'namespace', 'external'] }, policyVersion: text(100), challenge: text(200), startedAt: text(40), finishedAt: text(40), expiresAt: text(40),
}));

/** What the verifier wants proved. It makes this from its own case and its own copy of the change, never from the receipt. */
export interface ReplayExpectation {
  case: TrialCase; patch: Pick<CanonicalPatch, 'digest' | 'base' | 'candidate'>; change: Sha256Digest; policyVersion: string; challenge: string; now: string;
  /** Isolations that count. `none` is only for code that a person reviewed. */
  isolation: readonly Isolation[];
  maxAgeMs?: number;
}

/** Why this subject does not prove that the change passed, or an empty list. It checks no signature; `verifyReplay` does. */
export function replayIssues(value: unknown, want: ReplayExpectation): ReplayRefusal[] {
  try { if (subjectIssues(value).length) return ['REPLAY_INVALID']; } catch { return ['REPLAY_INVALID']; }
  const s = value as ReplaySubject;
  const out = new Set<ReplayRefusal>();
  const must = (holds: boolean, code: ReplayRefusal): void => { if (!holds) out.add(code); };
  const same = (a: unknown, b: unknown): boolean => digestOf(a) === digestOf(b);
  must(s.patchDigest === want.patch.digest && s.change === want.change, 'REPLAY_OTHER_PATCH');
  must(same(s.base, want.patch.base), 'REPLAY_OTHER_BASE');
  must(same(s.candidate, want.patch.candidate), 'REPLAY_OTHER_CANDIDATE');
  must(s.plan === planDigest(want.case) && same(s.expected, expectedOf(want.case)), 'REPLAY_OTHER_PLAN');
  must(s.policyVersion === want.policyVersion, 'REPLAY_OTHER_POLICY');
  must(s.runner === RUNNER_DIGEST, 'REPLAY_OTHER_RUNNER');
  must(s.challenge === want.challenge, 'REPLAY_CHALLENGE_UNKNOWN');
  must(want.isolation.includes(s.isolation), 'REPLAY_NOT_ISOLATED');
  let age = NaN;
  try { age = parseUtc(want.now) - parseUtc(s.finishedAt); must(parseUtc(s.expiresAt) > parseUtc(want.now) && parseUtc(s.startedAt) <= parseUtc(s.finishedAt), 'REPLAY_STALE'); } catch { /* NaN is refused below */ }
  must(age >= -5000 && age <= (want.maxAgeMs ?? HOUR), 'REPLAY_STALE');
  must(s.verdict === 'repaired', 'REPLAY_NOT_PASSED');

  // The verdict is one word. The steps and assertions must carry it by themselves.
  const names = ['oracle', ...(want.case.neighborTests ? ['neighbors'] : []), ...want.case.checks.map((k) => k.name)];
  const planned = (['before', 'after'] as const).flatMap((phase) => names.map((name) => `${phase}/${name}`));
  must(same(s.steps.map((x) => `${x.phase}/${x.name}`), planned) && s.steps.every((x) => x.status === 'exited'), 'REPLAY_INCOMPLETE');
  for (const x of s.steps) {
    const tests = x.name === 'oracle' || x.name === 'neighbors';
    must(tests ? x.passed !== null && x.failed !== null && x.passed + x.failed > 0 && x.assertions !== null : x.passed === null, 'REPLAY_INCOMPLETE');
    // Only the judge may be red, and only before the change.
    const red = x.phase === 'before' && x.name === 'oracle' && want.case.mustFailBefore.length > 0;
    must(red ? x.exitCode !== 0 && x.exitCode !== null && x.failed! > 0 : x.exitCode === 0 && (x.failed ?? 0) === 0, 'REPLAY_NOT_PASSED');
    const pair = s.steps.find((y) => y.name === x.name && y.phase !== x.phase);
    must(pair?.command === x.command, 'REPLAY_INCOMPLETE');
  }
  for (const phase of ['before', 'after'] as const) {
    const rows = s.observed[phase];
    const step = s.steps.find((x) => x.phase === phase && x.name === 'oracle');
    must(step?.assertions === digestOf(rows.map(({ id, outcome }) => ({ id, outcome }))) && step.passed === rows.filter((r) => r.outcome === 'passed').length && step.failed === rows.filter((r) => r.outcome === 'failed').length, 'REPLAY_ASSERTIONS_DIFFER');
    must(new Set(rows.map((r) => r.id)).size === rows.length && rows.every((r) => r.outcome === 'passed' || r.outcome === 'failed'), 'REPLAY_ASSERTIONS_DIFFER');
    for (const e of expectedOf(want.case)) {
      const found = rows.filter((r) => r.name === e.name);
      const [only] = found;
      // The id is recomputed, so a row cannot borrow the name of a test from another file.
      must(found.length === 1 && only!.id === assertionId(only!.file, only!.name) && (phase === 'after' ? only!.outcome === 'passed' : e.before === 'any' || only!.outcome === 'failed'), 'REPLAY_ASSERTIONS_DIFFER');
    }
  }
  return [...out];
}

/** Checks the signature against the live directory and revocations, then the content. Ask again at every use. */
export function verifyReplay(evidence: ReplayReceipt, want: ReplayExpectation, by: { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; authorId: string; taskId: string }): ReplayRefusal[] {
  const { record: r, attestation, subject } = evidence;
  if (!validateRecord(r, { kind: 'OperationReceipt', project: by.engine.project }).ok) return ['REPLAY_INVALID'];
  const [runner, author] = [by.engine.directory.get(r.actor.id), by.engine.directory.get(by.authorId)];
  if (r.actor.type !== 'tool' || !runner?.active || !runner.roles.includes('test') || !author || runner.id === author.id || runner.controller === author.controller) return ['REPLAY_SIGNER_NOT_ALLOWED'];
  if (by.engine.signatureRefusal(attestation, { purpose: 'receipt', digest: r.digest, principalId: r.actor.id })) return ['REPLAY_FORGED'];
  let bound = false;
  try { bound = digestOf(subject) === r.inputDigest && subject.trial === r.outputDigest; } catch { /* no canonical form */ }
  if (!bound || r.operation !== 'trial.replay' || r.taskId !== by.taskId || r.sourceSha !== want.patch.base.sha || r.policyVersion !== want.policyVersion) return ['REPLAY_FORGED'];
  const issues = replayIssues(subject, want);
  if (r.status !== 'succeeded' || r.exitCode !== 0 || r.evidenceState !== 'observed') issues.push('REPLAY_NOT_PASSED');
  return [...new Set(issues)];
}

/**
 * Challenges of one verifier. Each belongs to one patch and can serve one use, for example one handoff packet, which may
 * ask again. They live in memory: after a restart none is known, so a replay from before it has to be run again.
 */
export class ReplayChallenges {
  readonly #open = new Map<string, { patch: Sha256Digest; until: number; usedBy: string | null }>();
  readonly #o: { clock: Clock; nonce(): string; ttlMs?: number };
  constructor(options: { clock: Clock; /** Must not be guessable, for example 32 random bytes. */ nonce(): string; ttlMs?: number }) { this.#o = options; }
  issue(patch: Sha256Digest): string {
    const now = this.#o.clock.nowMs();
    for (const [id, c] of this.#open) if (c.until <= now) this.#open.delete(id);
    const id = `chl_${this.#o.nonce()}`;
    if (this.#open.has(id) || id.length < 20) throw new AxalError('CHALLENGE_INVALID', 'the nonce was used before or is too short');
    this.#open.set(id, { patch, until: now + (this.#o.ttlMs ?? 2 * HOUR), usedBy: null });
    return id;
  }
  redeem(id: string, patch: Sha256Digest, usedBy: string): ReplayRefusal | null {
    const c = this.#open.get(id);
    if (!c || c.patch !== patch || this.#o.clock.nowMs() >= c.until) return 'REPLAY_CHALLENGE_UNKNOWN';
    if (c.usedBy !== null && c.usedBy !== usedBy) return 'REPLAY_CHALLENGE_USED';
    c.usedBy = usedBy;
    return null;
  }
}
