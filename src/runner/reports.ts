/** Test reports, stable assertion ids, and the ways a green exit can hide a test that did not run. */
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOf, type Issue } from '#shared';
import type { Command, StepResult } from './exec.ts';
import { readGuestFile } from './guest-files.ts';

export type Outcome = 'passed' | 'failed' | 'skipped' | 'todo';
export interface AssertionRow { id: string; file: string; name: string; outcome: Outcome; kind: 'assertion' | 'timeout' | 'child' | 'error' | null }
export interface TestReport { rows: AssertionRow[]; suites: number }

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

type RawRow = { file: string; name: string[]; suite: boolean; outcome: Outcome; kind: AssertionRow['kind'] };
const isRow = (r: unknown): r is RawRow => {
  const x = r as Partial<RawRow> | null;
  return x !== null && typeof x === 'object' && typeof x.file === 'string' && Array.isArray(x.name) && x.name.length > 0 && x.name.every((n) => typeof n === 'string') && typeof x.suite === 'boolean'
    && ['passed', 'failed', 'skipped', 'todo'].includes(x.outcome as string) && [null, 'assertion', 'timeout', 'child', 'error'].includes(x.kind as string | null);
};

/** Null for anything that is not a complete report: one wrong row makes the whole report unreadable. */
export function readReport(path: string, root: string): TestReport | null {
  const text = readGuestFile(path, MAX_REPORT_BYTES);
  if (text === null) return null;
  let raw: { format?: unknown; rows?: unknown };
  try { raw = JSON.parse(text) as typeof raw; } catch { return null; }
  if (raw?.format !== 'axal.tests/1' || !Array.isArray(raw.rows) || !raw.rows.every(isRow)) return null;
  const seen = new Map<string, number>();
  const rows: AssertionRow[] = [];
  let suites = 0;
  for (const r of raw.rows) {
    const file = (isAbsolute(r.file) ? relative(root, r.file) : r.file.replace(/^\.\//, '')).split(sep).join('/');
    if (r.suite) {
      suites++;
      // A skipped suite reports none of its tests, and a suite that throws can leave the exit code at zero. A suite
      // that only repeats the failure of a test in it adds nothing.
      if (r.outcome === 'passed' || r.kind === 'child') continue;
    }
    const name = r.name.join(' > ');
    const key = `${file}\0${name}`;
    const ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    rows.push({ id: assertionId(file, name, ordinal), file, name, outcome: r.outcome, kind: r.kind });
  }
  return { rows: rows.sort((a, b) => (a.id < b.id ? -1 : 1)), suites };
}

/**
 * Reasons why a run cannot count as evidence. A file that exits early makes node:test report the file
 * itself as one passing test, so the assertions a case expects must be named in advance.
 */
export function completenessIssues(step: StepResult, report: TestReport | null, expected: readonly string[]): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string, message: string, path = ''): void => { issues.push({ code, message, path }); };
  if (step.status !== 'exited') add(step.status === 'tool_missing' ? 'TOOL_MISSING' : 'STEP_NOT_FINISHED', `the step ended as ${step.status}`);
  if (!report) { add('REPORT_MISSING', 'no readable test report'); return issues; }
  const real = report.rows.filter((r) => r.name !== r.file && !r.name.endsWith(`/${r.file}`));
  if (!real.length) add('NO_TESTS', 'no test reported a result');
  const failed = report.rows.some((r) => r.outcome === 'failed');
  if (step.status === 'exited' && (step.exitCode === 0) === failed) add('REPORT_EXIT_MISMATCH', 'the exit code contradicts the report');
  for (const r of report.rows) if (r.outcome === 'skipped' || r.outcome === 'todo') add('TEST_SKIPPED', `${r.outcome}: ${r.name}`, r.file);
  const names = new Set(report.rows.map((r) => r.name));
  for (const name of expected) if (!names.has(name)) add('ASSERTION_NOT_REPORTED', `expected test did not report: ${name}`);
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
