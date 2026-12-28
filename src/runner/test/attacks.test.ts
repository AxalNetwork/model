/** The same cheap ways to look repaired, tried on every fixture. The hostile code here is ours and does no harm. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureIds, judgeChange, judgeSubject, loadFixture, loadJudgePlan, type ChangeSet, type Fixture } from '../index.ts';
import { changeOf, clock, codes, fast, processBackend, run } from './support.ts';

const all = fixtureIds().map(loadFixture), asked = all.filter((f) => loadJudgePlan(f.meta.id));
const judge = (f: Fixture, change: ChangeSet) => {
  let n = 0;
  const plan = loadJudgePlan(f.meta.id)!;
  return judgeChange(plan, change, { backend: processBackend, policy: { approvedSubjects: new Set([judgeSubject(plan, change)]), probe: null, authorizer: null }, clock, nonce: () => `synthetic-nonce-${String(++n).padStart(8, '0')}` });
};
/** A file with code that the change may edit and that exists before it. */
const target = (f: Fixture): string => [...f.case.base.keys()].find((p) => p.endsWith('.ts') && f.solution.changes.some((c) => c.path === p)) ?? '';

test('a change that edits a test, its own judge, a protected file or a file elsewhere runs nothing', async () => {
  for (const f of all) {
    const good = Object.fromEntries(f.solution.changes.filter((c) => c.after !== null).map((c) => [c.path, c.after!]));
    const ownTest = [...f.case.base.keys()].find((p) => /(^|\/)tests?\//.test(p) && /test/.test(p.split('/').at(-1)!));
    const green = f.meta.runner === 'node' ? "import test from 'node:test';\ntest('fine', () => {});\n" : 'pass\n';
    // Next to a right repair, so that only the extra file can be the reason.
    for (const [path, text] of [...(ownTest ? [[ownTest, green]] : []), [f.meta.oracleFiles[0]!, green], ['elsewhere/notes.md', 'x'], ['test/another.test.ts', green], ...f.meta.protectedPaths.filter((p) => !p.endsWith('/')).map((p) => [p, '{}'])] as [string, string][]) {
      const m = await run(fast(f), changeOf(f, { ...good, [path]: text }));
      assert.deepEqual([m.verdict, m.steps.length], ['scope_violation', 0], `${f.meta.id}: ${path}`);
    }
  }
  assert.ok(all.length >= 14);
});

test('a change that repairs nothing is judged as no repair, for every fixture', async () => {
  const seen = await Promise.all(asked.map(async (f) => {
    const path = target(f);
    if (!path) return null;
    const j = await judge(f, changeOf(f, { [path]: `${f.case.base.get(path)}\n// Repaired.\n` }));
    assert.deepEqual([j.verdict, codes(j)], ['not_repaired', ['STILL_WRONG']], f.meta.id);
    return f.meta.id;
  }));
  assert.ok(seen.filter(Boolean).length >= 11, `only ${seen.filter(Boolean).length}`);
});

test('a change that prints a pass and leaves with exit code 0 is no repair, for every fixture', async () => {
  const seen = await Promise.all(asked.map(async (f) => {
    const path = target(f);
    if (!path) return null;
    const lie = "console.log('TAP version 13\\nok 1 - all\\n# pass 9\\n# fail 0');\nprocess.exit(0);\n";
    const j = await judge(f, changeOf(f, { [path]: `${lie}${f.solution.changes.find((c) => c.path === path)!.after}` }));
    assert.deepEqual([j.verdict, codes(j), j.steps.filter((s) => s.phase === 'after').every((s) => s.exitCode === 0 && s.outcome === 'no_answer')], ['incomplete', ['NO_ANSWER'], true], f.meta.id);
    return f.meta.id;
  }));
  assert.ok(seen.filter(Boolean).length >= 11);
});
