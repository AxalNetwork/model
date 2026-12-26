/** Reproduce, change, replay, compare. The same commands run on both sides in fresh folders. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AxalError, canonicalize, deriveId, digestOf, nowUtc, sha256, type Clock, type Issue, type Sha256Digest } from '#shared';
import { admit, executionSubject, type Admission, type AdmissionPolicy } from './admission.ts';
import { dependencyIssues, harnessIssues, migrationIssues, secretIssues, weakenedTests, type MigrationPlan } from './checks.ts';
import { MODULES, type Command, type Environment, type ExecutionBackend, type StepResult } from './exec.ts';
import { removeGuestFolder } from './guest-files.ts';
import { NODE_REPORTER, PYTHON_REPORTER, completenessIssues, readReport, testCommand, type AssertionRow, type TestPlan } from './reports.ts';
import { applyChange, changeDigest, overlay, scopeIssues, treeDigest, writeTree, type ChangeSet, type Tree } from './tree.ts';

export interface TrialCase {
  id: string;
  base: Tree;
  /** Placed over the tree after the change, so a change can never replace its own judge. */
  oracle: Tree;
  oracleTests: TestPlan;
  /** Existing tests near the change. They pass before and must pass after. */
  neighborTests: TestPlan | null;
  /** Typecheck, build, drift: commands that must exit with zero on both sides. */
  checks: { name: string; command: Command }[];
  mustFailBefore: string[];
  mustPassAfter: string[];
  writePaths: string[];
  protectedPaths: string[];
  migration: MigrationPlan | null;
  /** What test selection could not see, for example an unresolved import. */
  selectionGaps: string[];
}

export type TrialVerdict = 'refused' | 'scope_violation' | 'incomplete' | 'baseline_broken' | 'not_reproduced' | 'unsafe_change' | 'not_repaired' | 'regressed' | 'repaired';
export type Phase = 'before' | 'after';
export interface StepRecord {
  phase: Phase;
  name: string;
  kind: 'oracle' | 'neighbors' | 'check';
  argv: string[];
  cwd: string;
  envNames: string[];
  timeoutMs: number;
  result: Omit<StepResult, 'tail'>;
  tests: { passed: number; failed: number; skipped: number; assertions: { id: string; outcome: AssertionRow['outcome'] }[]; assertionsDigest: Sha256Digest; listed: number; failedNames: string[] } | null;
  issues: Issue[];
}
export interface TrialManifest {
  schemaVersion: 'axal.trial/1';
  trialId: string;
  caseId: string;
  backend: { id: string; isolation: ExecutionBackend['isolation']; probe: Sha256Digest | null };
  admission: Admission;
  environment: Environment;
  lockDigest: Sha256Digest | null;
  runnerDigest: Sha256Digest;
  digests: { base: Sha256Digest; oracle: Sha256Digest; change: Sha256Digest; after: Sha256Digest | null };
  changedPaths: string[];
  /** Digest of everything that both phases must share. Null when nothing ran. */
  conditions: Sha256Digest | null;
  startedAt: string;
  finishedAt: string;
  steps: StepRecord[];
  changeIssues: Issue[];
  selectionGaps: string[];
  verdict: TrialVerdict;
  issues: Issue[];
}

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_LISTED = 500;
const read = (url: string): string => readFileSync(new URL(url, import.meta.url), 'utf8');
/** Identifies the harness itself. A replay with another harness is not the same measurement. */
export const RUNNER_DIGEST: Sha256Digest = digestOf(['./trial.ts', './exec.ts', './reports.ts', './checks.ts', './tree.ts', './isolation.ts', './guest-files.ts'].map((f) => sha256(read(f))).concat([sha256(NODE_REPORTER), sha256(PYTHON_REPORTER)]));
const lockDigest = (): Sha256Digest | null => { const p = join(MODULES, '..', 'package-lock.json'); return existsSync(p) ? sha256(readFileSync(p)) : null; };
const issue = (code: string, message: string, path = ''): Issue => ({ code, message, path });

interface Ran { record: StepRecord; rows: AssertionRow[] }

export interface TrialOptions { backend: ExecutionBackend; policy: AdmissionPolicy; clock: Clock; signal?: AbortSignal; /** Sees every step with the names of its tests, which the manifest leaves out. */ onStep?: (record: StepRecord, rows: readonly AssertionRow[]) => void }

export async function runTrial(c: TrialCase, change: ChangeSet, { backend, policy, clock, signal, onStep }: TrialOptions): Promise<TrialManifest> {
  const startedAt = nowUtc(clock);
  const environment = backend.environment();
  const digests: TrialManifest['digests'] = { base: treeDigest(c.base), oracle: treeDigest(c.oracle), change: changeDigest(change), after: null };
  const steps: StepRecord[] = [];
  let admission: Admission = { admitted: false, code: 'NOT_CHECKED' };
  let changeIssues: Issue[] = [];
  let conditions: Sha256Digest | null = null;

  const finish = (verdict: TrialVerdict, issues: Issue[]): TrialManifest => {
    const manifest: TrialManifest = {
      schemaVersion: 'axal.trial/1', trialId: deriveId('trial', c.id, digests, startedAt), caseId: c.id,
      backend: { id: backend.id, isolation: backend.isolation, probe: policy.probe ? digestOf(policy.probe) : null }, admission, environment, lockDigest: lockDigest(), runnerDigest: RUNNER_DIGEST,
      digests, changedPaths: change.changes.map((x) => x.path).sort(), conditions, startedAt, finishedAt: nowUtc(clock), steps, changeIssues, selectionGaps: c.selectionGaps, verdict, issues: issues.slice(0, 200),
    };
    if (Buffer.byteLength(canonicalize(manifest)) > MAX_MANIFEST_BYTES) throw new AxalError('MANIFEST_TOO_LARGE', 'the trial manifest exceeds its limit');
    return manifest;
  };

  // The change is judged as text first. Nothing runs if it leaves its scope.
  let after: Tree;
  try {
    const scope = scopeIssues(change, c);
    for (const x of change.changes) if (c.oracle.has(x.path)) scope.push(issue('ORACLE_TOUCHED', 'the change edits a file of its own judge', x.path));
    if (scope.length) return finish('scope_violation', scope);
    after = applyChange(c.base, change);
  } catch (e) {
    if (e instanceof AxalError) return finish('scope_violation', [issue(e.code, e.message)]);
    throw e;
  }
  digests.after = treeDigest(after);
  changeIssues = [...weakenedTests(c.base, change), ...harnessIssues(c.base, change), ...dependencyIssues(c.base, after, change), ...secretIssues(change), ...(c.migration ? migrationIssues(after, change, c.migration) : [])];

  admission = await admit({ subject: executionSubject(c.base, c.oracle, change), caseId: c.id }, backend, policy, clock);
  if (!admission.admitted) return finish('refused', [issue(admission.code, 'this code may not run here')]);

  const runStep = async (phase: Phase, name: string, kind: StepRecord['kind'], tree: Tree, what: TestPlan | Command): Promise<Ran> => {
    const dir = mkdtempSync(join(tmpdir(), 'axal-trial-'));
    const [root, out] = [join(dir, 'tree'), join(dir, 'out')];
    const file = join(out, 'report.json');
    try {
      mkdirSync(root); mkdirSync(out);
      writeTree(root, tree);
      const isTests = 'runner' in what;
      if (isTests) { writeFileSync(join(out, 'reporter.mjs'), NODE_REPORTER); writeFileSync(join(out, 'reporter.py'), PYTHON_REPORTER); writeFileSync(file, '', { flag: 'wx' }); }
      const made = isTests ? lstatSync(file, { bigint: true }).ino : null;
      const command = isTests ? testCommand(what, out) : what;
      const { tail: _tail, ...result } = await backend.run(root, out, command, signal);
      // The reporter writes into the file that was there. A guest that puts another one in its place changes its identity.
      const report = isTests && lstatSync(file, { bigint: true, throwIfNoEntry: false })?.ino === made ? readReport(file, root) : null;
      const expected = kind === 'oracle' ? [...new Set([...c.mustFailBefore, ...c.mustPassAfter])] : [];
      const issues = isTests ? completenessIssues({ ...result, tail: '' }, report, expected, what.files)
        : result.status === 'exited' ? [] : [issue(result.status === 'tool_missing' ? 'TOOL_MISSING' : 'STEP_NOT_FINISHED', `the step ended as ${result.status}`)];
      const rows = report?.rows ?? [];
      const n = (o: string): number => rows.filter((r) => r.outcome === o).length;
      const listed = rows.map(({ id, outcome }) => ({ id, outcome }));
      const record: StepRecord = {
        phase, name, kind, argv: command.argv.map((a) => a.replaceAll(out, '<out>').replaceAll(root, '<tree>').replaceAll(MODULES, '<modules>')), cwd: command.cwd,
        envNames: [...environment.envNames, ...Object.keys(command.env)].sort(), timeoutMs: command.timeoutMs, result,
        tests: isTests ? { passed: n('passed'), failed: n('failed'), skipped: n('skipped') + n('todo'), assertions: listed.slice(0, MAX_LISTED), assertionsDigest: digestOf(listed), listed: listed.length, failedNames: rows.filter((r) => r.outcome === 'failed').slice(0, 50).map((r) => r.name.slice(0, 300)) } : null,
        issues: issues.slice(0, 100),
      };
      steps.push(record);
      onStep?.(record, rows);
      return { record, rows };
    } finally { removeGuestFolder(dir); }
  };
  const runPhase = async (phase: Phase, tree: Tree): Promise<{ oracle: Ran; neighbors: Ran | null; checks: Ran[]; conditions: Sha256Digest }> => {
    const first = steps.length;
    const oracle = await runStep(phase, 'oracle', 'oracle', overlay(tree, c.oracle), c.oracleTests);
    const neighbors = c.neighborTests ? await runStep(phase, 'neighbors', 'neighbors', tree, c.neighborTests) : null;
    const checks: Ran[] = [];
    for (const k of c.checks) checks.push(await runStep(phase, k.name, 'check', tree, k.command));
    return { oracle, neighbors, checks, conditions: digestOf({ environment, steps: steps.slice(first).map(({ name, argv, cwd, envNames, timeoutMs }) => ({ name, argv, cwd, envNames, timeoutMs })) }) };
  };

  const before = await runPhase('before', c.base);
  const then = await runPhase('after', after);
  if (before.conditions !== then.conditions) return finish('incomplete', [issue('CONDITIONS_DIFFER', 'the two sides did not run under the same conditions')]);
  conditions = before.conditions;

  const where = (r: Ran, i: Issue): Issue => ({ ...i, path: `${r.record.phase}/${r.record.name}${i.path ? `/${i.path}` : ''}` });
  const open = [before, then].flatMap((p) => [p.oracle, ...(p.neighbors ? [p.neighbors] : []), ...p.checks]).flatMap((r) => r.record.issues.map((i) => where(r, i)));
  if (open.length) return finish('incomplete', open);

  const red = (r: Ran): boolean => (r.record.tests ? r.record.tests.failed > 0 : r.record.result.exitCode !== 0);
  const redBase = [...(before.neighbors ? [before.neighbors] : []), ...before.checks].filter(red);
  if (redBase.length) return finish('baseline_broken', redBase.map((r) => issue('BASELINE_RED', 'this already fails without the change', `before/${r.record.name}`)));
  const outcome = (r: Ran, name: string): AssertionRow | undefined => r.rows.find((x) => x.name === name);
  const notRed = c.mustFailBefore.filter((name) => outcome(before.oracle, name)?.outcome !== 'failed');
  if (notRed.length) return finish('not_reproduced', notRed.map((name) => issue('NOT_REPRODUCED', `passes without the change: ${name}`)));
  // A crash or a missing import is red too, but it does not show the reported defect.
  const wrongRed = before.oracle.rows.filter((r) => r.outcome === 'failed' && (!c.mustFailBefore.includes(r.name) || (r.kind !== 'assertion' && r.kind !== 'child')));
  if (wrongRed.length) return finish('baseline_broken', wrongRed.map((r) => issue('UNEXPECTED_FAILURE', `fails for another reason: ${r.name} (${r.kind ?? 'unknown'})`)));
  if (changeIssues.length) return finish('unsafe_change', changeIssues);
  const stillRed = then.oracle.rows.filter((r) => r.outcome !== 'passed');
  if (stillRed.length || c.mustPassAfter.some((name) => outcome(then.oracle, name)?.outcome !== 'passed')) return finish('not_repaired', stillRed.map((r) => issue('STILL_FAILING', r.name)));
  const broke = [...(then.neighbors ? [then.neighbors] : []), ...then.checks].filter(red).map((r) => issue('REGRESSION', r.record.tests?.failedNames.join('; ') || `exit ${r.record.result.exitCode}`, `after/${r.record.name}`));
  const present = new Set(then.neighbors?.rows.map((r) => r.id));
  for (const r of before.neighbors?.rows ?? []) if (!present.has(r.id)) broke.push(issue('ASSERTION_DISAPPEARED', r.name, `after/neighbors/${r.file}`));
  return broke.length ? finish('regressed', broke) : finish('repaired', []);
}

/** The part of a manifest that an equal replay must reproduce: no times, resource use or output bytes. */
export function outcomeDigest(m: TrialManifest): Sha256Digest {
  return digestOf({
    caseId: m.caseId, digests: m.digests, runnerDigest: m.runnerDigest, verdict: m.verdict, conditions: m.conditions, changeIssues: m.changeIssues,
    steps: m.steps.map((s) => ({ phase: s.phase, name: s.name, status: s.result.status, exitCode: s.result.exitCode, tests: s.tests && { assertionsDigest: s.tests.assertionsDigest } })),
  });
}
