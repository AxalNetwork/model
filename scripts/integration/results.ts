import { digestOf, type Sha256Digest } from '#shared';

export type TestLine = { file: string | null; name: string; depth: number; suite: boolean; state: 'passed' | 'failed' | 'skipped' | 'cancelled' | 'todo' };
/** One started file and how many of its tests passed. */
export type FileLine = { started: string; passed: number };
export type Tests = { files: number; passed: number; failed: number; skipped: number; cancelled: number; todo: number; /** Of the names of all tests that passed. */ digest: Sha256Digest };
export type StepState = 'passed' | 'failed' | 'incomplete' | 'unavailable';

export function readLines(raw: string): (TestLine | FileLine)[] { return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as TestLine | FileLine); }
/**
 * What a test run shows. An exit code of 0 is not enough: a file without a result, a skipped test or a missing required test
 * makes it `incomplete`.
 */
export function judgeTests(exit: number, lines: readonly (TestLine | FileLine)[], expected: { files: readonly string[]; required: readonly string[]; /** For a run of a part of the files. */ all: boolean }): { state: StepState; tests: Tests; silent: string[]; reasons: string[] } {
  const own = lines.filter((l): l is TestLine => 'name' in l && !l.suite), n = (s: TestLine['state']): number => own.filter((l) => l.state === s).length;
  const passed = own.filter((l) => l.state === 'passed' && l.name !== l.file), ran = new Set(lines.flatMap((l) => ('started' in l && l.passed > 0 ? [l.started] : [])));
  const silent = expected.files.filter((f) => !ran.has(f)), missing = expected.required.filter((f) => !expected.files.includes(f) || !ran.has(f));
  const tests: Tests = { files: ran.size, passed: n('passed'), failed: n('failed'), skipped: n('skipped'), cancelled: n('cancelled'), todo: n('todo'), digest: digestOf(passed.map((l) => `${l.file}\n${l.depth}\n${l.name}`).sort()) };
  const reasons = [exit !== 0 && 'EXIT_NOT_ZERO', tests.failed > 0 && 'TEST_FAILED', tests.cancelled > 0 && 'TEST_CANCELLED', tests.skipped > 0 && 'TEST_SKIPPED', tests.todo > 0 && 'TEST_TODO', silent.length > 0 && 'FILE_WITHOUT_RESULT', expected.all && missing.length > 0 && 'REQUIRED_TEST_MISSING'].filter((x): x is string => typeof x === 'string');
  return { state: !reasons.length ? 'passed' : exit !== 0 || tests.failed || tests.cancelled ? 'failed' : 'incomplete', tests, silent, reasons };
}
