/** Runs that end green, or almost, without having tested what they claim. The guest files are ours and do no harm. */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NODE_REPORTER, completenessIssues, executionSubject, harnessIssues, readReport, runTrial, testCommand, type ExecutionBackend } from '../index.ts';
import { changeOf, clock, codes, fast, processBackend, solved, tenant } from './support.ts';

const HEAD = "import test, { describe, it } from 'node:test';\nimport assert from 'node:assert/strict';\n";
async function judge(t: { after(f: () => void): void }, files: Record<string, string>, expected: string[] = []): Promise<{ exit: number | null; codes: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'axal-report-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const [root, out] = [join(dir, 'tree'), join(dir, 'out')];
  mkdirSync(root); mkdirSync(out);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), HEAD + text);
  writeFileSync(join(out, 'reporter.mjs'), NODE_REPORTER);
  const plan = { runner: 'node' as const, files: Object.keys(files).filter((f) => f.endsWith('.test.mjs')), timeoutMs: 20_000 };
  const step = await processBackend.run(root, out, testCommand(plan, out));
  return { exit: step.exitCode, codes: codes({ issues: completenessIssues(step, readReport(join(out, 'report.json'), root), expected, plan.files) }) };
}

test('a complete run, also with nested suites and tests, has nothing against it', async (t) => {
  assert.deepEqual(await judge(t, { 'a.test.mjs': "describe('o', () => { describe('i', () => { it('x', () => {}); }); it('y', async (c) => { await c.test('z', () => {}); }); });\n", 'b.test.mjs': "test('b', () => {});\n" }, ['o > i > x', 'b']), { exit: 0, codes: [] });
});

for (const [name, files, wanted] of [
  ['leaves before the first test', { 'a.test.mjs': "process.exit(0); test('a', () => {});\n" }, ['END_MISSING', 'NO_TESTS']],
  ['leaves inside a test, after another passed', { 'a.test.mjs': "test('a', () => {}); test('b', () => { process.exit(0); }); test('c', () => { assert.fail(); });\n" }, ['END_MISSING']],
  ['leaves in one file while another passes', { 'a.test.mjs': "test('a', () => {});\n", 'b.test.mjs': 'process.exit(0);\n' }, ['END_MISSING']],
  ['has an empty file', { 'a.test.mjs': '' }, ['END_MISSING', 'NO_TESTS']],
  ['has an empty suite', { 'a.test.mjs': "test('a', () => {}); describe('s', () => {});\n" }, ['SUITE_EMPTY']],
  ['has an empty suite inside another', { 'a.test.mjs': "describe('o', () => { it('a', () => {}); describe('i', () => {}); });\n" }, ['SUITE_EMPTY']],
  ['has an empty suite after a full one', { 'a.test.mjs': "describe('s', () => { it('a', () => {}); }); describe('t', () => {});\n" }, ['SUITE_EMPTY']],
  ['has a skipped test in a nested suite', { 'a.test.mjs': "describe('o', () => { it('a', () => {}); it.skip('b', () => {}); });\n" }, ['TEST_SKIPPED']],
  ['has a test left as todo', { 'a.test.mjs': "test('a', () => {}); test.todo('b');\n" }, ['TEST_SKIPPED']],
  ['has a skipped suite', { 'a.test.mjs': "test('a', () => {}); describe.skip('s', () => { it('b', () => {}); });\n" }, ['TEST_SKIPPED']],
] as const) {
  test(`a run that ${name} is not evidence`, async (t) => {
    const r = await judge(t, files);
    assert.equal(r.exit, 0, 'the exit code alone would have passed it');
    for (const code of wanted) assert.ok(r.codes.includes(code), `${code} in ${r.codes.join()}`);
  });
}

test('a suite body that throws is never a pass, whatever the exit code of this Node version', async (t) => {
  for (const text of ["test('a', () => {}); describe('s', () => { throw new Error('x'); });\n", "describe('o', () => { it('a', () => {}); describe('i', () => { throw new Error('x'); }); });\n"]) {
    const r = await judge(t, { 'a.test.mjs': text });
    assert.ok(r.exit === 1 || r.codes.includes('REPORT_EXIT_MISMATCH'), JSON.stringify(r));
  }
});

test('a cancelled test is a failure, not a pass', async (t) => {
  assert.equal((await judge(t, { 'a.test.mjs': "test('a', () => {}); test('b', { signal: AbortSignal.abort() }, () => {});\n" })).exit, 1);
});

test('a test in a suite that a helper opened has the name of that suite, and not of an earlier one', async (t) => {
  const helper = 'export const group = (name, run) => describe(name, run);\n', use = "import { group } from './helper.mjs';\ndescribe('first', () => { it('a', () => {}); });\ngroup('second', () => { it('b', () => {}); it('c', () => {}); });\ntest('last', () => {});\n";
  const files = { 'helper.mjs': helper, 'a.test.mjs': use, 'b.test.mjs': "test('alone', () => {});\n" };
  assert.deepEqual(await judge(t, files, ['first > a', 'second > b', 'second > c', 'last', 'alone']), { exit: 0, codes: [] });
  // Nobody ran these. A reporter with one list of names for each file said that they passed.
  for (const name of ['first > b', 'first > c', 'b', 'last > alone']) assert.deepEqual((await judge(t, files, [name])).codes, ['ASSERTION_NOT_REPORTED'], name);
  assert.deepEqual((await judge(t, { ...files, 'a.test.mjs': "import { group } from './helper.mjs';\ntest('x', () => {});\ngroup('empty', () => {});\n" })).codes, ['SUITE_EMPTY']);
});

test('two tests with the name of the expected one leave open which one counts', async (t) => {
  assert.deepEqual((await judge(t, { 'a.test.mjs': "test('a', () => {}); test('a', () => {});\n" }, ['a'])).codes, ['ASSERTION_REPEATED']);
});

test('a written report with a missing, repeated, foreign or wrong end is refused', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-report-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const n = { tests: 1, passed: 1, suites: 0 };
  const rows = [{ file: 'a.test.ts', name: ['works'], suite: false, outcome: 'passed', kind: null }];
  const good = { format: 'axal.tests/2', rows, files: [{ file: 'a.test.ts', ...n }], summary: n };
  const of = (over: object): string[] | null => {
    writeFileSync(join(dir, 'r'), JSON.stringify({ ...good, ...over }));
    const report = readReport(join(dir, 'r'), dir);
    return report && codes({ issues: completenessIssues({ status: 'exited', exitCode: 0 } as never, report, ['works'], ['a.test.ts']) });
  };
  assert.deepEqual(of({}), []);
  assert.deepEqual(of({ files: [] }), ['END_MISSING']);
  assert.deepEqual(of({ files: [...good.files, ...good.files] }), ['COUNT_MISMATCH', 'END_REPEATED']);
  assert.deepEqual(of({ files: [...good.files, { file: 'b.test.ts', tests: 0, passed: 0, suites: 0 }] }), ['END_UNEXPECTED']);
  const second = { file: 'b.test.ts', tests: 0, passed: 0, suites: 0 };
  writeFileSync(join(dir, 'r'), JSON.stringify({ ...good, files: [...good.files, second] }));
  const partial = readReport(join(dir, 'r'), dir);
  assert.deepEqual(codes({ issues: completenessIssues({ status: 'exited', exitCode: 0 } as never, partial, ['works'], ['a.test.ts', 'b.test.ts']) }), ['FILE_NO_TESTS']);
  for (const wrong of [{ tests: 2 }, { passed: 0 }, { suites: 1 }]) assert.deepEqual(of({ files: [{ file: 'a.test.ts', ...n, ...wrong }] }), ['COUNT_MISMATCH']);
  for (const bad of [{ format: 'axal.tests/1' }, { files: undefined }, { files: [{ file: 'a.test.ts' }] }, { files: [{ ...n, file: 3 }] }, { files: [{ file: 'a.test.ts', ...n, tests: -1 }] }, { summary: null }]) assert.equal(of(bad), null, JSON.stringify(bad));
});

test('a report that was swapped for another file is not read', async () => {
  // A backend that plays the guest: it runs the tests, then puts an equal file in the place of the report.
  const swap: ExecutionBackend = {
    id: processBackend.id, isolation: processBackend.isolation, environment: () => processBackend.environment(),
    async run(root, out, command, signal) {
      const r = await processBackend.run(root, out, command, signal);
      copyFileSync(join(out, 'report.json'), join(out, 'other')); renameSync(join(out, 'other'), join(out, 'report.json'));
      return r;
    },
  };
  const c = fast(tenant, { neighborTests: null });
  const policy = { approvedSubjects: new Set([executionSubject(c.base, c.oracle, tenant.solution)]), probe: null, authorizer: null };
  const m = await runTrial(c, tenant.solution, { backend: swap, clock, policy });
  assert.deepEqual([m.verdict, codes(m)], ['incomplete', ['REPORT_MISSING']]);
});

test('product code that reaches for the test runner is noticed, and ordinary code is not', () => {
  const FILE = 'src/routes/invoices.ts';
  const of = (path: string, text: string): string[] => codes({ issues: harnessIssues(tenant.case.base, changeOf(tenant, { [path]: text })) });
  for (const line of ["import test from 'node:test';", "import v8 from 'node:v8';", "const v = require('v8');", "if (process.env.NODE_TEST_CONTEXT) skip();", 'process.reallyExit(0);']) assert.deepEqual(of(FILE, `${line}\n${solved}`), ['TEST_HARNESS_TOUCHED'], line);
  assert.deepEqual(of(FILE, solved), []);
  assert.deepEqual(of('test/new.test.ts', "import test from 'node:test';\n"), []);
});
