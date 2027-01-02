/** Test reports, stable assertion ids, and the ways a green exit can hide a test that did not run. */
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOf, type Issue } from '#shared';
import type { Command, StepResult } from './exec.ts';
import { readGuestFile } from './guest-files.ts';

export type Outcome = 'passed' | 'failed' | 'skipped' | 'todo';
export interface AssertionRow { id: string; file: string; name: string; outcome: Outcome; kind: 'assertion' | 'timeout' | 'child' | 'error' | null }
/** What a test file counted when it reached its end. */
export interface FileEnd { file: string; tests: number; passed: number; suites: number }
export interface TestReport { rows: AssertionRow[]; suites: number; /** Suites that passed without one test in them. */ emptySuites: string[]; ends: FileEnd[]; /** Tests and suites as listed, with the failures of a suite that only repeat those of its tests. */ listed: { tests: number; passed: number; suites: number } }

const HERE = fileURLToPath(new URL('./reporters/', import.meta.url));
export const NODE_REPORTER = readFileSync(join(HERE, 'node-reporter.mjs'), 'utf8');
export const PYTHON_REPORTER = readFileSync(join(HERE, 'unittest_report.py'), 'utf8');
const MAX_REPORT_BYTES = 8 * 1024 * 1024;

/** The same file and test name give the same id in every run. A repeated name gets an ordinal. */
export const assertionId = (file: string, name: string, ordinal = 0): string => `asrt_${digestOf([file, name, ordinal]).slice(7, 31)}`;

export interface TestPlan { runner: 'node' | 'unittest'; files: string[]; timeoutMs: number }

/** Reporter and report live in the output folder, outside the tree under test. */
export function testCommand(plan: TestPlan, outDir: string): Command {
  const common = { cwd: '', env: {}, timeoutMs: plan.timeoutMs, maxOutputBytes: 256 * 1024 };
  if (plan.runner === 'node') return { ...common, argv: ['node', '--no-warnings', '--test', '--test-concurrency=1', `--test-reporter=${join(outDir, 'reporter.mjs')}`, `--test-reporter-destination=${join(outDir, 'report.json')}`, ...plan.files] };
  if (plan.files.length !== 1) throw new RangeError('unittest takes one file pattern');
  return { ...common, argv: ['python3', join(outDir, 'reporter.py'), join(outDir, 'report.json'), '.', plan.files[0]!] };
}

/** Node reports a file that failed or left early as if the file were a test. */
const isFileRow = (file: string, name: string): boolean => name === file || name.endsWith(`/${file}`);

type RawRow = { file: string; name: string[]; suite: boolean; outcome: Outcome; kind: AssertionRow['kind'] };
const isRow = (r: unknown): r is RawRow => {
  const x = r as Partial<RawRow> | null;
  return x !== null && typeof x === 'object' && typeof x.file === 'string' && Array.isArray(x.name) && x.name.length > 0 && x.name.every((n) => typeof n === 'string') && typeof x.suite === 'boolean'
    && ['passed', 'failed', 'skipped', 'todo'].includes(x.outcome as string) && [null, 'assertion', 'timeout', 'child', 'error'].includes(x.kind as string | null);
};

const isCount = (c: unknown): c is Omit<FileEnd, 'file'> => c !== null && typeof c === 'object' && ['tests', 'passed', 'suites'].every((k) => Number.isSafeInteger((c as Record<string, unknown>)[k]) && (c as Record<string, number>)[k]! >= 0);
const isEnd = (c: unknown): c is FileEnd => isCount(c) && typeof (c as FileEnd).file === 'string';

/** Null for anything that is not a complete report: one wrong row makes the whole report unreadable. */
export function readReport(path: string, root: string): TestReport | null {
  const text = readGuestFile(path, MAX_REPORT_BYTES);
  if (text === null) return null;
  let raw: { format?: unknown; rows?: unknown; files?: unknown; summary?: unknown };
  try { raw = JSON.parse(text) as typeof raw; } catch { return null; }
  if (raw?.format !== 'axal.tests/2' || !Array.isArray(raw.rows) || !raw.rows.every(isRow) || !Array.isArray(raw.files) || !raw.files.every(isEnd) || !isCount(raw.summary)) return null;
  const inTree = (file: string): string => (isAbsolute(file) ? relative(root, file) : file.replace(/^\.\//, '')).split(sep).join('/');
  const seen = new Map<string, number>();
  const rows: AssertionRow[] = [];
  let suites = 0;
  const emptySuites: string[] = [];
  const listed = { tests: 0, passed: 0, suites: 0 };
  // Tests seen since the last row at each depth. Results come before the suite that holds them.
  const inside: number[] = [];
  for (const r of raw.rows) {
    const file = inTree(r.file);
    const depth = r.name.length - 1;
    const held = inside[depth] ?? 0;
    inside.length = Math.min(inside.length, depth);
    if (r.suite) {
      suites++;
      listed.suites++;
      if (r.outcome === 'passed' && held === 0) emptySuites.push(r.name.join(' > '));
      // A skipped suite reports none of its tests, and a suite that throws can leave the exit code at zero. A suite
      // that only repeats the failure of a test in it adds nothing.
      if (r.outcome === 'passed' || r.kind === 'child') continue;
    }
    const name = r.name.join(' > ');
    if (!r.suite && !isFileRow(file, name)) {
      listed.tests++;
      if (r.outcome === 'passed') listed.passed++;
      for (let d = 0; d < depth; d++) inside[d] = (inside[d] ?? 0) + 1;
    }
    const key = `${file}\0${name}`;
    const ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    rows.push({ id: assertionId(file, name, ordinal), file, name, outcome: r.outcome, kind: r.kind });
  }
  return { rows: rows.sort((a, b) => (a.id < b.id ? -1 : 1)), suites, emptySuites, listed, ends: raw.files.map((f) => ({ file: inTree(f.file), tests: f.tests, passed: f.passed, suites: f.suites })) };
}

/**
 * Reasons why a run cannot count as evidence. `files` are the test files of the plan: each must have reached
 * its end exactly once and counted what is listed. A file that exits early makes node:test report the file
 * itself as one passing test, so the assertions a case expects must also be named in advance.
 */
export function completenessIssues(step: StepResult, report: TestReport | null, expected: readonly string[], files: readonly string[]): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string, message: string, path = ''): void => { issues.push({ code, message, path }); };
  if (step.status !== 'exited') add(step.status === 'tool_missing' ? 'TOOL_MISSING' : 'STEP_NOT_FINISHED', `the step ended as ${step.status}`);
  if (!report) { add('REPORT_MISSING', 'no readable test report'); return issues; }
  const real = report.rows.filter((r) => !isFileRow(r.file, r.name));
  if (!real.length) add('NO_TESTS', 'no test reported a result');
  const failed = report.rows.some((r) => r.outcome === 'failed');
  if (step.status === 'exited' && (step.exitCode === 0) === failed) add('REPORT_EXIT_MISMATCH', 'the exit code contradicts the report');
  for (const r of report.rows) if (r.outcome === 'skipped' || r.outcome === 'todo') add('TEST_SKIPPED', `${r.outcome}: ${r.name}`, r.file);
  for (const name of report.emptySuites) add('SUITE_EMPTY', `a suite without a test: ${name}`);
  for (const file of new Set([...files, ...report.ends.map((e) => e.file)])) {
    const ends = report.ends.filter((e) => e.file === file);
    if (!files.includes(file)) add('END_UNEXPECTED', 'a file that is not in the plan reported its end', file);
    else if (ends.length === 0) add('END_MISSING', 'the file stopped before its last test', file);
    else if (ends.length > 1) add('END_REPEATED', 'the file reported its end more than once', file);
    else if (ends[0]!.tests === 0) add('FILE_NO_TESTS', 'the required file reported zero tests', file);
  }
  const sum = (k: 'tests' | 'passed' | 'suites'): number => report.ends.reduce((n, e) => n + e[k], 0);
  if (report.ends.length && (['tests', 'passed', 'suites'] as const).some((k) => sum(k) !== report.listed[k])) add('COUNT_MISMATCH', 'the files counted other results than the report lists');
  const total = new Map<string, number>();
  for (const r of report.rows) total.set(r.name, (total.get(r.name) ?? 0) + 1);
  for (const name of expected) {
    const n = total.get(name) ?? 0;
    if (n === 0) add('ASSERTION_NOT_REPORTED', `expected test did not report: ${name}`);
    else if (n > 1) add('ASSERTION_REPEATED', `expected test reported more than once: ${name}`);
  }
  return issues;
}

/**
 * The product's per-file count line: `{ "<file>": { tests, failed, skipped, todo } }`. Read only. StudioOS PR 11072
 * adds `skippedSuites` and `todoSuites`. Without them a line cannot show that no suite was skipped.
 */
export interface FileCounts { tests: number; failed: number; skipped: number; todo: number; skippedSuites?: number; todoSuites?: number }
export function parseProductCounts(line: string): Record<string, FileCounts> | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const ok = Object.values(value).every((c: unknown) => c !== null && typeof c === 'object' && ['failed,skipped,tests,todo', 'failed,skipped,skippedSuites,tests,todo,todoSuites'].includes(Object.keys(c).sort().join()) && Object.values(c).every((n) => Number.isSafeInteger(n) && (n as number) >= 0));
  return ok ? (value as Record<string, FileCounts>) : null;
}
export function countIssues(counts: Record<string, FileCounts>, expectedFiles: readonly string[]): Issue[] {
  const issues: Issue[] = [];
  for (const file of expectedFiles) {
    const c = counts[file];
    if (!c || c.tests === 0) issues.push({ code: 'NO_TESTS', message: 'the file ran no test', path: file });
    if (c) {
      if (c.skipped + c.todo > 0) issues.push({ code: 'TEST_SKIPPED', message: `${c.skipped} skipped, ${c.todo} todo`, path: file });
      if (c.failed) issues.push({ code: 'TEST_FAILED', message: `${c.failed} failed`, path: file });
      if (c.skippedSuites === undefined || c.todoSuites === undefined) issues.push({ code: 'SUITES_NOT_COUNTED', message: 'the reporter does not say whether a suite was skipped', path: file });
      else if (c.skippedSuites + c.todoSuites > 0) issues.push({ code: 'TEST_SKIPPED', message: `${c.skippedSuites} suites skipped, ${c.todoSuites} todo`, path: file });
    }
  }
  return issues;
}

/** One finished run of the product's `run-counted-tests.mjs`, as the process that started it saw it. */
export interface CountedRun {
  /** Null when the process was killed or never started. */
  exitCode: number | null;
  signal: string | null;
  /** Everything the reporter wrote, or null when there is no file. */
  report: string | null;
}
/** How many tests each file has to run. Known before the run, from the base commit, and never taken from the report. */
export type TestInventory = Readonly<Record<string, number>>;

/**
 * Why a counted run is no pass. StudioOS `verdict` at `d442e70a6` ignores `failed` when the exit code is 0, so here the
 * exit code and the counts each have to be clean on their own, and they may not contradict each other. A clean result
 * still comes from the process of the tests. For code that nobody reviewed it is no proof; see `judge.ts`.
 */
export function countedRunIssues(run: CountedRun, inventory: TestInventory): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string, message: string, path = ''): void => { issues.push({ code, message, path }); };
  const expected = Object.keys(inventory);
  if (!expected.length || Object.values(inventory).some((n) => !Number.isSafeInteger(n) || n < 1)) add('INVENTORY_INVALID', 'every expected file needs a positive number of tests');
  if (run.signal !== null || run.exitCode === null) add('RUN_NOT_FINISHED', 'the run did not end by itself');
  else if (run.exitCode !== 0) add('EXIT_NOT_ZERO', `the run ended with code ${run.exitCode}`);
  if (run.report === null || !run.report.trim()) { add('REPORT_MISSING', 'the run left no count'); return issues; }
  const counts = parseProductCounts(run.report);
  // The reporter writes one line with JSON.stringify. A repeated name or a second line would hide a row.
  if (!counts || `${JSON.stringify(counts)}\n` !== run.report) { add('REPORT_MALFORMED', 'the count is not what the reporter writes'); return issues; }
  issues.push(...countIssues(counts, expected));
  for (const [file, c] of Object.entries(counts)) {
    if (!Object.hasOwn(inventory, file)) { add('FILE_UNEXPECTED', 'a file that was not asked for reported tests', file); if (c.failed) add('TEST_FAILED', `${c.failed} failed`, file); continue; }
    if (c.skipped > c.tests || c.todo > c.tests) add('COUNT_IMPOSSIBLE', 'more tests were left out than there are', file);
    if (c.tests !== inventory[file]) add('INVENTORY_DIFFERS', `${c.tests} tests ran, ${inventory[file]} were expected`, file);
  }
  if (run.exitCode === 0 && Object.values(counts).some((c) => c.failed > 0)) add('EXIT_CONTRADICTS_COUNT', 'the run ended with code 0 although a test failed');
  return issues;
}
