/**
 * Joins the planned commits in a worktree of its own and runs the checks of CI there (#213). It touches no other worktree, no
 * branch and no remote. Every step is written down before and after it, so an interrupted run can go on or be removed.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, globSync, mkdirSync, openSync, closeSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, fsyncSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxalError, digestOf, nowUtc, type Clock, type Sha256Digest } from '#shared';
import { Git } from './git.ts';
import { isolationInventory } from './isolation.ts';
import type { Owners } from './owners.ts';
import { gitProblems, structureProblems, type Plan, type Rehearsed } from './plan.ts';
import { judgeTests, readLines, type StepState, type Tests } from './results.ts';

export type Joined = { pull: number; head: string; result: 'merged' | 'contained' | 'conflict' | 'blocked' | 'held' | 'waiting'; commit: string | null; tree: string | null;
  /** Files that both sides changed, and who owns them. */ conflicts: { path: string; owner: string | null; /** Both sides only add lines, so keeping both is possible. That it is right, only the owner can say. */ additive: boolean; kept: boolean }[]; /** A later pull request that holds this one and fits. It brings the answer to the conflict. */ through: number | null; /** The pull requests whose failure stops this one. */ because: number[] };
export type StepId = 'install' | 'validate' | 'fixtures' | 'typecheck' | 'test' | 'isolation' | 'offline' | 'drills' | 'clean';
export type Step = { id: StepId; node: string; command: string; state: StepState | 'waiting' | 'running'; exit: number | null; ms: number | null; tests: Tests | null; reasons: string[]; /** Test files that gave no passed test. */ silent: string[] };
export type Journal = { schemaVersion: 'axal.integration-journal/1'; planDigest: string; batches: string[]; startedAt: string; joined: Joined[]; steps: Step[]; finishedAt: string | null };
export type Receipt = { schemaVersion: 'axal.integration-receipt/1'; planDigest: string; base: { commit: string; tree: string }; batches: string[]; joined: Joined[]; result: { commit: string; tree: string }; steps: Step[]; versions: string[]; verdict: 'green' | 'red' | 'incomplete'; reasons: string[]; startedAt: string; finishedAt: string; /** This is a test result. It is no review and permits no merge. */ grants: 'nothing'; digest: Sha256Digest };

/** The steps of ci.yml. The test makes sure that they stay the same. */
export const STEPS: readonly StepId[] = ['install', 'validate', 'fixtures', 'typecheck', 'test', 'isolation', 'offline', 'drills', 'clean'];
export const NODES = ['22.24.0', '24.24.0'] as const;
const REPORTER = fileURLToPath(new URL('./reporter.mjs', import.meta.url));
const TREE = 'tree', JOURNAL = 'journal.json';
const LOOPBACK = fileURLToPath(new URL('../loopback.py', import.meta.url));

export type RehearseOptions = {
  repository: string; folder: string; plan: Plan; owners: Owners; clock: Clock;
  batches?: readonly string[]; /** Version to the folder that holds `node`. A version that is missing here is reported as unavailable. */ nodes?: Readonly<Record<string, string>>;
  steps?: readonly StepId[]; signal?: AbortSignal; say?: (line: string) => void; /** For tests: called after each saved change. */ saved?: (j: Journal) => void;
};

export function saveJson(path: string, value: unknown): void {
  const partial = `${path}.partial`, fd = openSync(partial, 'w', 0o600);
  try { writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(partial, path);
}
const problem = (p: { code: string; pull: number | null; why: string }): string => `${p.code}${p.pull === null ? '' : ` ${p.pull}`}: ${p.why}`;

export class Rehearsal {
  readonly #o: RehearseOptions;
  readonly #tree: string;
  readonly #source: Git;
  readonly #git: Git;
  #j!: Journal;
  constructor(o: RehearseOptions) {
    this.#o = o; this.#source = new Git(o.repository);
    const top = realpathSync(this.#source.text('rev-parse', '--show-toplevel')), folder = resolve(o.folder), inside = relative(top, folder);
    if (!isAbsolute(o.folder)) throw new AxalError('FOLDER_REFUSED', 'give the folder with its full path');
    // Inside the repository only `.worktrees` is ignored by Git. Anywhere else the copy would be a change.
    if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside) && !inside.startsWith(`.worktrees${sep}`))) throw new AxalError('FOLDER_REFUSED', 'use a folder outside the repository, or in .worktrees');
    this.#tree = join(folder, TREE); this.#git = new Git(this.#tree);
  }
  get journal(): Journal { return structuredClone(this.#j); }

  /** Starts a new rehearsal, or goes on with the one in this folder. */
  open(): 'new' | 'resumed' {
    const { plan, folder } = this.#o, path = join(folder, JOURNAL), wanted = this.#o.batches ?? plan.batches.map((b) => b.id);
    const wrong = [...structureProblems(plan), ...gitProblems(plan, this.#source)];
    if (wrong.length) throw new AxalError(wrong[0]!.code, wrong.slice(0, 5).map(problem).join('; '));
    const unknown = wanted.find((b) => !plan.batches.some((x) => x.id === b));
    if (unknown) throw new AxalError('BATCH_UNKNOWN', `${unknown} is not in the plan`);
    if (existsSync(path)) {
      this.#j = readJournal(path);
      if (this.#j.planDigest !== plan.digest || this.#j.batches.join() !== wanted.join()) throw new AxalError('OTHER_PLAN', 'this folder holds the rehearsal of another plan. Remove it with clean');
      this.#recover();
      return 'resumed';
    }
    if (existsSync(folder)) throw new AxalError('FOLDER_REFUSED', 'the folder exists and holds no rehearsal');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const joined = plan.batches.filter((b) => wanted.includes(b.id)).flatMap((b) => b.pulls).map((n): Joined => ({ pull: n, head: plan.pulls.find((p) => p.number === n)!.head, result: 'waiting', commit: null, tree: null, conflicts: [], through: null, because: [] }));
    const steps = Object.keys(this.#o.nodes ?? {}).length ? NODES.flatMap((node) => (this.#o.steps ?? STEPS).map((id): Step => ({ id, node, command: '', state: 'waiting', exit: null, ms: null, tests: null, reasons: [], silent: [] }))) : [];
    this.#j = { schemaVersion: 'axal.integration-journal/1', planDigest: plan.digest, batches: [...wanted], startedAt: nowUtc(this.#o.clock), joined, steps, finishedAt: null };
    // Written first: whatever comes after it can be found and removed.
    this.#save();
    this.#addTree();
    return 'new';
  }
  #addTree(): void { const r = this.#source.run(['worktree', 'add', '--force', '--quiet', '--detach', this.#tree, this.#o.plan.base.commit]); if (r.status !== 0) throw new AxalError('WORKTREE_FAILED', 'the worktree could not be made'); }
  #save(): void { saveJson(join(this.#o.folder, JOURNAL), this.#j); this.#o.saved?.(this.journal); }
  #done(): Joined | undefined { return this.#j.joined.findLast((x) => (x.result === 'merged' || x.result === 'contained') && x.through === null); }

  /** Brings the worktree back to the last step that was written down. */
  #recover(): void {
    if (!existsSync(this.#tree)) { this.#addTree(); for (const s of this.#j.steps) reset(s); }
    if (!listed(this.#source, this.#tree)) throw new AxalError('FOLDER_REFUSED', 'the tree in this folder is no worktree of this repository');
    const expected = this.#done()?.commit ?? this.#o.plan.base.commit;
    this.#git.run(['merge', '--abort']);
    if (this.#git.commit('HEAD') !== expected || !this.#git.isClean()) { this.#git.text('reset', '--hard', '--quiet', expected); this.#git.text('clean', '-fdq'); }
    for (const s of this.#j.steps) if (s.state === 'running' || (s.state === 'passed' && testSteps.has(s.id) && !s.tests?.terminal)) reset(s);
    this.#save();
  }

  /** Joins the pull requests in order. One that does not fit is left out, with everything that rests on it. */
  join(): Joined[] {
    const { plan, say } = this.#o;
    for (const x of this.#j.joined) {
      if (x.result !== 'waiting') continue;
      this.#stopped();
      const p = plan.pulls.find((y) => y.number === x.pull)!, failed = this.#j.joined.filter((y) => y.result === 'conflict' || y.result === 'blocked' || y.result === 'held').map((y) => y.pull);
      const because = [...above(plan, x.pull)].filter((q) => failed.includes(q));
      const held = (n: number): boolean => plan.heldOut.some((h) => h.pull === n);
      // What rests on a known fault holds that fault, so it is not even tried.
      if (held(x.pull) || because.some(held)) { x.result = held(x.pull) ? 'held' : 'blocked'; x.because = held(x.pull) ? [] : because; say?.(`${x.pull} ${x.result}`); this.#save(); continue; }
      if (this.#git.contains('HEAD', p.head)) this.#at(x, 'contained'); else this.#merge(x, p.head);
      // It holds what failed before. If it fits, its author has already joined that work, and the failed ones came with it.
      const fits = (x as Joined).result !== 'conflict';
      if (because.length && fits) for (const y of this.#j.joined) { if (because.includes(y.pull)) { y.result = 'contained'; y.commit = x.commit; y.tree = x.tree; y.through = x.pull; y.because = []; } }
      else if (because.length) { x.result = 'blocked'; x.because = because; }
      say?.(`${x.pull} ${x.result}${x.conflicts.length ? ` (${x.conflicts.map((c) => `${c.path}, ${c.owner ?? 'nobody listed'}${c.kept ? ', both sides kept' : c.additive ? ', only additions' : ''}`).join('; ')})` : ''}`);
      this.#save();
    }
    return this.journal.joined;
  }
  #at(x: Joined, result: 'merged' | 'contained'): void { x.result = result; x.commit = this.#git.commit('HEAD'); x.tree = this.#git.tree('HEAD'); }
  #merge(x: Joined, head: string): void {
    // The same plan gives the same commits, so another person can compare one id.
    const at = { GIT_AUTHOR_DATE: this.#o.plan.capturedAt, GIT_COMMITTER_DATE: this.#o.plan.capturedAt };
    const message = `Rehearse ${x.pull}`, r = this.#git.run(['merge', '--no-ff', '--no-edit', '--no-verify', '--quiet', '-m', message, head], at);
    if (r.status === 0) { this.#at(x, 'merged'); return; }
    const paths = this.#git.lines('diff', '--name-only', '--diff-filter=U');
    if (!paths.length) { this.#git.run(['merge', '--abort']); throw new AxalError('GIT_FAILED', `${x.pull} could not be merged`); }
    x.conflicts = paths.map((path) => ({ path, owner: this.#o.owners(path), ...((both): { additive: boolean; kept: boolean } => ({ additive: both !== null, kept: both !== null && this.#o.plan.keepBoth.some((k) => k.path === path) }))(this.#both(path)) }));
    if (x.conflicts.every((c) => c.kept)) {
      for (const path of paths) writeFileSync(join(this.#tree, path), this.#both(path)!);
      this.#git.text('add', '--', ...paths);
      if (this.#git.run(['commit', '--no-verify', '--quiet', '-m', message], at).status !== 0) throw new AxalError('GIT_FAILED', `${x.pull} could not be merged`);
      this.#at(x, 'merged');
      return;
    }
    this.#git.text('merge', '--abort');
    x.result = 'conflict';
  }
  /** Both sides one after the other, if neither removed or changed a line of the common version. */
  #both(path: string): string | null {
    const side = (n: 1 | 2 | 3): string | null => { const r = this.#git.run(['show', `:${n}:${path}`]); return r.status === 0 ? r.out : null; };
    const [base, ours, theirs] = [side(1), side(2), side(3)];
    if (base === null || ours === null || theirs === null) return null;
    const onlyAdds = (changed: string): boolean => { let i = 0; const lines = changed.split('\n'); return base.split('\n').every((l) => { i = lines.indexOf(l, i) + 1; return i > 0; }); };
    if (!onlyAdds(ours) || !onlyAdds(theirs)) return null;
    const files = ['ours', 'base', 'theirs'].map((n) => join(this.#o.folder, `side.${n}`));
    try {
      [ours, base, theirs].forEach((t, i) => { writeFileSync(files[i]!, t, { mode: 0o600 }); });
      const r = this.#git.run(['merge-file', '--union', '-p', ...files]);
      return r.status === 0 ? r.out : null;
    } finally { for (const f of files) rmSync(f, { force: true }); }
  }

  /** Runs what CI runs, for each version of Node, in the joined tree. */
  async check(): Promise<Step[]> {
    if (this.#j.joined.some((x) => x.result === 'waiting')) throw new AxalError('NOT_JOINED', 'join the pull requests first');
    const head = this.#done()?.commit ?? this.#o.plan.base.commit;
    for (const s of this.#j.steps) {
      if (s.state !== 'waiting') continue;
      this.#stopped();
      const bin = this.#o.nodes?.[s.node], earlier = this.#j.steps.find((y) => y.node === s.node && y.id === 'install');
      if (!bin || (await run(join(bin, 'node'), ['--version'], this.#tree, process.env)).out.trim() !== `v${s.node}`) { s.state = 'unavailable'; s.reasons = ['NODE_UNAVAILABLE']; this.#save(); continue; }
      if (s.id !== 'install' && earlier && earlier.state !== 'passed') { s.state = 'unavailable'; s.reasons = ['NOT_INSTALLED']; this.#save(); continue; }
      if (this.#git.commit('HEAD') !== head) throw new AxalError('TREE_CHANGED', 'the joined tree is no longer the one that was written down');
      s.state = 'running'; this.#save();
      await this.#step(s, bin);
      this.#o.say?.(`${s.node} ${s.id} ${s.state}${s.tests ? ` ${s.tests.passed} passed, ${s.tests.failed} failed, ${s.tests.skipped} skipped` : ''}${s.reasons.length ? ` ${s.reasons.join(', ')}` : ''}`);
      this.#save();
    }
    return this.journal.steps;
  }
  async #step(s: Step, bin: string): Promise<void> {
    const { folder } = this.#o, results = join(folder, `${s.node}.${s.id}.jsonl`), log = join(folder, `${s.node}.${s.id}.log`), reporting = ['--test-reporter=tap', '--test-reporter-destination=stdout', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${results}`];
    const scripts = (JSON.parse(readFileSync(join(this.#tree, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts, test = scripts['test'] ?? '';
    // The parts of `check` are run one by one, and a new part must not be lost.
    if (s.id === 'validate' && scripts['check'] !== 'npm run validate && npm run fixtures && npm run typecheck && npm test') { s.state = 'incomplete'; s.reasons = ['CHECK_CHANGED']; return; }
    const quoted = (x: string): string => `'${x.replaceAll("'", `'\\''`)}'`, testing = test.replace(' --test ', ` --test ${reporting.map(quoted).join(' ')} `);
    const root = process.getuid?.() === 0, sudo = root ? '' : 'sudo -n ';
    const isolation = s.id === 'isolation' ? isolationInventory(this.#tree) : null;
    const commands: Record<StepId, [shown: string, real: string]> = {
      install: ['npm ci', 'npm ci --prefer-offline --no-audit --no-fund'], validate: ['npm run validate', 'npm run validate'], fixtures: ['npm run fixtures', 'npm run fixtures'], typecheck: ['npm run typecheck', 'npm run typecheck'],
      test: ['npm test', testing], isolation: ['the isolation inventory in ci.yml', `${sudo}env "PATH=$PATH" AXAL_REQUIRE_SANDBOX=1 AXAL_REQUIRE_PYTHON=1 node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test ${[...reporting, ...(isolation?.files ?? [])].map(quoted).join(' ')}`],
      offline: ['npm test, without a network interface', root ? `unshare --net -- sh -c ${quoted(`python3 -I ${quoted(LOOPBACK)} && ${testing}`)}` : `sudo -n unshare --net -- sh -c 'python3 -I "$1" && exec sudo -n -u "$2" env "PATH=$3" AXAL_REQUIRE_PYTHON=1 sh -c "$4"' sh ${quoted(LOOPBACK)} "$USER" "$PATH" ${quoted(testing)}`],
      drills: ['npm run drills -- --operator ci', 'npm run drills -- --operator ci'], clean: ['git status --porcelain', 'test -z "$(git status --porcelain)"'],
    };
    const isTest = testSteps.has(s.id);
    s.command = commands[s.id][0];
    if (isolation?.inventoryChanged) { s.state = 'incomplete'; s.reasons = ['TEST_INVENTORY_CHANGED']; return; }
    if (isTest && s.id !== 'isolation' && !test.includes(' --test ')) { s.state = 'incomplete'; s.reasons = ['TEST_COMMAND_UNKNOWN']; return; }
    rmSync(results, { force: true });
    const began = this.#o.clock.nowMs();
    const env = { ...process.env, PATH: [bin, join(this.#tree, 'node_modules/.bin'), process.env['PATH'] ?? ''].join(delimiter), AXAL_REQUIRE_PYTHON: '1' };
    for (const k of Object.keys(env)) if (/^(?:GIT_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|npm_)/.test(k)) delete (env as NodeJS.ProcessEnv)[k];
    const r = await run('/bin/sh', ['-c', commands[s.id][1]], this.#tree, env, this.#o.signal);
    writeFileSync(log, `${r.out}\n${r.err}`, { mode: 0o600 });
    if (this.#o.signal?.aborted) { reset(s); this.#save(); this.#stopped(); }
    s.exit = r.exit; s.ms = Math.max(0, this.#o.clock.nowMs() - began);
    if (!isTest) { s.state = r.exit === 0 ? 'passed' : 'failed'; s.reasons = r.exit === 0 ? [] : ['EXIT_NOT_ZERO']; return; }
    const globs = [...test.matchAll(/"([^"]+\.test\.ts)"/g)].map((m) => m[1]!);
    const expected = isolation ?? {
      files: [...new Set(globs.flatMap((g) => globSync(g, { cwd: this.#tree, exclude: (f) => f === 'node_modules' })))].sort(),
      required: this.#o.plan.requiredTests,
    };
    let lines: ReturnType<typeof readLines> = [];
    try { lines = readLines(readFileSync(results, 'utf8')); } catch { /* No results at all: every file is silent. */ }
    const judged = judgeTests(r.exit, lines, expected);
    Object.assign(s, judged);
  }
  #stopped(): void { if (this.#o.signal?.aborted) throw new AxalError('CANCELLED', 'stopped. The same command goes on from here'); }

  receipt(): Receipt {
    const { plan } = this.#o, last = this.#done();
    if (this.#j.joined.some((x) => x.result === 'waiting') || this.#j.steps.some((s) => s.state === 'waiting' || s.state === 'running')) throw new AxalError('NOT_FINISHED', 'the rehearsal is not finished');
    this.#j.finishedAt ??= nowUtc(this.#o.clock); this.#save();
    const commit = last?.commit ?? plan.base.commit, tree = last?.tree ?? plan.base.tree;
    // A receipt speaks about one tree. If somebody changed it, none is given.
    if (this.#git.commit('HEAD') !== commit || this.#git.tree('HEAD') !== tree || !this.#git.isClean()) throw new AxalError('TREE_CHANGED', 'the worktree is not the tree that was tested');
    return sealReceipt({ schemaVersion: 'axal.integration-receipt/1', planDigest: plan.digest, base: plan.base, batches: this.#j.batches, joined: this.#j.joined, result: { commit, tree }, steps: this.#j.steps, startedAt: this.#j.startedAt, finishedAt: this.#j.finishedAt });
  }
}
const reset = (s: Step): void => { Object.assign(s, { state: 'waiting', exit: null, ms: null, tests: null, reasons: [], silent: [] }); };
const listed = (git: Git, tree: string): boolean => { const real = existsSync(tree) ? realpathSync(tree) : tree; return git.lines('worktree', 'list', '--porcelain').includes(`worktree ${real}`); };
function above(plan: Plan, n: number, found = new Set<number>()): Set<number> { for (const q of plan.pulls.find((p) => p.number === n)?.parents ?? []) if (!found.has(q)) { found.add(q); above(plan, q, found); } return found; }
export function readJournal(path: string): Journal {
  let j: Journal;
  try { j = JSON.parse(readFileSync(path, 'utf8')) as Journal; } catch { throw new AxalError('JOURNAL_UNREADABLE', 'the journal is damaged. Remove the rehearsal with clean'); }
  if (j.schemaVersion !== 'axal.integration-journal/1' || !Array.isArray(j.joined) || !Array.isArray(j.steps)) throw new AxalError('JOURNAL_UNREADABLE', 'this is no journal of a rehearsal');
  return j;
}

type Verdict = Pick<Receipt, 'verdict' | 'reasons' | 'versions'>;
const testSteps = new Set<StepId>(['test', 'isolation', 'offline']);
function stepProblem(steps: readonly Step[], node: string, id: StepId): string | null {
  const found = steps.filter((s) => s.node === node && s.id === id);
  const s = found[0];
  if (found.length > 1) return 'DUPLICATE';
  if (!s || s.state !== 'passed') return (s?.state ?? 'missing').toUpperCase();
  if (s.exit !== 0 || s.reasons.length || s.silent.length) return 'INCONSISTENT_RESULT';
  const t = s.tests;
  if (testSteps.has(id) && (!t?.terminal || !Number.isSafeInteger(t.passed) || t.passed <= 0 ||
    !Number.isSafeInteger(t.files) || t.files <= 0 || t.failed !== 0 || t.skipped !== 0 || t.cancelled !== 0 || t.todo !== 0)) return 'INCOMPLETE_TEST_EVIDENCE';
  return null;
}
/** Green needs every pull request in the tree and every step of both versions of Node. Nothing that is missing counts as passed. */
export function verdictOf(r: Pick<Receipt, 'joined' | 'steps'>): Verdict {
  const reasons: string[] = [], versions = NODES.filter((n) => STEPS.every((id) => !stepProblem(r.steps, n, id)));
  for (const x of r.joined) if (x.result !== 'merged' && x.result !== 'contained') reasons.push(`${x.result.toUpperCase()}_${x.pull}`);
  for (const n of NODES) for (const id of STEPS) {
    const problem = stepProblem(r.steps, n, id);
    if (problem) reasons.push(`${problem}: ${id} on ${n}`);
  }
  for (const id of testSteps) {
    const names = new Set(r.steps.filter((s) => s.id === id && s.tests).map((s) => s.tests!.digest));
    if (names.size > 1) reasons.push(id === 'test' ? 'TESTS_DIFFER_BETWEEN_VERSIONS' : `TESTS_DIFFER_BETWEEN_VERSIONS: ${id}`);
  }
  if (r.steps.some((s) => {
    if (s.id !== 'offline' || !s.tests) return false;
    const regular = r.steps.find((step) => step.node === s.node && step.id === 'test')?.tests;
    return regular && regular.digest !== s.tests.digest;
  })) reasons.push('OFFLINE_TESTS_DIFFER');
  const red = r.steps.some((s) => s.state === 'failed') || r.joined.some((x) => x.result === 'conflict' || x.result === 'held');
  return { verdict: !reasons.length ? 'green' : red ? 'red' : 'incomplete', reasons, versions };
}
export function sealReceipt(r: Omit<Receipt, 'digest' | 'grants' | 'verdict' | 'reasons' | 'versions'>): Receipt { const body = { ...r, ...verdictOf(r), grants: 'nothing' as const }; return { ...body, digest: digestOf(body) }; }
/** Checks a saved receipt: unchanged, about this plan, about commits that exist, and with the verdict that its parts give. */
export function readReceipt(value: unknown, plan: Plan, git: Git): Receipt {
  const r = value as Receipt, { digest, ...body } = r;
  const bad = (code: string, why: string): never => { throw new AxalError(code, why); };
  if (r?.schemaVersion !== 'axal.integration-receipt/1' || digestOf(body) !== digest) bad('RECEIPT_CHANGED', 'the receipt does not match its digest');
  if (r.planDigest !== plan.digest) bad('OTHER_PLAN', 'the receipt belongs to another plan');
  const { verdict, reasons, versions } = verdictOf(r);
  if (verdict !== r.verdict || digestOf([reasons, versions]) !== digestOf([r.reasons, r.versions])) bad('RECEIPT_CHANGED', 'the verdict does not follow from the parts');
  if (r.base.commit !== plan.base.commit || r.joined.some((x) => plan.pulls.find((p) => p.number === x.pull)?.head !== x.head)) bad('OTHER_TREE', 'the receipt speaks about other commits');
  // The joined commit exists only where the rehearsal ran. If it is here, it has to be the tree that the receipt names.
  if (git.commit(r.result.commit) && git.tree(r.result.commit) !== r.result.tree) bad('OTHER_TREE', 'the receipt names a tree that its commit does not have');
  return r;
}
/** For one pull request: its own join and the tests of the shared tree. A conflict of another one keeps the receipt red, but it is not the fault of this one. */
export const rehearsedFrom = (r: Receipt): Rehearsed => ({ planDigest: r.planDigest, pulls: new Map(r.joined.map((x) => [x.pull, x.result])), green: verdictOf({ joined: [], steps: r.steps }).verdict === 'green' });

/** Removes one rehearsal: its worktree and its folder. It refuses a folder that it did not make. */
export function clean(repository: string, folder: string): void {
  if (!isAbsolute(folder) || !existsSync(join(folder, JOURNAL))) throw new AxalError('FOLDER_REFUSED', 'there is no rehearsal in this folder');
  try { readJournal(join(folder, JOURNAL)); } catch (e) { if (!(e instanceof AxalError) || !readFileSync(join(folder, JOURNAL), 'utf8').includes('axal.integration-journal/1')) throw e; }
  const git = new Git(repository), tree = join(folder, TREE);
  if (existsSync(tree) && !listed(git, tree)) throw new AxalError('FOLDER_REFUSED', 'the tree in this folder is no worktree of this repository');
  // Only this one. `prune` could forget the worktree of somebody whose disk is not connected.
  if (listed(git, tree)) git.text('worktree', 'remove', '--force', '--force', tree);
  rmSync(folder, { recursive: true, force: true });
}

async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ exit: number; out: string; err: string }> {
  return new Promise((done) => {
    // Its own group, so that stopping it also stops what it started.
    const child: ChildProcess = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    const stop = (): void => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* It has ended. */ } };
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    child.stdout!.on('data', (b: Buffer) => out.push(b)); child.stderr!.on('data', (b: Buffer) => err.push(b));
    child.once('error', () => { signal?.removeEventListener('abort', stop); done({ exit: 127, out: '', err: 'the program could not be started' }); });
    child.once('close', (code) => { signal?.removeEventListener('abort', stop); done({ exit: code ?? 137, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }); });
  });
}
