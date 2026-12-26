import assert from 'node:assert/strict';
import test from 'node:test';
import { testId, testRunProblem, type TestRun } from '#shared';
import { assertionId } from '../runner/index.ts';
import { readTests } from './index.ts';

const FILE = 'test/a.test.mjs', expected = [{ file: FILE, name: 'suite > adds' }];
const row = (over: object = {}) => ({ file: `/work/${FILE}`, name: ['suite', 'adds'], suite: false, outcome: 'passed', ...over });
const report = (over: object = {}) => JSON.stringify({ format: 'axal.sandbox-tests/1', rows: [row(), row({ name: ['suite'], suite: true })], ended: [`/work/${FILE}`], runs: 1, ...over });
const read = (...lines: string[]) => readTests(Buffer.from(lines.join('\n')), [FILE]);

test('one complete report becomes a test run, and other error output stays', () => {
  const { tests, stderr } = read('a warning', report(), 'the end');
  assert.deepEqual(tests, { schemaVersion: 'axal.test-run/1', observed: [{ id: testId(FILE, 'suite > adds'), outcome: 'passed' }] });
  assert.equal(testRunProblem(expected, tests), null);
  assert.equal(stderr.toString(), 'a warning\nthe end');
  assert.equal(testId(FILE, 'x', 1), assertionId(FILE, 'x', 1), 'the trial runner gives the same ids');
});

test('a missing, repeated, cut or incomplete report is no test run', () => {
  const cases: [string, string[]][] = [
    ['no report', ['ok']], ['the report twice', [report(), report()]], ['a second one on the line of another', [`x${report()}`, report()]], ['a cut report', [report().slice(0, -9)]], ['another version', [report({ format: 'axal.sandbox-tests/2' })]],
    ['the run never ended', [report({ runs: 0 })]], ['the run ended twice', [report({ runs: 2 })]], ['the file never ended', [report({ ended: [] })]], ['the file ended twice', [report({ ended: [`/work/${FILE}`, `/work/${FILE}`] })]],
    ['a file nobody asked for ended', [report({ ended: ['/work/test/b.test.mjs'] })]], ['a row that the reporter cannot write', [report({ rows: [row({ outcome: 'great' })] })]], ['no rows at all', [report({ rows: null })]],
  ];
  for (const [why, lines] of cases) assert.equal(read(...lines).tests, null, why);
});

test('a test run proves only the tests that were expected, each once and each passed', () => {
  const run = (...observed: [string, number, string][]): TestRun => ({ schemaVersion: 'axal.test-run/1', observed: observed.map(([name, n, outcome]) => ({ id: testId(FILE, name, n), outcome: outcome as 'passed' })) });
  const one: [string, number, string] = ['suite > adds', 0, 'passed'];
  for (const [want, of] of [[null, run(one)], ['NOT_REPORTED', run(['other', 0, 'passed'])], ['NOT_REPORTED', run()], ['REPORTED_TWICE', run(one, one)], ['REPORTED_TWICE', run(one, ['suite > adds', 1, 'passed'])], ['NOT_PASSED', run(one, ['other', 0, 'failed'])], ['NOT_PASSED', run(['suite > adds', 0, 'skipped'])], ['NOT_REPORTED', run(one, [FILE, 0, 'passed'])]] as const) assert.equal(testRunProblem(expected, of), want);
  for (const none of [[], null, [{ file: FILE, name: FILE }], [{ file: FILE, name: ' ' }], [{ file: FILE }]]) assert.equal(testRunProblem(none, run(one)), 'NOTHING_EXPECTED');
  for (const no of [null, {}, { schemaVersion: 'axal.test-run/2', observed: [{ id: testId(FILE, 'suite > adds'), outcome: 'passed' }] }]) assert.equal(testRunProblem(expected, no), 'NOT_REPORTED');
  // A suite that was skipped or broke reports none of its tests, so it counts itself.
  assert.equal(testRunProblem(expected, read(report({ rows: [row(), row({ name: ['later'], suite: true, outcome: 'skipped' })] })).tests), 'NOT_PASSED');
});
