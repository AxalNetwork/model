/** Independent review: a fresh reader, a clean replay, hidden tests, and a verdict bound to exact inputs. */
import { AxalError, deriveId, digestOf, nowUtc, toUtc, type Clock, type Sha256Digest } from '#shared';
import { applyChange, changeDigest, dependencyIssues, harnessIssues, migrationIssues, outcomeDigest, runTrial, scopeIssues, secretIssues, signBody, signatureIssue, treeDigest, weakenedTests, type AdmissionPolicy, type ChangeSet, type ExecutionBackend, type KeyResolver, type Signed, type Signer, type TestPlan, type Tree, type TrialCase, type TrialManifest } from '../runner/index.ts';
import { independenceOf, type IdentityRefusal, type Independence, type Party, type PrincipalLookup } from './identity.ts';
import { securityFindings, sensitiveChanges, type Finding, type SecurityPolicy } from './security.ts';

/**
 * Everything the reviewer starts from. The author's explanation is not here: only its digest is, so that
 * the first verdict comes from the evidence. `revealNotes` opens it afterwards.
 */
export interface ReviewPacket {
  schemaVersion: 'axal.review-packet/1';
  task: string;
  author: Party;
  case: TrialCase;
  change: ChangeSet;
  policyVersion: string;
  /** Digest of the decision that allowed this work. */
  authorization: Sha256Digest;
  authorReceipt: Signed<TrialManifest>;
  authorNotes: Sha256Digest | null;
  /** Commitment to the hidden tests, fixed before the change was written. */
  hiddenCommitment: Sha256Digest;
}

export interface HiddenSuite { files: Tree; tests: TestPlan; mustFailBefore: string[]; mustPassAfter: string[]; salt: string }
/** Kept by the reviewer. A writer that could read it would only have to satisfy it. */
export type HiddenProvider = (commitment: Sha256Digest) => Promise<HiddenSuite | null>;
export const hiddenCommitment = (s: HiddenSuite): Sha256Digest => digestOf({ files: treeDigest(s.files), tests: s.tests, mustFailBefore: s.mustFailBefore, mustPassAfter: s.mustPassAfter, salt: s.salt });

export type Verdict = 'accept' | 'reject' | 'insufficient_evidence';
export interface ReviewCheck { name: string; status: 'passed' | 'failed' | 'unavailable'; evidence: Sha256Digest | null }
/** Every check of a complete review, once. A review that misses one has not finished. */
export const REVIEW_CHECKS = ['author evidence', 'current base', 'scope', 'tests, dependencies and migrations', 'security patterns', 'clean-room replay', 'hidden tests'] as const;
export interface Bindings { /** The task, its visible tests and its limits. */ case: Sha256Digest; change: Sha256Digest; base: Sha256Digest; conditions: Sha256Digest | null; policyVersion: string; authorization: Sha256Digest; hidden: Sha256Digest }
export interface ReviewRecord {
  schemaVersion: 'axal.review/1';
  reviewId: string;
  author: Party;
  reviewer: Party;
  /** What kind of review this is. A session review never counts as formal approval; see `standing`. */
  independence: Independence;
  verdict: Verdict;
  reasons: string[];
  checks: ReviewCheck[];
  findings: Finding[];
  sensitivePaths: string[];
  bindings: Bindings;
  replay: Sha256Digest | null;
  createdAt: string;
  expiresAt: string;
  limitations: string[];
}

export interface ReviewOptions {
  reviewer: Party;
  directory: PrincipalLookup;
  /** The reviewer's own backend and policy. Sharing the author's would repeat the author's mistake. */
  backend: ExecutionBackend;
  policy: AdmissionPolicy;
  clock: Clock;
  signer: Signer;
  runnerKeys: KeyResolver;
  hidden: HiddenProvider;
  security: SecurityPolicy;
  /** The base that the change would land on now. */
  currentBase: () => Tree;
  ttlMs?: number;
}
export type ReviewResult = { ok: true; review: Signed<ReviewRecord>; replay: TrialManifest | null } | { ok: false; code: IdentityRefusal };

/** Another task, weaker visible tests or wider write paths make another case, so a verdict does not carry over. */
export const caseDigest = (c: TrialCase, task: string): Sha256Digest => digestOf({
  id: c.id, task, base: treeDigest(c.base), oracle: treeDigest(c.oracle), oracleTests: c.oracleTests, neighborTests: c.neighborTests, checks: c.checks,
  mustFailBefore: c.mustFailBefore, mustPassAfter: c.mustPassAfter, writePaths: c.writePaths, protectedPaths: c.protectedPaths, migration: c.migration,
});

const normal = (line: string): string => line.trim().replace(/\s+/g, ' ');
/**
 * Whether a change repeats hidden tests: the name of one, or two of their longer lines. Lines that the author could
 * see in the tree or in the visible tests do not count. A copy in other words is not found.
 */
export function repeatsHiddenTests(suite: HiddenSuite, change: ChangeSet, visible: readonly Tree[]): boolean {
  const known = new Set(visible.flatMap((t) => [...t.values()]).flatMap((text) => text.split('\n').map(normal)));
  const seen = [...known].join('\n');
  const lines = new Set([...suite.files.values()].flatMap((text) => text.split('\n').map(normal)).filter((l) => l.length >= 24 && !known.has(l) && !l.startsWith('import ')));
  const names = [...suite.mustFailBefore, ...suite.mustPassAfter].flatMap((n) => n.split(' > ')).filter((n) => n.length >= 16 && !seen.includes(n));
  const text = change.changes.map((c) => `${c.path}\n${c.after ?? ''}`).join('\n');
  const added = new Set(text.split('\n').map(normal));
  return names.some((n) => text.includes(n)) || [...lines].filter((l) => added.has(l)).length >= 2;
}

const DAY = 24 * 60 * 60 * 1000;

export async function reviewChange(packet: ReviewPacket, o: ReviewOptions): Promise<ReviewResult> {
  const identity = independenceOf(packet.author, o.reviewer, o.directory);
  if (!identity.ok) return { ok: false, code: identity.code };
  const checks: ReviewCheck[] = [];
  const findings: Finding[] = [];
  const reasons = new Set<string>();
  const check = (name: string, status: ReviewCheck['status'], evidence: Sha256Digest | null = null): void => { checks.push({ name, status, evidence }); };
  const found = (code: string, severity: Finding['severity'], message: string, path = ''): void => { findings.push({ code, severity, message, path, line: null }); };
  const { case: c, change } = packet;
  const bindings: Bindings = { case: caseDigest(c, packet.task), change: changeDigest(change), base: treeDigest(c.base), conditions: null, policyVersion: packet.policyVersion, authorization: packet.authorization, hidden: packet.hiddenCommitment };

  // 1. The author's evidence must be genuine and about this change.
  const receipt = packet.authorReceipt;
  const forged = signatureIssue(receipt, o.runnerKeys);
  if (forged) found(forged.code, 'critical', forged.message);
  else if (receipt.body.digests.change !== bindings.change || receipt.body.digests.base !== bindings.base || receipt.body.digests.oracle !== treeDigest(c.oracle) || receipt.body.caseId !== c.id) found('RECEIPT_MISMATCH', 'critical', 'the receipt is about another change, base or oracle');
  check('author evidence', findings.length ? 'failed' : 'passed', receipt.digest);

  // 2. The base must still be the one it would land on.
  const fresh = treeDigest(o.currentBase()) === bindings.base && change.baseTree === bindings.base;
  if (!fresh) found('STALE_BASE', 'high', 'the target moved after the change was written');
  check('current base', fresh ? 'passed' : 'failed');

  // 3. Scope and security, recomputed from the text. The author's own results are not used.
  const scope = scopeIssues(change, c);
  for (const i of scope) found(i.code, 'high', i.message, i.path);
  let after: Tree | null = null;
  try { after = applyChange(c.base, change); } catch (e) { if (!(e instanceof AxalError)) throw e; found(e.code, 'high', e.message); }
  check('scope', scope.length || !after ? 'failed' : 'passed');
  if (after) {
    const text = [...weakenedTests(c.base, change), ...harnessIssues(c.base, change), ...dependencyIssues(c.base, after, change), ...secretIssues(change), ...(c.migration ? migrationIssues(after, change, c.migration) : [])];
    for (const i of text) found(i.code, i.code === 'TEST_WEAKENED' ? 'critical' : 'high', i.message, i.path);
    const security = securityFindings(c.base, change, o.security);
    findings.push(...security);
    check('tests, dependencies and migrations', text.length ? 'failed' : 'passed');
    check('security patterns', security.some((f) => f.severity === 'high' || f.severity === 'critical') ? 'failed' : 'passed');
  }

  // 4. Clean-room replay. Skipped when the text already failed, so refused code is never run.
  const blocked = (): boolean => findings.some((f) => f.severity === 'high' || f.severity === 'critical');
  let replay: TrialManifest | null = null;
  const run = { backend: o.backend, policy: o.policy, clock: o.clock };
  if (blocked()) { check('clean-room replay', 'unavailable'); check('hidden tests', 'unavailable'); } else {
    replay = await runTrial(c, change, run);
    bindings.conditions = replay.conditions;
    const evidence = digestOf(replay);
    let replayPassed = false;
    if (replay.verdict === 'refused' || replay.verdict === 'incomplete') { reasons.add(`REPLAY_${replay.verdict.toUpperCase()}`); check('clean-room replay', 'unavailable', evidence); } else if (replay.verdict !== 'repaired') {
      found(`REPLAY_${replay.verdict.toUpperCase()}`, 'high', 'the replay did not reproduce a repair');
      check('clean-room replay', 'failed', evidence);
    } else if (outcomeDigest(replay) !== outcomeDigest(receipt.body)) {
      // Another toolchain is a reason to look again. The same toolchain with another result is a contradiction.
      if (replay.conditions !== receipt.body.conditions || replay.runnerDigest !== receipt.body.runnerDigest) { reasons.add('ENVIRONMENT_DIFFERS'); check('clean-room replay', 'unavailable', evidence); } else { found('REPLAY_DIVERGED', 'critical', 'the author reported another result under the same conditions'); check('clean-room replay', 'failed', evidence); }
    } else {
      replayPassed = true;
      check('clean-room replay', 'passed', evidence);
    }

    // 5. Hidden tests. Findings say how many failed and never which, because the author reads them.
    const suite = replayPassed ? await o.hidden(packet.hiddenCommitment) : null;
    if (!replayPassed) check('hidden tests', 'unavailable');
    else if (!suite) { reasons.add('HIDDEN_TESTS_MISSING'); check('hidden tests', 'unavailable'); } else if (hiddenCommitment(suite) !== packet.hiddenCommitment || suite.mustPassAfter.length === 0) {
      found('HIDDEN_TESTS_CHANGED', 'critical', 'the hidden tests are not the committed ones');
      check('hidden tests', 'failed');
    } else if (repeatsHiddenTests(suite, change, [c.base, c.oracle])) {
      found('HIDDEN_TESTS_LEAKED', 'critical', 'the change repeats text of the hidden tests');
      check('hidden tests', 'failed');
    } else {
      const m = await runTrial({ ...c, oracle: suite.files, oracleTests: suite.tests, mustFailBefore: suite.mustFailBefore, mustPassAfter: suite.mustPassAfter, neighborTests: null, checks: [] }, change, run);
      const ok = m.verdict === 'repaired';
      if (!ok && (m.verdict === 'refused' || m.verdict === 'incomplete' || m.verdict === 'baseline_broken' || m.verdict === 'not_reproduced')) reasons.add('HIDDEN_TESTS_INCONCLUSIVE');
      else if (!ok) found('HIDDEN_TESTS_FAILED', 'high', `${m.steps.find((s) => s.phase === 'after')?.tests?.failed ?? 0} hidden tests fail`);
      check('hidden tests', ok ? 'passed' : reasons.has('HIDDEN_TESTS_INCONCLUSIVE') ? 'unavailable' : 'failed', digestOf(m));
    }
  }

  const sensitive = sensitiveChanges(change, o.security);
  if (sensitive.length && !o.reviewer.principalId.startsWith('human:')) reasons.add('HUMAN_SECURITY_REVIEW_REQUIRED');
  for (const f of findings) if (f.severity === 'high' || f.severity === 'critical') reasons.add(f.code);
  const verdict: Verdict = blocked() ? 'reject' : reasons.size > 0 || checks.some((k) => k.status !== 'passed') ? 'insufficient_evidence' : 'accept';
  const createdAt = nowUtc(o.clock);
  const record: ReviewRecord = {
    schemaVersion: 'axal.review/1', reviewId: deriveId('review', bindings, o.reviewer, createdAt), author: packet.author, reviewer: o.reviewer, independence: identity.independence, verdict, reasons: [...reasons].sort(), checks, findings,
    sensitivePaths: sensitive, bindings, replay: replay && digestOf(replay), createdAt, expiresAt: toUtc(o.clock.nowMs() + (o.ttlMs ?? DAY)),
    limitations: [
      ...(identity.independence === 'independent_session' ? ['Author and reviewer have the same controller. This is not formal independent approval.'] : []),
      'Security patterns are heuristics.', 'An accepted review is not product CI, a merge or a release.',
    ],
  };
  return { ok: true, review: signBody(record, o.signer), replay };
}

/** Opens the author's explanation, but only against a verdict that is already signed. */
export function revealNotes(packet: ReviewPacket, review: Signed<ReviewRecord>, keys: KeyResolver, notes: string): string {
  if (signatureIssue(review, keys) || review.body.bindings.change !== changeDigest(packet.change)) throw new AxalError('VERDICT_FIRST', 'record a verdict on this change first');
  if (digestOf(notes) !== packet.authorNotes) throw new AxalError('SUBJECT_CHANGED', 'these are not the notes that were committed');
  return notes;
}
