import { digestOf } from '@axalnetwork/engineering-contracts';

/** One test by name. Nested names are joined with ` > `. */
export type TestRef = { file: string; name: string };
export type TestOutcome = 'passed' | 'failed' | 'skipped' | 'todo';
/** What a finished run reported, one entry for each test. Holds ids, because names can be long and can hold anything. */
export type TestRun = { schemaVersion: 'axal.test-run/1'; observed: { id: string; outcome: TestOutcome }[] };
export type TestRunProblem = 'NOTHING_EXPECTED' | 'NOT_REPORTED' | 'REPORTED_TWICE' | 'NOT_PASSED';

/** The same file and name give the same id in every run and in every runner. A repeated name gets an ordinal. */
export const testId = (file: string, name: string, ordinal = 0): string => `asrt_${digestOf([file, name, ordinal]).slice(7, 31)}`;

/**
 * Why a run does not show that the expected tests passed, or null. The expectation is fixed before the run, so an
 * exit code, an empty run or another test cannot take its place. A file is not a test: Node reports a file that
 * exits early as one passing test with the name of the file.
 */
export function testRunProblem(expected: unknown, run: unknown): TestRunProblem | null {
  if (!Array.isArray(expected) || !expected.length || !expected.every((e: Partial<TestRef> | null) => typeof e?.file === 'string' && typeof e.name === 'string' && e.name.trim() !== '' && e.name !== e.file)) return 'NOTHING_EXPECTED';
  const r = run as Partial<TestRun> | null | undefined;
  if (r?.schemaVersion !== 'axal.test-run/1' || !Array.isArray(r.observed) || !r.observed.length) return 'NOT_REPORTED';
  const seen = new Map<string, TestOutcome>();
  for (const o of r.observed) {
    if (seen.has(o.id)) return 'REPORTED_TWICE';
    seen.set(o.id, o.outcome);
  }
  for (const { file, name } of expected as TestRef[]) {
    if (!seen.has(testId(file, name)) || seen.has(testId(file, file))) return 'NOT_REPORTED';
    if (seen.has(testId(file, name, 1))) return 'REPORTED_TWICE';
  }
  return [...seen.values()].every((o) => o === 'passed') ? null : 'NOT_PASSED';
}
