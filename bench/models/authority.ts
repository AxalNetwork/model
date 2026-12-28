import { execFileSync } from 'node:child_process';
import { AxalError, decisionRefusal, deriveId, digestOf, isUtc, nowUtc, parseUtc, seal, validateRecord, type Clock, type Decision, type Sha256Digest, type Task } from '#shared';
import type { ModelEntry } from '../../src/inference/index.ts';
import { BUDGET_ACTION, type BudgetLedger, type Reservation } from '../../src/ledger/index.ts';

export const BENCH_PROJECT = 'studioos-engineering';
export const BENCH_REPOSITORY = 'AxalNetwork/model';
/** An approval for a machine and for files that sit on it. A week is enough, and old ones pile up. */
export const MAX_WINDOW_MS = 7 * 86_400_000;
export type BenchPurpose = 'hardware_benchmark' | 'candidate_evaluation';
/** Everything that an approval covers. A change of any field needs a new approval. */
export type BenchScope = {
  schemaVersion: 'axal.bench-scope/1'; purpose: BenchPurpose; repository: string; sourceSha: string;
  hardware: { profile: string; totalBytes: number };
  /** Digest of the whole plan: cases, rounds, order, limits. */ planDigest: Sha256Digest;
  /** Digest of the build that runs beside the model, or null when none may run. */ buildDigest: Sha256Digest | null;
  rateCardDigest: Sha256Digest;
  /** `entryDigest` covers the weights, template, quantization, context, licence decision and runtime version. */
  models: { modelId: string; entryDigest: Sha256Digest; weightsDigest: Sha256Digest; runtime: { name: string; version: string }; rightsDecisionId: string; rightsExpiresAt: string | null }[];
  maxCostMicros: number; notBefore: string; expiresAt: string;
};
export const scopeDigest = (s: BenchScope): Sha256Digest => digestOf(s);
export function scopeModels(entries: readonly ModelEntry[]): BenchScope['models'] {
  return entries.map((e) => {
    if (e.license.decisionId === null) throw new AxalError('RIGHTS_MISSING', `${e.id} has no rights decision`);
    return { modelId: e.id, entryDigest: digestOf(e), weightsDigest: e.weightsDigest, runtime: { ...e.runtime }, rightsDecisionId: e.license.decisionId, rightsExpiresAt: e.license.expiresAt };
  }).sort((a, b) => (a.modelId < b.modelId ? -1 : 1));
}

/** The record that a person signs. Its id comes from the scope, so it cannot stand for another one. */
export function scopeTask(scope: BenchScope, o: { policyVersion: string; createdAt: string }): Task {
  const digest = scopeDigest(scope);
  const id = deriveId('task', 'benchmark-scope', digest);
  return seal<'Task'>({
    kind: 'Task', id, project: BENCH_PROJECT, taskId: id, sourceSha: scope.sourceSha, policyVersion: o.policyVersion, createdAt: o.createdAt, links: [], actor: { type: 'agent', id: 'agent:benchmark', profile: null },
    taskType: 'benchmark', title: `Local model run: ${scope.purpose}`, objective: `Run ${scope.models.length} pinned local model(s) on one machine for ${scope.purpose}. Scope ${digest}`, parentTaskId: null, dependsOn: [], profile: 'benchmark', readPaths: ['bench/'], writePaths: [],
    preconditions: ['The weights are already on this machine.'], exclusions: ['No download.', 'No hosted call.', 'No serving and no promotion.'], acceptance: ['Every planned row is in the report.'],
    budget: { currency: 'USD', maxCostMicros: scope.maxCostMicros, maxInputTokens: 1_000_000_000, maxOutputTokens: 100_000_000, maxWallMs: 2_000_000_000, maxAttempts: 1 }, deadline: scope.expiresAt, riskTier: 'low', idempotencyKey: `benchmark:${digest}`,
  });
}

/** What the host's policy engine (#4) offers. `PolicyEngine` fits as it is. */
export interface BenchVerifier {
  /** Exactly this decision was admitted with a good signature and is not withdrawn. */ isAuthentic(decision: Decision): boolean;
  mayDecide(principalId: string, action: string): boolean;
  isRevoked(type: 'decision', id: string): boolean;
}
export type Revision = { sha: string; clean: boolean };
export type BenchApproval = { scope: BenchScope; task: Task; decision: Decision };
export type AuthorityOptions = {
  /** From the host program. It never comes from a configuration file or a command line. */ verifier: BenchVerifier;
  approval: BenchApproval; policyVersion: string; revision: () => Revision; clock: Clock;
};
/** What a report may say about its approval. It names no person. */
export type Verification = { purpose: BenchPurpose; scopeDigest: Sha256Digest; taskId: string; taskDigest: string; decisionDigest: string; sourceSha: string };
export type BenchAuthority = {
  readonly scope: BenchScope; readonly reference: Verification;
  /** Why work must stop now, or null. Ask before each cell and each batch. */ refusal(): string | null;
  /** Opens the budget with the signed decision. */ open(ledger: BudgetLedger): string;
};
const minted = new WeakSet<object>();
/** Only `authorizeBench` makes one, so a caller cannot build an object that claims to be verified. */
export function requireMinted(a: BenchAuthority): void { if (!minted.has(a)) throw new AxalError('AUTHORIZATION_NOT_VERIFIED', 'this authority was not checked here'); }

/** The first way in which a run differs from what was approved, or null. */
export function scopeDifference(signed: BenchScope, actual: BenchScope): string | null {
  const same = (f: (s: BenchScope) => unknown): boolean => digestOf(f(signed)) === digestOf(f(actual));
  if (!same((s) => s.purpose)) return 'PURPOSE_MISMATCH';
  if (!same((s) => [s.repository, s.sourceSha])) return 'SOURCE_MISMATCH';
  if (!same((s) => s.hardware)) return 'HARDWARE_MISMATCH';
  if (!same((s) => s.planDigest)) return 'PLAN_CHANGED';
  if (!same((s) => s.buildDigest)) return 'BUILD_CHANGED';
  if (!same((s) => s.models.map((m) => [m.modelId, m.weightsDigest]))) return 'MODEL_MISMATCH';
  if (!same((s) => s.models.map((m) => m.runtime))) return 'RUNTIME_MISMATCH';
  if (!same((s) => s.models)) return 'MODEL_MISMATCH';
  if (!same((s) => [s.maxCostMicros, s.rateCardDigest])) return 'BUDGET_CHANGED';
  return same((s) => s) ? null : 'SCOPE_CHANGED';
}

function approvalRefusal(o: Pick<AuthorityOptions, 'verifier' | 'approval' | 'policyVersion'>, now: string): string | null {
  const { scope, task, decision } = o.approval;
  if (!validateRecord(task, { project: BENCH_PROJECT, kind: 'Task' }).ok || !validateRecord(decision, { project: BENCH_PROJECT, kind: 'Decision' }).ok) return 'APPROVAL_INVALID';
  if (![scope.notBefore, scope.expiresAt].every(isUtc) || scope.expiresAt <= scope.notBefore || parseUtc(scope.expiresAt) - parseUtc(scope.notBefore) > MAX_WINDOW_MS) return 'WINDOW_INVALID';
  if (task.createdAt >= scope.expiresAt || scopeTask(scope, { policyVersion: task.policyVersion, createdAt: task.createdAt }).digest !== task.digest) return 'SCOPE_CHANGED';
  const refusal = decisionRefusal(decision, { subject: task, action: BUDGET_ACTION, policyVersion: o.policyVersion, now });
  if (refusal) return refusal === 'EXPIRED' ? 'RIGHTS_EXPIRED' : refusal;
  if (decision.decisionType !== 'budget' || decision.taskId !== task.id || decision.sourceSha !== scope.sourceSha) return 'SCOPE_MISMATCH';
  if (o.verifier.mayDecide(decision.actor.id, BUDGET_ACTION) !== true) return 'DECIDER_NOT_ALLOWED';
  if (o.verifier.isAuthentic(decision) !== true) return 'AUTHORIZATION_NOT_VERIFIED';
  // `false` and nothing else: an answer of undefined means that nobody looked.
  return scope.models.every((m) => o.verifier.isRevoked('decision', m.rightsDecisionId) === false) ? null : 'RIGHTS_WITHDRAWN';
}

/**
 * Checks a signed approval against what is about to run. It touches no runtime, so call it before the
 * first adapter is made. It throws the reason, or returns the only object that counts as verified.
 */
export function authorizeBench(o: AuthorityOptions, actual: BenchScope): BenchAuthority {
  // Private copies: a caller cannot change what was checked.
  const approval = structuredClone(o.approval);
  const refusal = (): string | null => {
    try {
      const now = nowUtc(o.clock);
      const wrong = approvalRefusal({ ...o, approval }, now);
      if (wrong) return wrong;
      if (now < approval.scope.notBefore) return 'NOT_YET_VALID';
      if (now >= approval.scope.expiresAt || approval.scope.models.some((m) => m.rightsExpiresAt !== null && now >= m.rightsExpiresAt)) return 'RIGHTS_EXPIRED';
      const r = o.revision();
      if (r.sha !== approval.scope.sourceSha || !/^[0-9a-f]{40}$/.test(r.sha) || /^0+$/.test(r.sha)) return 'SOURCE_MISMATCH';
      return r.clean === true ? null : 'SOURCE_DIRTY';
    } catch { return 'AUTHORITY_UNAVAILABLE'; }
  };
  const stop = refusal() ?? scopeDifference(approval.scope, actual);
  if (stop) throw new AxalError(stop, 'the approval does not cover this run');
  const { scope, task, decision } = approval;
  const authority: BenchAuthority = Object.freeze({
    scope, refusal, reference: Object.freeze({ purpose: scope.purpose, scopeDigest: scopeDigest(scope), taskId: task.id, taskDigest: task.digest, decisionDigest: decision.digest, sourceSha: scope.sourceSha }),
    open(ledger: BudgetLedger) { ledger.open({ task, decision, maxCalls: 100_000 }); return task.id; },
  });
  minted.add(authority);
  return authority;
}

/** The commit that is checked out, and whether the files are really that commit. Git does the work. */
export function gitRevision(root: string): Revision {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], { cwd: root, env, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  const sha = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  // `git status` believes the flags "assume unchanged" and "skip worktree", so a flagged file is not clean.
  const flagged = git('ls-files', '-v').split('\n').some((l) => l !== '' && !l.startsWith('H '));
  return { sha, clean: !flagged && git('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none').trim() === '' };
}

/** One paid piece of work as the report shows it, and the digest that the ledger keeps of it. */
export type PaidRow = { operation: string; model: string; evidence: Sha256Digest; costMicros: number | null };
/**
 * Whether a finished report really came from the approved run: the approval still verifies, and the host's
 * ledger holds exactly these rows. Editing "operator_statement" to "verified" in a file changes neither.
 */
export function confirmRun(o: Pick<AuthorityOptions, 'verifier' | 'approval' | 'policyVersion'> & { ledger: BudgetLedger }, claimed: Verification | null, startedAt: string, rows: readonly PaidRow[]): string[] {
  if (claimed === null) return ['AUTHORIZATION_NOT_VERIFIED'];
  try {
    const { scope, task, decision } = o.approval;
    // At the time of the run. An approval that has only run out since does not make a result wrong.
    const refusal = approvalRefusal(o, startedAt);
    if (refusal) return [refusal];
    if (startedAt < scope.notBefore || startedAt >= scope.expiresAt) return ['OUTSIDE_WINDOW'];
    const expected: Verification = { purpose: scope.purpose, scopeDigest: scopeDigest(scope), taskId: task.id, taskDigest: task.digest, decisionDigest: decision.digest, sourceSha: scope.sourceSha };
    if (digestOf(expected) !== digestOf(claimed)) return ['SCOPE_CHANGED'];
    const key = (operation: string, model: string | null, evidence: string | null, micros: number | null): string => digestOf([operation, model, evidence, micros]);
    const paid = o.ledger.attempts([task.id]).filter((r: Reservation) => r.startedAt !== null);
    if (paid.some((r) => r.startedAt! < scope.notBefore || r.startedAt! >= scope.expiresAt)) return ['OUTSIDE_WINDOW'];
    const left = paid.map((r) => key(r.operation, r.model, r.evidenceDigest, r.billedMicros)).sort();
    const shown = rows.map((r) => key(r.operation, r.model, r.evidence, r.costMicros)).sort();
    return digestOf(left) === digestOf(shown) ? [] : ['NOT_IN_LEDGER'];
  } catch { return ['AUTHORITY_UNAVAILABLE']; }
}
