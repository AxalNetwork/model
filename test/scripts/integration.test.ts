import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { Git } from '../../scripts/integration/git.ts';
import { issuesOf, reviewsOf, takeSnapshot, type Get } from '../../scripts/integration/github.ts';
import { readOwners } from '../../scripts/integration/owners.ts';
import { buildPlan, checkProblem, gitProblems, liveProblems, readiness, readPlan, readSnapshot, REQUIRED_CHECKS, structureProblems, type Check, type LivePull, type Order, type Plan, type Snapshot } from '../../scripts/integration/plan.ts';
import { isolationInventory } from '../../scripts/integration/isolation.ts';
import { clean, NODES, readReceipt, Rehearsal, rehearsedFrom, sealReceipt, STEPS, verdictOf, type Receipt, type Step } from '../../scripts/integration/rehearse.ts';
import { renderReport } from '../../scripts/integration/report.ts';
import { judgeTests, readLines, type FileLine, type TestLine } from '../../scripts/integration/results.ts';

const NOW = '2026-12-28T10:00:00.000Z', clock = new ManualClock(NOW), ROOT = new URL('../../', import.meta.url).pathname;
const owners = readOwners(readFileSync(join(ROOT, 'AGENTS.md'), 'utf8'));
const code = (c: string) => (e: unknown): boolean => { assert.equal((e as { code?: string }).code, c); return true; };
const codes = (x: { code: string }[]): string[] => x.map((p) => p.code);

/** A small repository of its own, with its own `origin/…` names and no remote. */
class World {
  readonly dir: string; readonly git: Git; main: string; pulls: LivePull[] = [];
  constructor(t: TestContext, files: Record<string, string> = { 'list.md': 'a\nb\n' }) {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'axal-stack-')));
    t.after(() => { rmSync(top, { recursive: true, force: true }); });
    this.dir = join(top, 'repo'); mkdirSync(this.dir);
    this.git = new Git(this.dir); this.git.text('init', '-q', '-b', 'main'); this.main = this.commit(files); this.git.text('update-ref', 'refs/remotes/origin/main', this.main);
  }
  get folder(): string { return join(dirname(this.dir), 'rehearsal'); }
  commit(files: Record<string, string>): string {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(this.dir, p)), { recursive: true }); writeFileSync(join(this.dir, p), text); }
    this.git.text('add', '-A'); this.git.text('commit', '-q', '-m', 'Change'); return this.git.text('rev-parse', 'HEAD');
  }
  /** Opens a pull request that rests on others and changes these files. */
  pull(number: number, files: Record<string, string>, from: number[] = [], ref = `claude/pensive-babbage-ekdttz-${number}`): string {
    const [first, ...rest] = from.map((n) => this.pulls.find((p) => p.number === n)!.head);
    this.git.text('checkout', '-q', '--detach', first ?? this.main);
    for (const r of rest) this.git.text('merge', '-q', '--no-edit', r);
    const head = this.commit(files);
    this.git.text('update-ref', `refs/remotes/origin/${ref}`, head); this.git.text('checkout', '-q', 'main');
    this.pulls.push({ number, title: `Pull ${number}`, ref, base: 'main', head, draft: false, issues: [], checks: REQUIRED_CHECKS.map((name) => check(name, head, this.main)), reviews: { approved: 1, changesRequested: 0, ofOlderCommit: 0 } });
    return head;
  }
  snapshot(over: Partial<Snapshot> = {}): Snapshot { return { schemaVersion: 'axal.pull-snapshot/1', repository: 'AxalNetwork/model', capturedAt: NOW, main: this.main, pulls: this.pulls, ...over }; }
  plan(over: Partial<Order> = {}): Plan { return buildPlan(this.snapshot(), { schemaVersion: 'axal.integration-order/1', batches: [{ id: 'all', title: 'All', pulls: this.pulls.map((p) => p.number) }], keepBoth: [], heldOut: [], requiredTests: [], ...over }, this.git, owners); }
  rehearsal(plan: Plan, over: Partial<ConstructorParameters<typeof Rehearsal>[0]> = {}): Rehearsal { return new Rehearsal({ repository: this.dir, folder: this.folder, plan, owners, clock, ...over }); }
}
/** Checks start long after the commits of these tests, which carry the real time. */
const check = (name: string, head: string, base: string | null, over: Partial<Check> = {}): Check => ({ name, state: 'passed', head, base, startedAt: '2099-01-01T00:00:00.000Z', ...over });
const seal = (p: Plan, over: object): Plan => { const { digest: _, ...body } = { ...p, ...over }; return { ...body, digest: digestOf(body) }; };

test('the plan finds what rests on what, and which work is new in each pull request', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }); w.pull(3, { 'three.md': '3' }, [1, 2]); w.pull(4, { 'src/graph/x.ts': '4' }, [3]);
  const p = w.plan(), at = (n: number): Plan['pulls'][number] => p.pulls.find((x) => x.number === n)!;
  assert.deepEqual([at(3).parents, at(4).parents], [[1, 2], [3]]);
  assert.deepEqual(at(3).ownPaths, ['three.md'], 'files of 1 and 2 are not counted as work of 3');
  assert.deepEqual([at(4).ownPaths, at(4).foreignOwners], [['src/graph/x.ts'], ['S03']]);
  assert.deepEqual([...structureProblems(p), ...gitProblems(p, w.git)], []);
  assert.deepEqual(readPlan(JSON.parse(JSON.stringify(p))), p);
});

test('a head, a base or a tree that moved is refused, and nothing is made', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); const p = w.plan();
  w.git.text('update-ref', 'refs/remotes/origin/claude/pensive-babbage-ekdttz-1', w.main);
  assert.throws(() => w.rehearsal(p).open(), code('HEAD_MOVED'));
  w.git.text('update-ref', 'refs/remotes/origin/claude/pensive-babbage-ekdttz-1', w.pulls[0]!.head);
  w.git.text('update-ref', 'refs/remotes/origin/main', w.commit({ 'late.md': 'x' }));
  assert.throws(() => w.rehearsal(p).open(), code('BASE_MOVED'));
  w.git.text('update-ref', 'refs/remotes/origin/main', w.main);
  assert.deepEqual(codes(gitProblems(seal(p, { pulls: [{ ...p.pulls[0]!, tree: p.base.tree }] }), w.git)), ['TREE_CHANGED']);
  assert.deepEqual(codes(gitProblems(seal(p, { pulls: [{ ...p.pulls[0]!, head: 'f'.repeat(40) }] }), w.git)), ['COMMIT_MISSING']);
  assert.equal(existsSync(w.folder), false);
  assert.throws(() => readPlan({ ...p, base: { ...p.base, commit: 'f'.repeat(40) } }), code('PLAN_CHANGED'));
});

test('a newer snapshot shows what was closed, opened or pushed since', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }); const p = w.plan();
  assert.deepEqual(liveProblems(p, w.snapshot()), []);
  const now = w.snapshot({ main: 'e'.repeat(40), pulls: [{ ...w.pulls[0]!, head: 'f'.repeat(40) }, { ...w.pulls[1]!, number: 9 }] });
  assert.deepEqual(codes(liveProblems(p, now)), ['BASE_MOVED', 'HEAD_MOVED', 'PULL_CLOSED', 'PULL_NEW']);
});

test('a circle, a missing or repeated parent, a repeated pull request and a wrong order are refused', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }, [1]); const p = w.plan(), [a, b] = p.pulls as [Plan['pulls'][number], Plan['pulls'][number]];
  const found = (over: object): string[] => codes(structureProblems(seal(p, over)));
  assert.ok(found({ pulls: [{ ...a, parents: [2] }, b] }).includes('PARENT_CYCLE'));
  assert.ok(found({ pulls: [a, { ...b, parents: [7] }] }).includes('PARENT_MISSING'));
  assert.deepEqual(found({ pulls: [a, { ...b, parents: [1, 1] }] }), ['DUPLICATE_PARENT']);
  assert.ok(found({ pulls: [a, b, b] }).includes('DUPLICATE_PULL'));
  assert.ok(found({ pulls: [a, { ...b, head: a.head }] }).includes('DUPLICATE_HEAD'));
  assert.deepEqual(found({ batches: [{ id: 'all', title: 'All', pulls: [2, 1] }] }), ['ORDER_INVALID']);
  assert.deepEqual(found({ batches: [{ id: 'all', title: 'All', pulls: [1] }] }), ['NOT_ORDERED']);
  assert.throws(() => w.rehearsal(seal(p, { pulls: [{ ...a, parents: [2] }, b] })).open(), code('PARENT_CYCLE'));
});

test('a parent that is not held, one that is not named, a branch without a common start and a copied commit are refused', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }, [1]); w.pull(3, { 'three.md': '3' }); const p = w.plan(), [a, b, c] = p.pulls as Plan['pulls'];
  assert.deepEqual(codes(gitProblems(seal(p, { pulls: [a, b, { ...c!, parents: [1] }] }), w.git)), ['PARENT_NOT_CONTAINED']);
  assert.ok(codes(gitProblems(seal(p, { pulls: [a, { ...b!, parents: [] }, c] }), w.git)).includes('PARENT_UNDECLARED'));
  w.git.text('checkout', '-q', '--orphan', 'alone'); const alone = w.commit({ 'alone.md': 'x' }); w.git.text('checkout', '-q', 'main');
  assert.ok(codes(gitProblems(seal(p, { pulls: [{ ...a!, head: alone, tree: w.git.tree(alone), parents: [] }] }), w.git, { refs: false })).includes('UNRELATED_BRANCH'));
  // The same change with another commit id.
  w.git.text('checkout', '-q', '--detach', w.main); w.git.text('cherry-pick', '-x', a!.head); const copy = w.commit({ 'more.md': 'm' }); w.git.text('checkout', '-q', 'main');
  w.pulls.push({ ...w.pulls[0]!, number: 4, head: copy, ref: 'claude/loving-ride-v57ejx-copy' });
  assert.deepEqual(gitProblems(w.plan(), w.git).map((x) => [x.code, x.pull]), [['REPEATED_CHANGE', 4]]);
});

test('an older commit of another pull request is named, and it is not ready', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }, [1]);
  w.git.text('checkout', '-q', '--detach', w.pulls[0]!.head); w.pulls[0] = { ...w.pulls[0]!, head: w.commit({ 'one.md': 'better' }) }; w.git.text('checkout', '-q', 'main');
  w.git.text('update-ref', `refs/remotes/origin/${w.pulls[0].ref}`, w.pulls[0].head);
  const p = w.plan();
  assert.deepEqual([p.pulls[1]!.parents, p.pulls[1]!.outdated, p.pulls[1]!.ownPaths], [[], [1], ['two.md']]);
  assert.ok(readiness(p, null)[1]!.reasons.includes('HOLDS_OLD_1'));
});

test('a conflict names the file and its owner, stops what rests on it, and lets the rest go on', (t) => {
  const w = new World(t, { 'src/graph/list.ts': 'a\nb\n' }); w.pull(1, { 'src/graph/list.ts': 'one\nb\n' }); w.pull(2, { 'src/graph/list.ts': 'two\nb\n' }); w.pull(3, { 'three.md': '3' }, [2]); w.pull(4, { 'four.md': '4' });
  const p = w.plan(), r = w.rehearsal(p); r.open(); const j = r.join();
  assert.deepEqual(j.map((x) => x.result), ['merged', 'conflict', 'blocked', 'merged']);
  assert.deepEqual([j[1]!.conflicts, j[2]!.because], [[{ path: 'src/graph/list.ts', owner: 'S03', additive: false, kept: false }], [2]]);
  const receipt = r.receipt();
  assert.equal(receipt.verdict, 'red');
  assert.equal(readFileSync(join(w.folder, 'tree/src/graph/list.ts'), 'utf8'), 'one\nb\n', 'the failed merge left nothing behind');
  assert.equal(existsSync(join(w.folder, 'tree/three.md')), false);
  const page = renderReport(p, receipt);
  assert.match(page, /\| 2 \| `src\/graph\/list\.ts` \| S03 \| Open \|/); assert.match(page, /This page approves nothing/);
});

test('both sides are kept only in a file whose owner said so, and only if both just add lines', (t) => {
  const run = (sides: [string, string], keep: boolean): { result: string; additive: boolean; text: string } => {
    const w = new World(t); w.pull(1, { 'list.md': sides[0] }); w.pull(2, { 'list.md': sides[1] });
    const r = w.rehearsal(w.plan(keep ? { keepBoth: [{ path: 'list.md', owner: 'S01', stated: 'here' }] } : {})); r.open(); const x = r.join()[1]!;
    return { result: x.result, additive: x.conflicts[0]!.additive, text: readFileSync(join(w.folder, 'tree/list.md'), 'utf8') };
  };
  assert.deepEqual(run(['a\nb\none\n', 'a\nb\ntwo\n'], true), { result: 'merged', additive: true, text: 'a\nb\none\ntwo\n' });
  assert.deepEqual(run(['a\nb\none\n', 'a\nb\ntwo\n'], false), { result: 'conflict', additive: true, text: 'a\nb\none\n' });
  assert.deepEqual(run(['a\nb1\n', 'a\nb2\n'], true), { result: 'conflict', additive: false, text: 'a\nb1\n' });
});

test('a later pull request that holds both sides brings the answer to their conflict', (t) => {
  const w = new World(t); w.pull(1, { 'list.md': 'one\nb\n' }); w.pull(2, { 'list.md': 'two\nb\n' });
  w.git.text('checkout', '-q', '--detach', w.pulls[0]!.head); w.git.run(['merge', '-q', w.pulls[1]!.head]); const head = w.commit({ 'list.md': 'both\nb\n' }); w.git.text('checkout', '-q', 'main');
  w.git.text('update-ref', 'refs/remotes/origin/claude/pensive-babbage-ekdttz-3', head); w.pulls.push({ ...w.pulls[0]!, number: 3, ref: 'claude/pensive-babbage-ekdttz-3', head });
  const r = w.rehearsal(w.plan()); r.open(); const j = r.join();
  assert.deepEqual(j.map((x) => [x.result, x.through]), [['merged', null], ['contained', 3], ['merged', null]]);
  assert.equal(r.receipt().result.commit, j[2]!.commit);
});

test('a rehearsal changes no branch, no other worktree and no file of the repository', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.git.text('worktree', 'add', '-q', '-b', 'mine', join(dirname(w.dir), 'mine'), w.main); writeFileSync(join(dirname(w.dir), 'mine/draft.md'), 'not saved');
  const seen = (): string[] => [w.git.text('for-each-ref'), w.git.text('status', '--porcelain'), w.git.text('rev-parse', 'HEAD'), w.git.text('worktree', 'list')], before = seen();
  const p = w.plan(), r = w.rehearsal(p); r.open(); r.join(); const first = r.receipt(); clean(w.dir, w.folder);
  assert.deepEqual(seen(), before); assert.equal(existsSync(w.folder), false);
  assert.equal(readFileSync(join(dirname(w.dir), 'mine/draft.md'), 'utf8'), 'not saved');
  const again = w.rehearsal(p); again.open(); again.join();
  assert.equal(again.receipt().result.commit, first.result.commit, 'the same plan makes the same commit');
});

test('only a folder of its own is used and removed', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); const p = w.plan(), other = join(dirname(w.dir), 'other');
  assert.throws(() => w.rehearsal(p, { folder: join(w.dir, 'inside') }), code('FOLDER_REFUSED'));
  assert.throws(() => w.rehearsal(p, { folder: w.dir }), code('FOLDER_REFUSED'));
  mkdirSync(other); writeFileSync(join(other, 'work.md'), 'x');
  assert.throws(() => w.rehearsal(p, { folder: other }).open(), code('FOLDER_REFUSED'));
  assert.throws(() => { clean(w.dir, other); }, code('FOLDER_REFUSED'));
  // A journal alone does not make the folder beside it a worktree.
  const r = w.rehearsal(p); r.open(); mkdirSync(join(other, 'tree')); writeFileSync(join(other, 'tree/keep.md'), 'x'); writeFileSync(join(other, 'journal.json'), readFileSync(join(w.folder, 'journal.json')));
  assert.throws(() => { clean(w.dir, other); }, code('FOLDER_REFUSED'));
  assert.equal(readFileSync(join(other, 'tree/keep.md'), 'utf8'), 'x');
});

test('after an interruption at any point the rehearsal goes on and ends with the same commit', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }); w.pull(3, { 'three.md': '3' }, [1]); const p = w.plan();
  const whole = w.rehearsal(p); whole.open(); whole.join(); const wanted = whole.receipt().result; clean(w.dir, w.folder);
  for (let stopAt = 1; stopAt <= 4; stopAt += 1) {
    let n = 0; const first = w.rehearsal(p, { saved: () => { n += 1; if (n === stopAt) throw new Error('power cut'); } });
    assert.throws(() => { first.open(); first.join(); }, /power cut/);
    // What a cut can leave behind: a merge that was never written down, and half a file.
    if (stopAt > 1) { const tree = new Git(join(w.folder, 'tree')); tree.text('merge', '-q', '--no-ff', '--no-edit', w.pulls[1]!.head); writeFileSync(join(w.folder, 'tree/half.md'), 'x'); }
    const second = w.rehearsal(p);
    assert.equal(second.open(), 'resumed'); second.join();
    assert.deepEqual(second.receipt().result, wanted, `stopped at ${stopAt}`); clean(w.dir, w.folder);
  }
  assert.throws(() => { clean(w.dir, w.folder); }, code('FOLDER_REFUSED'));
  const r = w.rehearsal(p); r.open(); rmSync(join(w.folder, 'tree'), { recursive: true });
  const back = w.rehearsal(p); back.open(); back.join(); assert.deepEqual(back.receipt().result, wanted, 'the worktree was gone');
  const other = seal(p, { capturedAt: '2026-12-28T11:00:00.000Z' });
  assert.throws(() => w.rehearsal(other).open(), code('OTHER_PLAN'));
  writeFileSync(join(w.folder, 'journal.json'), '{"schemaVersion":"axal.integration-journal/1","joi');
  assert.throws(() => w.rehearsal(p).open(), code('JOURNAL_UNREADABLE'));
  clean(w.dir, w.folder); assert.equal(existsSync(w.folder), false);
});

const CHECK = 'npm run validate && npm run fixtures && npm run typecheck && npm test';
const project = (body: string, over: object = {}): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'small', version: '1.0.0', private: true, scripts: { check: CHECK, validate: 'true', fixtures: 'true', typecheck: 'true', drills: 'true', test: 'node --test "src/**/*.test.ts"', ...over } }),
  'package-lock.json': JSON.stringify({ name: 'small', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'small', version: '1.0.0' } } }),
  '.gitignore': 'node_modules/\n', 'src/a.test.ts': body,
});
const here = process.versions.node, bin = dirname(process.execPath), known = (NODES as readonly string[]).includes(here);
const steps = ['install', 'validate', 'test', 'clean'] as const;
const checked = async (t: TestContext, body: string, over: object = {}, required: string[] = []): Promise<{ w: World; p: Plan; r: Rehearsal; test: Step }> => {
  const w = new World(t, project(body, over)); w.pull(1, { 'one.md': '1' }); const p = w.plan({ requiredTests: required }), r = w.rehearsal(p, { nodes: { [here]: bin }, steps }); r.open(); r.join();
  return { w, p, r, test: (await r.check()).find((s) => s.node === here && s.id === 'test')! };
};
const GOOD = "import test from 'node:test'; test('one', () => {}); test('two', () => {});";

test('the checks run in the joined tree, and a missing version of Node is not green', { skip: !known && 'this version of Node is not one of CI' }, async (t) => {
  const { w, p, r, test: s } = await checked(t, GOOD, {}, ['src/a.test.ts']);
  assert.deepEqual([s.state, s.exit, s.tests!.passed, s.tests!.files], ['passed', 0, 2, 1]);
  assert.deepEqual([...new Set(r.journal.steps.filter((x) => x.node !== here).map((x) => x.state))], ['unavailable']);
  const receipt = r.receipt();
  assert.deepEqual([receipt.verdict, receipt.versions, receipt.grants], ['incomplete', [], 'nothing']);
  assert.ok(!JSON.stringify(receipt).includes(dirname(w.dir)), 'a receipt holds no local path');
  assert.deepEqual(readReceipt(JSON.parse(JSON.stringify(receipt)), p, w.git), receipt);
  writeFileSync(join(w.folder, 'tree/one.md'), 'changed after the test');
  assert.throws(() => r.receipt(), code('TREE_CHANGED'));
});

test('failed, skipped, silent and missing tests are never a pass', { skip: !known && 'this version of Node is not one of CI' }, async (t) => {
  const state = async (body: string, over: object = {}, required: string[] = []): Promise<[string, string[]]> => { const { test: s } = await checked(t, body, over, required); return [s.state, s.reasons]; };
  const all = await Promise.all([
    state(`${GOOD} test('bad', () => { throw new Error('no'); });`), state(`${GOOD} test('later', { skip: true }, () => {});`), state('export {};'), state(GOOD, {}, ['src/gone.test.ts']), state(GOOD, { check: `${CHECK} && npm run new` }),
    state(`${GOOD} test('open', { todo: true }, () => {});`),
  ]);
  assert.deepEqual(all, [['failed', ['EXIT_NOT_ZERO', 'TEST_FAILED']], ['incomplete', ['TEST_SKIPPED']],
    ['incomplete', ['NO_TESTS_PASSED', 'TEST_SUMMARY_MISSING_OR_INCONSISTENT', 'FILE_WITHOUT_RESULT']],
    ['incomplete', ['REQUIRED_TEST_MISSING']], ['passed', []], ['incomplete', ['TEST_TODO']]]);
});

test('tests that a file takes from a helper count for that file', { skip: !known && 'this version of Node is not one of CI' }, async (t) => {
  const w = new World(t, { ...project("import { one } from './helper.ts'; one();"), 'src/helper.ts': "import test from 'node:test'; export const one = (): void => { test('one', () => {}); };" }); w.pull(1, { 'one.md': '1' });
  const r = w.rehearsal(w.plan({ requiredTests: ['src/a.test.ts'] }), { nodes: { [here]: bin }, steps }); r.open(); r.join();
  const s = (await r.check()).find((x) => x.node === here && x.id === 'test')!; assert.deepEqual([s.state, s.silent, s.tests!.files], ['passed', [], 1]);
});

test('a new part of the check command is noticed', { skip: !known && 'this version of Node is not one of CI' }, async (t) => {
  const { r } = await checked(t, GOOD, { check: `${CHECK} && npm run new` });
  assert.deepEqual(r.journal.steps.filter((s) => s.node === here && s.id === 'validate').map((s) => [s.state, s.reasons]), [['incomplete', ['CHECK_CHANGED']]]);
});

test('stopping during a test ends it, and the next start repeats only that step', { skip: !known && 'this version of Node is not one of CI' }, async (t) => {
  const w = new World(t, project(`import test from 'node:test'; import { existsSync } from 'node:fs'; test('slow', async () => { if (!existsSync('${join(tmpdir(), 'never')}') && process.env.AXAL_SLOW) await new Promise((r) => setTimeout(r, 60_000)); });`)); w.pull(1, { 'one.md': '1' });
  const p = w.plan(), stop = new AbortController(); let installs = 0;
  process.env['AXAL_SLOW'] = '1';
  const r = w.rehearsal(p, { nodes: { [here]: bin }, steps, signal: stop.signal, saved: (j) => { if (j.steps.some((s) => s.node === here && s.id === 'test' && s.state === 'running')) setTimeout(() => { stop.abort(); }, 200); } });
  r.open(); r.join();
  try { await assert.rejects(r.check(), code('CANCELLED')); } finally { delete process.env['AXAL_SLOW']; }
  const again = w.rehearsal(p, { nodes: { [here]: bin }, steps, saved: (j) => { if (j.steps.some((s) => s.id === 'install' && s.state === 'running')) installs += 1; } });
  assert.equal(again.open(), 'resumed'); await again.check();
  assert.equal(again.journal.steps.find((s) => s.node === here && s.id === 'test')!.state, 'passed'); assert.equal(installs, 0);
});

test('an exit code of 0 with a cancelled or absent result is not a pass', () => {
  const line = (over: Partial<TestLine> = {}): TestLine => ({ file: 'a.test.ts', name: 'one', depth: 0, suite: false, state: 'passed', ...over }), files = ['a.test.ts'];
  const done: FileLine = { started: 'a.test.ts', passed: 1 };
  const summary = { summary: { tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0, suites: 0 } };
  const judge = (lines: (TestLine | FileLine | typeof summary)[], expected = files): string => judgeTests(0, lines, { files: expected, required: [] }).state;
  assert.equal(judge([line(), done, summary]), 'passed');
  assert.equal(judge([line(), done, line({ name: 'two', state: 'cancelled' }), summary]), 'failed');
  assert.equal(judge([line(), done]), 'incomplete');
  assert.equal(judge([line(), done, summary, summary]), 'incomplete');
  assert.equal(judge([line(), done, { summary: { ...summary.summary, passed: 2 } }]), 'incomplete');
  assert.equal(judge([]), 'incomplete');
  assert.equal(judge([line(), done], ['a.test.ts', 'b.test.ts']), 'incomplete'); assert.equal(judge([line({ name: 'a.test.ts' })]), 'incomplete', 'a file that ran without a test');
  assert.equal(judge([line(), { ...done, passed: 0 }]), 'incomplete', 'a file whose tests were all skipped');
  assert.throws(() => readLines('{"started":"a.test.ts","passed":-1}\n'), /Invalid test result/);
  assert.throws(() => readLines('{"name":"a","state":"passed"}\n'), /Invalid test result/);
});

test('the real reporter preserves omitted suites and needs the named case', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-results-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = 'example.test.mjs', reporter = new URL('../../scripts/integration/reporter.mjs', import.meta.url).pathname;
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const report = (source: string) => {
    writeFileSync(join(dir, file), `import { describe, test } from 'node:test';\n${source}`);
    const r = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, file], { cwd: dir, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    return judgeTests(r.status, readLines(r.stdout), { files: [file], required: [file], cases: [{ file, name: 'required' }] });
  };
  assert.equal(report("describe('group', () => test('required', () => {}));").state, 'passed');
  assert.deepEqual(report("test('required', () => {}); describe.skip('missing', () => {}); describe.todo('later', () => {});").reasons,
    ['TEST_SKIPPED', 'TEST_TODO']);
  assert.deepEqual(report("test('renamed', () => {});").reasons, ['REQUIRED_CASE_MISSING']);
});

const green = (p: Plan): Receipt => sealReceipt({ schemaVersion: 'axal.integration-receipt/1', planDigest: p.digest, base: p.base, batches: ['all'], joined: p.pulls.map((x) => ({ pull: x.number, head: x.head, result: 'merged', commit: x.head, tree: x.tree, conflicts: [], through: null, because: [] })), result: { commit: p.pulls.at(-1)!.head, tree: p.pulls.at(-1)!.tree }, startedAt: NOW, finishedAt: NOW,
  steps: NODES.flatMap((node) => STEPS.map((id): Step => ({ id, node, command: id, state: 'passed', exit: 0, ms: 1, tests: ['test', 'offline', 'isolation'].includes(id) ? { files: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0, digest: digestOf('x'), terminal: true } : null, reasons: [], silent: [] }))) });

test('green needs every step on both versions and the same tests on both', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); const r = green(w.plan());
  assert.equal(r.verdict, 'green');
  for (let i = 0; i < r.steps.length; i += 1) for (const state of ['unavailable', 'incomplete', 'failed'] as const) assert.notEqual(verdictOf({ joined: r.joined, steps: r.steps.map((s, j) => (j === i ? { ...s, state } : s)) }).verdict, 'green');
  assert.notEqual(verdictOf({ joined: r.joined, steps: r.steps.slice(1) }).verdict, 'green');
  const verdict = (steps: Step[]) => verdictOf({ joined: r.joined, steps });
  assert.deepEqual(verdict(r.steps.map((s) => s.node === NODES[1] && s.tests ? { ...s, tests: { ...s.tests, digest: digestOf('y') } } : s)).reasons,
    ['TESTS_DIFFER_BETWEEN_VERSIONS', 'TESTS_DIFFER_BETWEEN_VERSIONS: isolation', 'TESTS_DIFFER_BETWEEN_VERSIONS: offline']);
  const changed = (over: Partial<Step>) => r.steps.map((s) => s.id === 'test' && s.node === NODES[0] ? { ...s, ...over } : s);
  const good = r.steps.find((s) => s.id === 'test')!.tests!;
  const { terminal: _, ...withoutTerminal } = good;
  for (const tests of [null, { ...good, skipped: 1 }, { ...good, passed: 0 }, withoutTerminal]) {
    assert.equal(verdict(changed({ tests })).verdict, 'incomplete');
  }
  assert.equal(verdict([...r.steps, r.steps[0]!]).verdict, 'incomplete');
  assert.ok(verdict(changed({ tests: { ...good, digest: digestOf('other') } })).reasons.includes('OFFLINE_TESTS_DIFFER'));
});

test('a receipt for another plan, commit or tree, or with an edited verdict, is refused', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }); const p = w.plan(), r = green(p);
  const again = (over: Partial<Receipt>): Receipt => { const { digest: _, ...body } = { ...r, ...over }; return { ...body, digest: digestOf(body) }; };
  assert.equal(readReceipt(r, p, w.git).verdict, 'green');
  assert.throws(() => readReceipt({ ...r, verdict: 'red' }, p, w.git), code('RECEIPT_CHANGED'));
  assert.throws(() => readReceipt(again({ steps: r.steps.map((s) => ({ ...s, state: 'failed' })) }), p, w.git), code('RECEIPT_CHANGED'));
  assert.throws(() => readReceipt(r, seal(p, { capturedAt: '2026-12-28T11:00:00.000Z' }), w.git), code('OTHER_PLAN'));
  assert.throws(() => readReceipt(again({ result: { commit: p.pulls[1]!.head, tree: p.pulls[0]!.tree } }), p, w.git), code('OTHER_TREE'));
  assert.throws(() => readReceipt(again({ joined: r.joined.map((x) => ({ ...x, head: w.main })) }), p, w.git), code('OTHER_TREE'));
});

test('ready means checked at this commit on this main, rehearsed, and approved by somebody else', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); const p = w.plan(), [x] = p.pulls as [Plan['pulls'][number]], done = rehearsedFrom(green(p));
  const state = (over: Partial<LivePull>, r: typeof done | null = done): [string, string[]] => { const [y] = readiness({ ...p, pulls: [{ ...x, ...over }] }, r); return [y!.state, y!.reasons]; };
  assert.deepEqual(state({}), ['ready_to_merge', []]);
  assert.deepEqual(state({ reviews: { approved: 0, changesRequested: 0, ofOlderCommit: 0 } }), ['ready_for_review', ['NO_INDEPENDENT_REVIEW']]);
  assert.deepEqual(state({ reviews: { approved: 0, changesRequested: 0, ofOlderCommit: 1 } }), ['ready_for_review', ['REVIEW_OF_OLDER_COMMIT']]);
  assert.equal(state({ reviews: { approved: 1, changesRequested: 1, ofOlderCommit: 0 } })[0], 'blocked');
  assert.deepEqual(state({ draft: true }), ['ready_for_review', ['DRAFT']]);
  assert.deepEqual(state({}, { ...done, green: false }), ['blocked', ['REHEARSAL_NOT_GREEN']]);
  assert.deepEqual(state({}, { ...done, planDigest: 'other' }), ['blocked', ['NOT_REHEARSED']]);
  assert.deepEqual(state({}, { ...done, pulls: new Map([[1, 'conflict']]) }), ['blocked', ['REHEARSAL_CONFLICT']]);
  assert.equal(state({ checks: [x.checks[0]!] })[1][0], 'CHECK_MISSING');
  // Tested in the joined tree, it can be reviewed without a present result of CI. It never counts as ready to merge.
  const ci = (over: Partial<Check>): object => ({ checks: x.checks.map((c) => ({ ...c, ...over })) });
  for (const over of [ci({ startedAt: '2026-01-01T00:00:00.000Z' }), ci({ state: 'pending' }), { checks: [] }]) {
    assert.equal(state(over)[0], 'ready_for_review'); assert.equal(state(over, null)[0], 'blocked'); assert.equal(state(over, { ...done, green: false })[0], 'blocked'); assert.equal(state(over, { ...done, pulls: new Map([[1, 'conflict']]) })[0], 'blocked');
  }
  for (const bad of ['failed', 'cancelled', 'skipped'] as const) assert.equal(state(ci({ state: bad }))[0], 'blocked', bad);
});

test('a conflict blocks its own pull request and not the others, and a failed step blocks all', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }); const p = w.plan(), r = green(p);
  const remade = (over: Partial<Receipt>): Receipt => { const { digest: _, grants: _g, verdict: _v, reasons: _r, versions: _n, ...body } = { ...r, ...over }; return sealReceipt(body); };
  const states = (x: Receipt): string[] => readiness(p, rehearsedFrom(x)).map((y) => y.reasons.filter((z) => z.startsWith('REHEARSAL')).join());
  const clash = remade({ joined: r.joined.map((x) => (x.pull === 2 ? { ...x, result: 'conflict' as const } : x)) });
  assert.equal(clash.verdict, 'red');
  assert.deepEqual(states(clash), ['', 'REHEARSAL_CONFLICT']);
  for (const state of ['failed', 'incomplete', 'unavailable'] as const) assert.deepEqual(states(remade({ steps: r.steps.map((s, i) => (i ? s : { ...s, state })) })), ['REHEARSAL_NOT_GREEN', 'REHEARSAL_NOT_GREEN'], state);
});

test('a pull request may go into the branch of one it rests on, can be reviewed, and does not count as ready for main', (t) => {
  const w = new World(t); w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }, [1]); w.pull(3, { 'three.md': '3' }, [2]); w.pull(4, { 'four.md': '4' });
  const into = (number: number, of: number): string[] => { for (const x of w.pulls) x.base = 'main'; w.pulls[number - 1]!.base = w.pulls[of - 1]!.ref; return codes(gitProblems(w.plan(), w.git)); };
  assert.deepEqual([into(3, 2), into(3, 1)], [[], []], 'a parent, or the parent of a parent');
  assert.deepEqual(into(3, 4), ['OTHER_TARGET'], 'it does not rest on 4'); assert.deepEqual(into(3, 3), ['OTHER_TARGET']); assert.deepEqual(into(1, 2), ['OTHER_TARGET'], 'the other way round');
  into(3, 2); const p = w.plan(), state = readiness({ ...p, pulls: p.pulls.map((x) => ({ ...x, parents: [] })) }, rehearsedFrom(green(p)));
  assert.equal(state[0]!.state, 'ready_to_merge'); assert.equal(state[2]!.state, 'ready_for_review');
  const real = readiness(p, rehearsedFrom(green(p)))[2]!; assert.deepEqual([real.state, real.reasons], ['ready_for_review', ['NEEDS_2', 'GOES_INTO_2']]);
});

test('each CI matrix requires the isolation inventory, and the offline rerun keeps only loopback', (t) => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'), line = (part: string): string => ci.split('\n').find((x) => x.includes(part)) ?? '';
  assert.deepEqual([...line('node: [').matchAll(/'([^']+)'/g)].map((m) => m[1]), NODES);
  assert.match(line('scripts/check-isolation.ts'), /AXAL_REQUIRE_SANDBOX=1 AXAL_REQUIRE_PYTHON=1/);
  assert.doesNotMatch(ci, /hashFiles\(/);
  assert.match(line('unshare --net'), /^ +run: sudo unshare --net -- sh -c 'python3 -I scripts\/loopback\.py && exec sudo -u /);
  const own = isolationInventory(ROOT);
  assert.equal(own.inventoryChanged, false);
  assert.ok(own.cases.some((x) => x.file === 'adapters/local/test/confine.test.ts' && x.name === 'nothing gets out'));
  const w = new World(t, Object.fromEntries(own.required.filter((f) => f !== 'adapters/local/test/confine.test.ts').map((file) => [file, ''])));
  const missing = isolationInventory(w.dir);
  assert.equal(missing.inventoryChanged, true);
  assert.ok(missing.required.includes('adapters/local/test/confine.test.ts'));
});

test('a commit with a known fault is left out with what rests on it, the rest is tested, and a new commit comes back', (t) => {
  const w = new World(t), bad = w.pull(1, { 'one.md': '1' }); w.pull(2, { 'two.md': '2' }, [1]); w.pull(3, { 'three.md': '3' }, [2]); w.pull(4, { 'four.md': '4' });
  const heldOut = [{ pull: 1, head: bad, why: 'A test fails' }], p = w.plan({ heldOut }), r = w.rehearsal(p); r.open();
  assert.deepEqual(r.join().map((x) => [x.pull, x.result, x.because]), [[1, 'held', []], [2, 'blocked', [1]], [3, 'blocked', [2, 1]], [4, 'merged', []]]);
  assert.deepEqual(['one.md', 'two.md', 'three.md', 'four.md'].map((f) => existsSync(join(w.folder, 'tree', f))), [false, false, false, true]);
  const { steps } = green(p), joined = r.journal.joined, verdict = verdictOf({ joined, steps });
  assert.deepEqual([verdict.verdict, verdict.reasons], ['red', ['HELD_1', 'BLOCKED_2', 'BLOCKED_3']]);
  const receipt = sealReceipt({ ...green(p), joined }), states = readiness(p, rehearsedFrom(receipt));
  assert.deepEqual([states[0]!.reasons, states[3]!.state], [['REHEARSAL_HELD'], 'ready_to_merge']);
  assert.match(renderReport(p, receipt), /known fault[^]*\| 1 \| `[0-9a-f]{12}` \| A test fails \|/);
  clean(w.dir, w.folder);
  w.pulls.splice(1); w.git.text('checkout', '-q', '--detach', bad); const repaired = w.commit({ 'one.md': 'repaired' }); w.git.text('checkout', '-q', 'main');
  w.git.text('update-ref', `refs/remotes/origin/${w.pulls[0]!.ref}`, repaired); w.pulls[0]!.head = repaired;
  const next = w.plan({ heldOut }), again = w.rehearsal(next); again.open(); assert.deepEqual([next.heldOut, again.join()[0]!.result], [[], 'merged']);
});

test('an old, skipped, cancelled, open or missing check is not green', () => {
  const head = 'a'.repeat(40), main = { commit: 'b'.repeat(40), tree: 'c'.repeat(40), since: NOW }, name = REQUIRED_CHECKS[0], later = '2026-12-28T10:05:00.000Z';
  const state = (...checks: Check[]): string | null => checkProblem({ head, checks }, name, main), one = (over: Partial<Check> = {}): Check => check(name, head, main.commit, { startedAt: later, ...over });
  assert.equal(state(one()), null); assert.equal(state(one({ base: null })), null);
  for (const s of ['failed', 'cancelled', 'skipped', 'pending'] as const) { assert.equal(state(one({ state: s })), `CHECK_${s.toUpperCase()}`); assert.equal(state(one(), one({ state: s })), `CHECK_${s.toUpperCase()}`); }
  assert.equal(state(), 'CHECK_MISSING'); assert.equal(state(one({ name: 'Another job' })), 'CHECK_MISSING');
  assert.equal(state(one({ head: 'd'.repeat(40) })), 'CHECK_STALE'); assert.equal(state(one({ base: 'd'.repeat(40) })), 'CHECK_STALE');
  assert.equal(state(one({ startedAt: '2026-12-28T09:59:59.000Z' })), 'CHECK_STALE', 'it ran before main got this commit'); assert.equal(state(one({ startedAt: null })), 'CHECK_STALE');
});

test('a snapshot keeps no name, counts no answer of the author or a robot, and leaves out forks', async () => {
  const head = 'a'.repeat(40), main = 'b'.repeat(40), user = (login: string, type = 'User'): object => ({ login, type }), asked: string[] = [];
  const pull = (number: number, repo: string): object => ({ number, title: 'Refs #7', body: 'Refs #8, other/repo#9\nSee #10', draft: false, user: user('writer'), head: { sha: head, ref: 'claude/loving-ride-v57ejx-x', repo: { full_name: repo } }, base: { ref: 'main' } });
  const get: Get = (path) => { asked.push(path); return Promise.resolve(path.endsWith('commits/main') ? { sha: main } : path.includes('/check-runs') ? { check_runs: [{ name: REQUIRED_CHECKS[0], head_sha: head, status: 'completed', conclusion: 'neutral', started_at: '2026-12-28T10:00:00Z', app: { slug: 'github-actions' }, pull_requests: [] }, { name: REQUIRED_CHECKS[1], head_sha: head, status: 'completed', conclusion: 'success', started_at: '2026-12-28T10:00:00Z', app: { slug: 'other' }, pull_requests: [] }] } : path.includes('/reviews') ? [{ state: 'APPROVED', commit_id: head, user: user('writer') }, { state: 'APPROVED', commit_id: head, user: user('robot', 'Bot') }] : [pull(1, 'AxalNetwork/model'), pull(2, 'someone/model')]); };
  const s = await takeSnapshot(get, clock);
  assert.deepEqual(s.pulls.map((p) => [p.number, p.issues, p.checks.map((c) => c.state), p.reviews.approved]), [[1, [7, 8], ['skipped'], 0]]);
  assert.ok(!/writer|robot/.test(JSON.stringify(s)));
  assert.deepEqual(issuesOf('Fix (#3)', 'PR 5'), [3]);
  let calls = 0; const moving: Get = (path) => (path.endsWith('commits/main') ? Promise.resolve({ sha: (calls += 1) === 1 ? main : head }) : get(path));
  await assert.rejects(takeSnapshot(moving, clock), code('BASE_MOVED'));
  await assert.rejects(takeSnapshot(() => Promise.resolve({ message: 'no' }), clock), (e) => e instanceof Error);
  assert.throws(() => readSnapshot({ ...s, token: 'x' }), code('SNAPSHOT_INVALID'));
});

test('only the last answer of another person counts, for the present commit', () => {
  const r = (login: string, state: string, commit_id = 'now') => ({ state, commit_id, user: { login, type: 'User' } });
  assert.deepEqual(reviewsOf([r('a', 'CHANGES_REQUESTED'), r('a', 'APPROVED'), r('b', 'APPROVED', 'old'), r('c', 'APPROVED'), r('c', 'DISMISSED'), r('d', 'COMMENTED')], 'writer', 'now'), { approved: 1, changesRequested: 0, ofOlderCommit: 1 });
});

test('the owner of a path comes from the table in AGENTS.md', () => {
  const at = (p: string): string | null => owners(p);
  assert.deepEqual(['package.json', 'src/shared/time.ts', 'drills/run.ts', 'drills/autonomy/x.ts', 'src/retrieval/store.ts', 'src/github/read/x.ts', 'src/github/handoff/x.ts', 'eval/spec/index.ts', 'packages/cloudflare-connector/client.ts', 'packages/cloudflare-connector/inventory/x.ts', 'docs/qualification/README.md'].map(at), ['S01', 'S01', 'S01', 'S06', 'S02', 'S03', 'S01', 'S06', 'S04', 'S05', null]);
});

test('the steps are those of ci.yml', () => {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'), source = readFileSync(join(ROOT, 'scripts/integration/rehearse.ts'), 'utf8');
  assert.deepEqual([...ci.matchAll(/^ {6}- (?:run|name|uses): (.*?)(?: #.*)?$/gm)].map((m) => m[1]!.replace(/@.*/, '')), ['actions/checkout', 'actions/setup-node', 'npm ci', 'npm run check', 'Isolation tests', 'Test again without a network interface', 'Rehearse recovery', 'The working tree is unchanged'], 'a new step of CI also has to be added to the rehearsal');
  assert.deepEqual(/node: \[(.*)\]/.exec(ci)![1]!.split(', ').map((x) => x.replaceAll("'", '')), [...NODES]);
  for (const part of ['scripts/check-isolation.ts', 'AXAL_REQUIRE_SANDBOX=1', 'npm run drills -- --operator ci']) assert.ok(ci.includes(part));
  for (const part of ['AXAL_REQUIRE_SANDBOX=1', 'npm run drills -- --operator ci', 'isolationInventory(this.#tree)']) assert.ok(source.includes(part));
  assert.equal((JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: { check: string } }).scripts.check, CHECK);
});

test('the program sends nothing to a remote', () => {
  const source = ['git', 'github', 'plan', 'rehearse', 'report'].map((f) => readFileSync(join(ROOT, `scripts/integration/${f}.ts`), 'utf8')).join('\n');
  assert.doesNotMatch(source, /'(?:push|fetch|pull|update-ref|branch|tag)'|--method', '(?!GET)/);
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'scripts/integration.ts'), 'clean', '--folder', join(tmpdir(), 'axal-no-such-folder')], { encoding: 'utf8' });
  assert.deepEqual([r.status, r.stderr.split(':')[0]], [2, 'FOLDER_REFUSED']);
});
