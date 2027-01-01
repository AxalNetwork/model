import { digestOf, type Sha256Digest } from '#shared';

export type TestLine = { file: string | null; name: string; depth: number; suite: boolean; state: 'passed' | 'failed' | 'skipped' | 'cancelled' | 'todo' };
/** One started file and how many of its tests passed. */
export type FileLine = { started: string; passed: number };
type Counts = Record<TestLine['state'], number>;
type Summary = Counts & { tests: number; suites: number };
type ResultLine = TestLine | FileLine | { summary: Summary };
export type TestIdentity = { file: string; name: string };
export type Tests = Counts & { files: number; /** Of the names of all tests that passed. */ digest: Sha256Digest; terminal?: true };
export type StepState = 'passed' | 'failed' | 'incomplete' | 'unavailable';

const states = ['passed', 'failed', 'skipped', 'cancelled', 'todo'] as const;
const count = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const name = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

export function readLines(raw: string): ResultLine[] {
  return raw.split('\n').filter(Boolean).map((line) => {
    const row: unknown = JSON.parse(line);
    if (!record(row)) throw new Error('Invalid test result');
    if ('summary' in row) {
      const { summary } = row;
      if (record(summary) && [...states, 'tests', 'suites'].every((key) => count(summary[key]))) return row as unknown as ResultLine;
    } else if ('started' in row) {
      if (name(row['started']) && count(row['passed'])) return row as FileLine;
    } else if (name(row['name']) && (name(row['file']) || row['file'] === null) && count(row['depth']) && typeof row['suite'] === 'boolean' &&
      states.some((state) => state === row['state'])) return row as TestLine;
    throw new Error('Invalid test result');
  });
}

/**
 * What a test run shows. An exit code of 0 is not enough: a file without a result, a skipped test or a missing required test
 * makes it `incomplete`.
 */
export function judgeTests(exit: number, lines: readonly ResultLine[], expected: { files: readonly string[]; required: readonly string[]; cases?: readonly TestIdentity[]; inventoryChanged?: boolean }): { state: StepState; tests: Tests; silent: string[]; reasons: string[] } {
  const events = lines.filter((l): l is TestLine => 'name' in l), files = lines.filter((l): l is FileLine => 'started' in l);
  const leaves = events.filter((l) => !l.suite), suites = events.filter((l) => l.suite);
  const n = (state: TestLine['state']): number => leaves.filter((l) => l.state === state).length;
  const disqualified = (state: Exclude<TestLine['state'], 'passed'>): number => events.filter((l) => l.state === state).length;
  const passed = leaves.filter((l) => l.state === 'passed' && l.name !== l.file);
  const ran = new Set(files.filter((l) => l.passed > 0).map((l) => l.started));
  const discovered = new Set(expected.files), silent = expected.files.filter((f) => !ran.has(f));
  const missing = expected.required.some((f) => !discovered.has(f) || !ran.has(f));
  const identities = new Set(passed.map((l) => JSON.stringify([l.file, l.name])));
  const missingCase = expected.cases?.some((l) => !identities.has(JSON.stringify([l.file, l.name])));
  const summaries = lines.flatMap((l) => 'summary' in l ? [l.summary] : []);
  const last = lines.at(-1), summary = summaries.length === 1 && last && 'summary' in last ? last.summary : null;
  const terminal = summary && states.every((state) => n(state) === summary[state]) && leaves.length === summary.tests &&
    suites.length === summary.suites && files.reduce((total, file) => total + file.passed, 0) === summary.passed;
  const tests: Tests = { files: ran.size, passed: passed.length, failed: disqualified('failed'), skipped: disqualified('skipped'), cancelled: disqualified('cancelled'), todo: disqualified('todo'),
    digest: digestOf(passed.map((l) => `${l.file}\n${l.depth}\n${l.name}`).sort()), ...(terminal ? { terminal: true } : {}) };
  const reasons = [exit !== 0 && 'EXIT_NOT_ZERO', tests.failed > 0 && 'TEST_FAILED', tests.cancelled > 0 && 'TEST_CANCELLED',
    tests.skipped > 0 && 'TEST_SKIPPED', tests.todo > 0 && 'TEST_TODO', passed.length === 0 && 'NO_TESTS_PASSED',
    !terminal && 'TEST_SUMMARY_MISSING_OR_INCONSISTENT', silent.length > 0 && 'FILE_WITHOUT_RESULT',
    (expected.inventoryChanged || new Set(files.map((file) => file.started)).size !== files.length ||
      files.some((file) => !discovered.has(file.started))) && 'TEST_INVENTORY_CHANGED',
    missing && 'REQUIRED_TEST_MISSING', missingCase && 'REQUIRED_CASE_MISSING'].filter((x): x is string => typeof x === 'string');
  return { state: !reasons.length ? 'passed' : exit !== 0 || tests.failed || tests.cancelled ? 'failed' : 'incomplete', tests, silent, reasons };
}
