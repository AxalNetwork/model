/**
 * Two judges keep the right answers outside the process of the code under test: one in the trial runner, before a review, and
 * one in this sandbox, before a handoff (#17, #26). Here both get the same questions about the same reviewed fixtures. When
 * one of them would let something pass that the other refuses, that is a defect in one of them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, ManualClock, testId, testRunProblem } from '#shared';
import {
  applyChange, diffTrees, fixtureIds, judgeChange, judgePlanDigest, judgeSubject, loadFixture, loadJudgePlan, planIssues, ProcessBackend, treeOf,
  type ChangeSet, type Judgement, type JudgePlan, type Tree,
} from '../runner/index.ts';
import { checkInventory, inventoryDigest, isJudgment, judgmentProblem, type JudgeInventory, type ProgramCase } from './index.ts';
import { SandboxWorld, sandboxSkip, snapshot } from './testing.ts';

const skip = await sandboxSkip();
const clock = new ManualClock('2026-12-27T12:00:00.000Z');
const isModule = (path: string): boolean => /\.m?[jt]s$/.test(path);
const casesOf = (plan: JudgePlan): ProgramCase[] => {
  const modules = loadFixture(plan.id).solution.changes.map((c) => c.path).filter(isModule);
  return plan.probes.map((p) => ({ id: p.id, program: p.driver, modules, input: p.input, expect: { returns: p.want } }));
};
const inventoryOf = (plan: JudgePlan, over: object = {}): JudgeInventory => ({ schemaVersion: 'axal.judge/1', salt: plan.salt, programs: Object.fromEntries(plan.drivers), cases: casesOf(plan), ...over });

let nonce = 0;
/** The code of these fixtures is reviewed, so the trial judge may run it in a plain process. */
const trial = (plan: JudgePlan, change: ChangeSet): Promise<Judgement> => judgeChange(plan, change, { backend: new ProcessBackend({ clock }), policy: { approvedSubjects: new Set([judgeSubject(plan, change)]), probe: null, authorizer: null }, clock, nonce: () => `synthetic-nonce-${String(nonce += 1).padStart(8, '0')}` });
async function sandbox(plan: JudgePlan, tree: Tree): Promise<{ code: string; right: boolean[] | null; exitCode: number | null | undefined }> {
  const w = await SandboxWorld.isolated(), id = await w.opened({}, snapshot(Object.fromEntries(tree)));
  const a = await w.judge(id, casesOf(plan), {}, Object.fromEntries(plan.drivers));
  await w.executor.destroy(id);
  return { code: a.ok ? 'OK' : a.code, right: a.run?.output.judged?.outcomes.map((o) => o.outcome === 'passed') ?? null, exitCode: a.run?.exitCode };
}

const plans = fixtureIds().flatMap((id) => loadJudgePlan(id) ?? []);

test('both judges give the same outcome for each question about the base, the repair and a change that breaks the module', { skip }, async (t) => {
  // These may not get lost. A new fixture with a plan is compared as well.
  const known = ['agent-duplicate-delivery', 'agent-revoked-grant', 'ci-skipped-suite', 'cloudflare-missing-binding', 'd1-archived-deals', 'frontend-caller-mismatch', 'mcp-unchecked-arguments', 'react-stale-response', 'worker-tenant-scope'];
  assert.deepEqual(known.filter((id) => !plans.some((p) => p.id === id)), []);
  const rows: string[] = [];
  const compare = async (plan: JudgePlan): Promise<void> => {
    const { solution } = loadFixture(plan.id), repaired = applyChange(plan.base, solution);
    const file = solution.changes.map((c) => c.path).find(isModule)!;
    const broken = diffTrees(plan.base, treeOf([...plan.base].filter(([p]) => p !== file).concat([[file, 'export default {']])));
    const [good, bad, base, after, wrecked] = await Promise.all([trial(plan, solution), trial(plan, broken), sandbox(plan, plan.base), sandbox(plan, repaired), sandbox(plan, applyChange(plan.base, broken))]);
    const said = (j: Judgement, phase: string): boolean[] => j.steps.filter((s) => s.phase === phase).map((s) => s.outcome === 'agrees');
    assert.deepEqual(base.right, said(good, 'before'), `${plan.id}: base`);
    assert.deepEqual(after.right, said(good, 'after'), `${plan.id}: repair`);
    assert.deepEqual(wrecked.right, said(bad, 'after'), `${plan.id}: broken`);
    assert.deepEqual([good.verdict, after.code], ['repaired', 'OK'], plan.id);
    // The guest ended with 0 each time. That is no evidence.
    assert.deepEqual([base.code, base.exitCode, wrecked.code, wrecked.exitCode], ['ANSWERS_WRONG', 0, 'ANSWERS_WRONG', 0], plan.id);
    assert.ok(bad.verdict !== 'repaired' && !said(bad, 'after').includes(true), plan.id);
    rows.push(`${plan.id}: ${plan.probes.length} questions, base wrong on ${base.right!.filter((x) => !x).length}`);
  };
  for (let i = 0; i < plans.length; i += 3) await Promise.all(plans.slice(i, i + 3).map(compare));
  t.diagnostic(rows.sort().join('; '));
});

test('both judges refuse the same questions that could not judge anything', () => {
  for (const plan of plans) {
    const [first, ...others] = plan.probes, cases = casesOf(plan), one = cases[0]!;
    assert.deepEqual([planIssues(plan), checkInventory(inventoryOf(plan)).cases.length], [[], plan.probes.length], plan.id);
    const pairs: [string, Partial<JudgePlan>, object][] = [
      ['no question', { probes: [] }, { cases: [] }],
      ['one constant answers all', { probes: plan.probes.map((p) => ({ ...p, want: 1 })) }, { cases: cases.map((c) => ({ ...c, expect: { returns: 1 } })) }],
      ['a question twice', { probes: [first!, ...others, { ...first!, id: 'again' }] }, { cases: [...cases, { ...one, id: 'again' }] }],
      ['an id twice', { probes: [first!, ...others, first!] }, { cases: [...cases, one] }],
      ['the program is missing', { drivers: treeOf([]) }, { programs: {} }],
      ['an answer that is no data', { probes: [{ ...first!, want: undefined as never }, ...others] }, { cases: [{ ...one, expect: { returns: undefined } }, ...cases.slice(1)] }],
      ['a salt that could be guessed', { salt: 'short' }, { salt: 'short' }],
    ];
    for (const [why, over, change] of pairs) {
      assert.ok(planIssues({ ...plan, ...over }).length, `trial judge, ${plan.id}: ${why}`);
      assert.throws(() => checkInventory(inventoryOf(plan, change)), { code: 'SPEC_INVALID' }, `sandbox judge, ${plan.id}: ${why}`);
    }
  }
});

test('a stale, partial or failed record is never a pass, whatever the exit code was', () => {
  for (const plan of plans) {
    const inventory = inventoryOf(plan), wanted = { inventory: inventoryDigest(inventory), cases: inventory.cases.map((c) => c.id) };
    const record = { schemaVersion: 'axal.judgment/1' as const, inventory: wanted.inventory, outcomes: wanted.cases.map((id) => ({ id, outcome: 'passed' as const })) };
    assert.equal(judgmentProblem(record, wanted), null);
    // One expected answer changed since the run: another inventory, and another plan.
    const probes = plan.probes.map((p, i) => (i ? p : { ...p, want: 'changed' })), newer = inventoryOf({ ...plan, probes });
    assert.notEqual(judgePlanDigest({ ...plan, probes }), judgePlanDigest(plan));
    assert.equal(judgmentProblem(record, { ...wanted, inventory: inventoryDigest(newer) }), 'NOT_JUDGED', plan.id);
    assert.equal(judgmentProblem({ ...record, outcomes: record.outcomes.slice(1) }, wanted), 'NOT_JUDGED');
    assert.equal(judgmentProblem({ ...record, outcomes: record.outcomes.map((o, i) => (i ? o : { ...o, outcome: 'wrong' })) }, wanted), 'NOT_PASSED');
    assert.equal(isJudgment({ ...record, outcomes: record.outcomes.map((o) => ({ ...o, outcome: 'skipped' })) }, wanted), false);
  }
  // The row that the check of the product ignores when the process ends with 0.
  const expected = [{ file: 'a.test.ts', name: 'one' }], row = (outcome: 'passed' | 'failed' | 'skipped' | 'todo' | 'cancelled', name = 'one') => ({ id: testId('a.test.ts', name), outcome });
  const run = (...observed: ReturnType<typeof row>[]) => testRunProblem(expected, { schemaVersion: 'axal.test-run/1', observed });
  assert.equal(run(row('passed')), null);
  for (const o of ['failed', 'skipped', 'todo', 'cancelled'] as const) assert.deepEqual([run(row(o)), run(row('passed'), row(o, 'two'))], ['NOT_PASSED', 'NOT_PASSED'], o);
  assert.deepEqual([run(), run(row('passed', 'two')), run(row('passed'), row('passed'))], ['NOT_REPORTED', 'NOT_REPORTED', 'REPORTED_TWICE']);
  assert.equal(testRunProblem(expected, { schemaVersion: 'axal.test-run/1', observed: digestOf('x') }), 'NOT_REPORTED');
});
