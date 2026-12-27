/**
 * A judge outside the process of the code under test (#17, #26). The test runner of `trial.ts` shares a process with that
 * code, so its report can be forged. Here the code only answers questions. Every question runs in a new process and a new
 * folder. That process gets its own input and nothing else. The expected answers, the comparison and the way the process
 * ended stay on this side.
 */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AxalError, canonicalize, compileSchema, deriveId, digestOf, nowUtc, parseUtc, seal, sha256, toUtc, validateRecord, type Clock, type Issue, type OperationReceipt, type Sha256Digest } from '#shared';
import { attest, type Attestation, type Directory, type PolicyEngine, type Signer as PrincipalSigner } from '../../security/index.ts';
import { admit, executionSubject, type Admission, type AdmissionPolicy } from './admission.ts';
import type { ExecutionBackend, Isolation, StepResult } from './exec.ts';
import { readGuestFile, removeGuestFolder } from './guest-files.ts';
import { patchManifestOf, type BaseCommit, type CanonicalPatch } from './manifest.ts';
import type { Phase } from './trial.ts';
import { applyChange, changeDigest, scopeIssues, treeDigest, writeTree, type ChangeSet, type Tree } from './tree.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Probe {
  id: string;
  /** File in `drivers`. Its default export is `(input, load) => answer`. It must not hold an expected answer. */
  driver: string;
  input: Json;
  /** Never leaves the judge. */
  want: Json;
  /** What the base has to do. `differs` shows the defect, `agrees` is behaviour to keep, `any` is new behaviour. */
  before: 'differs' | 'agrees' | 'any';
}
export interface JudgePlan {
  id: string; base: Tree; drivers: Tree; probes: Probe[]; writePaths: string[]; protectedPaths: string[]; timeoutMs: number;
  /** Keeps short answers such as `true` from being guessed from the digests in a receipt. At least 32 characters. */
  salt: string;
}
export type AnswerOutcome = 'agrees' | 'differs' | 'threw' | 'no_answer';
export interface ProbeStep { phase: Phase; probe: string; status: StepResult['status']; exitCode: number | null; outcome: AnswerOutcome; /** Salted. */ answer: Sha256Digest | null }
export type JudgeVerdict = 'plan_invalid' | 'scope_violation' | 'refused' | 'incomplete' | 'baseline_broken' | 'not_reproduced' | 'not_repaired' | 'repaired';
export interface Judgement {
  schemaVersion: 'axal.judgement/1'; plan: Sha256Digest; judge: Sha256Digest; digests: { base: Sha256Digest; change: Sha256Digest; after: Sha256Digest | null };
  backend: { id: string; isolation: Isolation; probe: Sha256Digest | null }; admission: Admission; environment: Sha256Digest;
  /** The planned questions, in order. Each runs once on both sides. */
  inventory: string[]; steps: ProbeStep[]; verdict: JudgeVerdict; issues: Issue[]; startedAt: string; finishedAt: string;
}

const GUEST = readFileSync(new URL('./reporters/probe.mjs', import.meta.url), 'utf8');
const MAX_ANSWER = 1024 * 1024;
const MAX_PROBES = 200;
export const JUDGE_DIGEST: Sha256Digest = digestOf([...['./judge.ts', './exec.ts', './isolation.ts', './guest-files.ts', './tree.ts'].map((f) => sha256(readFileSync(new URL(f, import.meta.url), 'utf8'))), sha256(GUEST)]);
export const judgePlanDigest = (p: JudgePlan): Sha256Digest => digestOf({ id: p.id, base: treeDigest(p.base), drivers: treeDigest(p.drivers), probes: p.probes, writePaths: p.writePaths, protectedPaths: p.protectedPaths, timeoutMs: p.timeoutMs, salt: p.salt });
/** All code that a judgement runs. */
export const judgeSubject = (p: JudgePlan, change: ChangeSet): Sha256Digest => executionSubject(p.base, p.drivers, change);
const issue = (code: string, message: string, path = ''): Issue => ({ code, message, path });

/** A plan that a constant could satisfy, or that no defect is needed for, judges nothing. */
export function planIssues(p: JudgePlan): Issue[] {
  const out: Issue[] = [];
  if (!p.probes.length || p.probes.length > MAX_PROBES) out.push(issue('PROBE_COUNT', `a plan has 1 to ${MAX_PROBES} questions`));
  if (new Set(p.probes.map((x) => x.id)).size !== p.probes.length) out.push(issue('PROBE_REPEATED', 'two questions have one id'));
  if (p.salt.length < 32) out.push(issue('SALT_SHORT', 'the salt is too short'));
  if (!(Number.isSafeInteger(p.timeoutMs) && p.timeoutMs > 0 && p.timeoutMs <= 60_000)) out.push(issue('TIMEOUT_INVALID', 'a question may take up to a minute'));
  if (!p.probes.some((x) => x.before === 'differs')) out.push(issue('NOTHING_TO_REPAIR', 'no question shows a defect of the base'));
  const by = new Map<string, Probe[]>();
  for (const x of p.probes) {
    by.set(x.driver, [...(by.get(x.driver) ?? []), x]);
    if (!p.drivers.has(x.driver)) out.push(issue('DRIVER_MISSING', 'a question names a driver that the plan does not have', x.driver));
    try { canonicalize([x.input, x.want]); } catch { out.push(issue('PROBE_NOT_DATA', 'a question or its answer is not plain data', x.id)); }
  }
  if (out.length) return out;
  for (const [driver, list] of by) {
    if (new Set(list.map((x) => canonicalize(x.want))).size < 2) out.push(issue('CONSTANT_ANSWER', 'one constant would answer every question of this driver', driver));
    if (new Set(list.map((x) => canonicalize(x.input))).size !== list.length) out.push(issue('PROBE_REPEATED', 'a driver gets the same input twice', driver));
  }
  return out;
}

const answerIssues = compileSchema({ type: 'object', additionalProperties: false, required: ['format', 'nonce', 'outcome', 'output'], properties: { format: { const: 'axal.answer/1' }, nonce: { type: 'string' }, outcome: { enum: ['returned', 'threw'] }, output: {} } });

type Said = { nonce: string; outcome: 'returned' | 'threw'; output: Json };
function readAnswer(text: string | null, nonce: string): Said | null {
  let v: unknown;
  try { v = JSON.parse(text ?? ''); } catch { return null; }
  return answerIssues(v).length || (v as Said).nonce !== nonce ? null : v as Said;
}

export interface JudgeOptions { backend: ExecutionBackend; policy: AdmissionPolicy; clock: Clock; /** Must not be guessable. Each question gets its own. */ nonce(): string; signal?: AbortSignal }

export async function judgeChange(p: JudgePlan, change: ChangeSet, o: JudgeOptions): Promise<Judgement> {
  const startedAt = nowUtc(o.clock);
  const digests: Judgement['digests'] = { base: treeDigest(p.base), change: changeDigest(change), after: null };
  const steps: ProbeStep[] = [];
  let admission: Admission = { admitted: false, code: 'NOT_CHECKED' };
  const finish = (verdict: JudgeVerdict, issues: Issue[]): Judgement => ({
    schemaVersion: 'axal.judgement/1', plan: judgePlanDigest(p), judge: JUDGE_DIGEST, digests, backend: { id: o.backend.id, isolation: o.backend.isolation, probe: o.policy.probe ? digestOf(o.policy.probe) : null }, admission,
    environment: digestOf(o.backend.environment()), inventory: p.probes.map((x) => x.id), steps, verdict, issues: issues.slice(0, 200), startedAt, finishedAt: nowUtc(o.clock),
  });
  const plan = planIssues(p);
  if (plan.length) return finish('plan_invalid', plan);
  let after: Tree;
  try {
    const scope = scopeIssues(change, p);
    if (scope.length) return finish('scope_violation', scope);
    after = applyChange(p.base, change);
  } catch (e) {
    if (e instanceof AxalError) return finish('scope_violation', [issue(e.code, e.message)]);
    throw e;
  }
  digests.after = treeDigest(after);
  admission = await admit({ subject: judgeSubject(p, change), caseId: p.id }, o.backend, o.policy, o.clock);
  if (!admission.admitted) return finish('refused', [issue(admission.code, 'this code may not run here')]);

  const used = new Set<string>();
  const ask = async (phase: Phase, tree: Tree, x: Probe): Promise<void> => {
    const nonce = o.nonce();
    if (nonce.length < 16 || used.has(nonce)) throw new AxalError('NONCE_INVALID', 'every question needs its own long nonce');
    used.add(nonce);
    const dir = mkdtempSync(join(tmpdir(), 'axal-judge-'));
    const [root, out] = [join(dir, 'tree'), join(dir, 'out')];
    const [request, answer] = [join(out, 'request.json'), join(out, 'answer.json')];
    try {
      mkdirSync(root); mkdirSync(out);
      writeTree(root, tree);
      writeTree(join(out, 'driver'), p.drivers);
      writeFileSync(join(out, 'probe.mjs'), GUEST);
      writeFileSync(request, JSON.stringify({ nonce, driver: join(out, 'driver', x.driver), input: x.input }));
      writeFileSync(answer, '', { flag: 'wx' });
      const made = lstatSync(answer, { bigint: true }).ino;
      const step = await o.backend.run(root, out, { argv: ['node', '--no-warnings', join(out, 'probe.mjs'), request, answer], cwd: '', env: {}, timeoutMs: p.timeoutMs, maxOutputBytes: 64 * 1024 }, o.signal);
      // How it ended is seen from outside. An answer from a process that did not end well is no answer.
      const text = step.status === 'exited' && step.exitCode === 0 && lstatSync(answer, { bigint: true, throwIfNoEntry: false })?.ino === made ? readGuestFile(answer, MAX_ANSWER) : null;
      const said = readAnswer(text, nonce);
      steps.push({
        phase, probe: x.id, status: step.status, exitCode: step.exitCode,
        outcome: !said ? 'no_answer' : said.outcome === 'threw' ? 'threw' : canonicalize(said.output) === canonicalize(x.want) ? 'agrees' : 'differs',
        answer: said?.outcome === 'returned' ? digestOf([p.salt, x.id, said.output]) : null,
      });
    } finally { removeGuestFolder(dir); }
  };
  for (const x of p.probes) await ask('before', p.base, x);
  for (const x of p.probes) await ask('after', after, x);

  const found = (phase: Phase, bad: (s: ProbeStep, x: Probe) => boolean, code: string, message: string): Issue[] => p.probes.flatMap((x) => {
    const s = steps.find((y) => y.phase === phase && y.probe === x.id)!;
    return bad(s, x) ? [issue(code, message, `${phase}/${x.id}`)] : [];
  });
  const open = (['before', 'after'] as const).flatMap((phase) => found(phase, (s) => s.outcome === 'no_answer', 'NO_ANSWER', 'the process gave no answer, or did not end by itself with code 0'));
  if (open.length) return finish('incomplete', open);
  const broken = found('before', (s, x) => x.before === 'agrees' && s.outcome !== 'agrees', 'BASELINE_RED', 'this is already wrong without the change');
  if (broken.length) return finish('baseline_broken', broken);
  // A crash is not the reported defect.
  const notShown = found('before', (s, x) => x.before === 'differs' && s.outcome !== 'differs', 'NOT_REPRODUCED', 'the base does not give a wrong answer here');
  if (notShown.length) return finish('not_reproduced', notShown);
  const wrong = found('after', (s) => s.outcome !== 'agrees', 'STILL_WRONG', 'the changed code gives another answer');
  return wrong.length ? finish('not_repaired', wrong) : finish('repaired', []);
}

// ── The signed form ──

export interface JudgementSubject { schemaVersion: 'axal.judgement-receipt/1'; patchDigest: Sha256Digest; step: 'judge'; candidateTree: string; judgement: Judgement; policyVersion: string; /** From the verifier, for this patch. */ challenge: string; expiresAt: string }
export interface JudgementReceipt { record: OperationReceipt; attestation: Attestation; subject: JudgementSubject }
export interface JudgeRequest { plan: JudgePlan; base: BaseCommit; change: ChangeSet; challenge: string; project: string; taskId: string; policyVersion: string }
const HOUR = 3_600_000;

/** Judges from the base commit and signs what happened, also when the change failed. */
export async function attestJudgement(q: JudgeRequest, o: JudgeOptions & { signer: PrincipalSigner; ttlMs?: number }): Promise<{ receipt: JudgementReceipt; patch: CanonicalPatch }> {
  const patch = patchManifestOf(q.base, q.change);
  if (treeDigest(patch.text) !== treeDigest(q.plan.base)) throw new AxalError('BASE_MISMATCH', 'the plan was made for other files than the base commit has');
  const judgement = await judgeChange(q.plan, q.change, o);
  const subject: JudgementSubject = { schemaVersion: 'axal.judgement-receipt/1', patchDigest: patch.digest, step: 'judge', candidateTree: patch.candidate.tree, judgement, policyVersion: q.policyVersion, challenge: q.challenge, expiresAt: toUtc(parseUtc(judgement.finishedAt) + (o.ttlMs ?? HOUR)) };
  const passed = judgement.verdict === 'repaired';
  const known = passed || ['baseline_broken', 'not_reproduced', 'not_repaired'].includes(judgement.verdict);
  const id = deriveId('rcp', digestOf(subject));
  const record = seal<'OperationReceipt'>({
    kind: 'OperationReceipt', id, project: q.project, taskId: q.taskId, sourceSha: patch.base.sha, policyVersion: q.policyVersion, createdAt: nowUtc(o.clock), actor: { type: 'tool', id: o.signer.principalId, profile: null }, links: [],
    operation: 'trial.judge', idempotencyKey: `judge:${id}`, attempt: 1, status: passed ? 'succeeded' : known ? 'failed' : 'unknown', effect: 'none', startedAt: judgement.startedAt, finishedAt: judgement.finishedAt, authorization: null, fence: null,
    inputDigest: digestOf(subject), outputDigest: digestOf(judgement), exitCode: passed ? 0 : null, cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null },
    error: passed ? null : { code: judgement.issues[0]?.code ?? 'JUDGE_FAILED', message: `the judge ended as ${judgement.verdict}`, retryable: false }, evidenceState: known ? 'observed' : 'unavailable',
  });
  return { receipt: { record, attestation: attest(o.signer, { purpose: 'receipt', project: q.project, digest: record.digest }, o.clock), subject }, patch };
}

export const JUDGE_REFUSALS = ['JUDGE_INVALID', 'JUDGE_FORGED', 'JUDGE_SIGNER_NOT_ALLOWED', 'JUDGE_OTHER_PATCH', 'JUDGE_OTHER_PLAN', 'JUDGE_OTHER_JUDGE', 'JUDGE_OTHER_POLICY', 'JUDGE_OTHER_CHALLENGE', 'JUDGE_STALE', 'JUDGE_NOT_ISOLATED', 'JUDGE_INCOMPLETE', 'JUDGE_NOT_PASSED'] as const;
export type JudgeRefusal = (typeof JUDGE_REFUSALS)[number];

const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max });
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const orNull = (s: object) => ({ anyOf: [s, { type: 'null' }] });
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const subjectIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.judgement-receipt/1' }, patchDigest: digest, step: { const: 'judge' }, candidateTree: { type: 'string', pattern: '^[0-9a-f]{40}$' }, policyVersion: text(100), challenge: text(200), expiresAt: text(40),
  judgement: closed({
    schemaVersion: { const: 'axal.judgement/1' }, plan: digest, judge: digest, digests: closed({ base: digest, change: digest, after: orNull(digest) }), backend: closed({ id: text(100), isolation: { enum: ['none', 'namespace', 'external'] }, probe: orNull(digest) }),
    admission: { type: 'object' }, environment: digest, inventory: { type: 'array', maxItems: MAX_PROBES, items: text(200) },
    steps: { type: 'array', maxItems: 2 * MAX_PROBES, items: closed({ phase: { enum: ['before', 'after'] }, probe: text(200), status: text(40), exitCode: orNull({ type: 'integer' }), outcome: { enum: ['agrees', 'differs', 'threw', 'no_answer'] }, answer: orNull(digest) }) },
    verdict: text(40), issues: { type: 'array', maxItems: 200 }, startedAt: text(40), finishedAt: text(40),
  }),
}));

/** Made by the verifier from its own plan and its own copy of the change, never from the receipt. */
export interface JudgeExpectation {
  plan: JudgePlan; patch: Pick<CanonicalPatch, 'digest' | 'candidate'>; change: Sha256Digest; policyVersion: string; challenge: string; now: string;
  /** Isolations that count. `none` is only for code that a person reviewed. */
  isolation: readonly Isolation[]; maxAgeMs?: number;
}

/** Why this judgement does not show that the change passed, or an empty list. Ask again at every use. */
export function verifyJudgement(evidence: JudgementReceipt, want: JudgeExpectation, by: { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; authorId: string; taskId: string }): JudgeRefusal[] {
  const { record: r, attestation, subject: s } = evidence ?? {};
  try { if (!r || subjectIssues(s).length || !validateRecord(r, { kind: 'OperationReceipt', project: by.engine.project }).ok) return ['JUDGE_INVALID']; } catch { return ['JUDGE_INVALID']; }
  const [judge, author] = [by.engine.directory.get(r.actor.id), by.engine.directory.get(by.authorId)];
  if (r.actor.type !== 'tool' || !judge?.active || !judge.roles.includes('test') || !author || judge.id === author.id || judge.controller === author.controller) return ['JUDGE_SIGNER_NOT_ALLOWED'];
  if (by.engine.signatureRefusal(attestation, { purpose: 'receipt', digest: r.digest, principalId: r.actor.id })) return ['JUDGE_FORGED'];
  const j = s.judgement;
  if (digestOf(s) !== r.inputDigest || digestOf(j) !== r.outputDigest || r.operation !== 'trial.judge' || r.taskId !== by.taskId || r.policyVersion !== s.policyVersion) return ['JUDGE_FORGED'];
  const out = new Set<JudgeRefusal>();
  const must = (ok: boolean, code: JudgeRefusal): void => { if (!ok) out.add(code); };
  must(s.patchDigest === want.patch.digest && s.candidateTree === want.patch.candidate.tree && j.digests.change === want.change, 'JUDGE_OTHER_PATCH');
  must(j.plan === judgePlanDigest(want.plan) && j.digests.base === treeDigest(want.plan.base) && !planIssues(want.plan).length, 'JUDGE_OTHER_PLAN');
  must(j.judge === JUDGE_DIGEST, 'JUDGE_OTHER_JUDGE');
  must(s.policyVersion === want.policyVersion, 'JUDGE_OTHER_POLICY');
  must(s.challenge === want.challenge, 'JUDGE_OTHER_CHALLENGE');
  let age = NaN;
  try { age = parseUtc(want.now) - parseUtc(j.finishedAt); must(parseUtc(want.now) < parseUtc(s.expiresAt) && parseUtc(j.startedAt) <= parseUtc(j.finishedAt), 'JUDGE_STALE'); } catch { /* no time */ }
  must(age >= -5000 && age <= (want.maxAgeMs ?? HOUR), 'JUDGE_STALE');
  must(want.isolation.includes(j.backend.isolation) && (j.admission as Admission).admitted === true && (j.backend.isolation === 'none' || j.backend.probe !== null), 'JUDGE_NOT_ISOLATED');
  // The word in the receipt is not enough: every planned question has to be there once on both sides, and to carry it.
  const planned = (['before', 'after'] as const).flatMap((phase) => want.plan.probes.map((x) => `${phase}/${x.id}`));
  must(canonicalize(j.inventory) === canonicalize(want.plan.probes.map((x) => x.id)) && canonicalize(j.steps.map((x) => `${x.phase}/${x.probe}`)) === canonicalize(planned), 'JUDGE_INCOMPLETE');
  const wanted = new Map(want.plan.probes.map((x) => [x.id, x]));
  for (const x of j.steps) {
    const p = wanted.get(x.probe);
    must(p !== undefined && x.status === 'exited' && x.exitCode === 0 && x.outcome !== 'no_answer', 'JUDGE_INCOMPLETE');
    if (!p) continue;
    const right = digestOf([want.plan.salt, p.id, p.want]);
    must(x.phase === 'after' ? x.outcome === 'agrees' : p.before === 'any' || x.outcome === p.before, 'JUDGE_NOT_PASSED');
    must(x.outcome === 'agrees' ? x.answer === right : x.answer !== right, 'JUDGE_NOT_PASSED');
  }
  must(j.verdict === 'repaired' && !j.issues.length && r.status === 'succeeded' && r.exitCode === 0 && r.evidenceState === 'observed', 'JUDGE_NOT_PASSED');
  return [...out];
}
