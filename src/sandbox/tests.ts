import { testId, type TestOutcome, type TestRun } from '#shared';

/**
 * Runs in the test runner's own process inside the guest, not in the process of a test file. It prints one line: a row
 * for each test, and which files and which whole run came to an end.
 */
const REPORTER = `export default async function* report(source) {
  const rows = [], ended = [], names = new Map();
  let runs = 0;
  for await (const { type, data } of source) {
    const file = data.file ?? '';
    if (type === 'test:start') { const at = names.get(file) ?? []; at[data.nesting] = data.name; names.set(file, at); }
    else if (type === 'test:pass' || type === 'test:fail') rows.push({
      file, name: [...(names.get(file) ?? []).slice(0, data.nesting), data.name], suite: data.details?.type === 'suite',
      outcome: data.skip !== undefined && data.skip !== false ? 'skipped' : data.todo !== undefined && data.todo !== false ? 'todo' : type === 'test:pass' ? 'passed' : 'failed',
    });
    else if (type === 'test:summary') { if (data.file === undefined) runs++; else ended.push(data.file); }
  }
  yield JSON.stringify({ format: 'axal.sandbox-tests/1', rows, ended, runs }) + '\\n';
}`;
export const REPORTER_URL = `data:text/javascript;base64,${Buffer.from(REPORTER).toString('base64')}`;

type Row = { file: string; name: string[]; suite: boolean; outcome: TestOutcome };
const isRow = (r: Partial<Row> | null): r is Row => typeof r?.file === 'string' && Array.isArray(r.name) && r.name.length > 0 && r.name.every((n) => typeof n === 'string') && typeof r.suite === 'boolean' && ['passed', 'failed', 'skipped', 'todo'].includes(r.outcome as string);
const PREFIX = '{"format":"axal.sandbox-tests/';

/**
 * Takes the report out of the guest's error output. The run counts only if there is exactly one report, the whole run
 * ended once, and every requested file ended once. A file that exits early never says that it ended.
 */
export function readTests(stderr: Buffer, files: readonly string[]): { tests: TestRun | null; stderr: Buffer } {
  const lines = stderr.toString('utf8').split('\n');
  const reports = lines.filter((l) => l.includes(PREFIX));
  if (!reports.length) return { tests: null, stderr };
  const rest = Buffer.from(lines.filter((l) => !l.includes(PREFIX)).join('\n'));
  const none = { tests: null, stderr: rest };
  let raw: { format?: unknown; rows?: unknown; ended?: unknown; runs?: unknown };
  try { raw = JSON.parse(reports[0]!) as typeof raw; } catch { return none; }
  if (reports.length !== 1 || raw.format !== 'axal.sandbox-tests/1' || raw.runs !== 1 || !Array.isArray(raw.rows) || !raw.rows.every(isRow) || !Array.isArray(raw.ended)) return none;
  const inTree = (path: string): string => path.replace(/^\/work\//, '');
  if (JSON.stringify(raw.ended.map((f) => inTree(String(f))).sort()) !== JSON.stringify([...files].sort())) return none;
  const count = new Map<string, number>(), observed: TestRun['observed'] = [];
  for (const row of raw.rows) {
    // A suite that ran adds nothing to its tests. One that was skipped or broke reports none of them.
    if (row.suite && row.outcome === 'passed') continue;
    const file = inTree(row.file), name = inTree(row.name.join(' > ')), key = JSON.stringify([file, name]), n = count.get(key) ?? 0;
    count.set(key, n + 1);
    observed.push({ id: testId(file, name, n), outcome: row.outcome });
  }
  return { tests: { schemaVersion: 'axal.test-run/1', observed: observed.sort((a, b) => (a.id < b.id ? -1 : 1)) }, stderr: rest };
}
