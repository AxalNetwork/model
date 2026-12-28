/** node:test reporter. One JSON document with one row per test, written to its own file, never to stdout. */
export default async function* report(source) {
  const rows = [];
  // Node reports in the order of definition, one file after the other. A suite that a helper opens has the helper as its file, so
  // the names above a test come from one stack for all files.
  const open = [];
  // One entry for each test file that ran to its end. A file that left early has none.
  const files = [];
  let summary = null;
  for await (const { type, data } of source) {
    if (type === 'test:start') {
      open.length = Math.min(open.length, data.nesting);
      open[data.nesting] = data.name;
    } else if (type === 'test:pass' || type === 'test:fail') {
      const error = data.details?.error;
      const cause = error?.cause;
      rows.push({
        file: data.file ?? '', name: [...open.slice(0, data.nesting), data.name], suite: data.details?.type === 'suite',
        outcome: data.skip !== undefined && data.skip !== false ? 'skipped' : data.todo !== undefined && data.todo !== false ? 'todo' : type === 'test:pass' ? 'passed' : 'failed',
        kind: type === 'test:pass' ? null : cause?.code === 'ERR_ASSERTION' ? 'assertion' : error?.failureType === 'testTimeoutFailure' ? 'timeout' : error?.failureType === 'subtestsFailed' ? 'child' : 'error',
      });
    } else if (type === 'test:summary') {
      const { tests, passed, suites } = data.counts;
      if (data.file === undefined) summary = { tests, passed, suites }; else files.push({ file: data.file, tests, passed, suites });
    }
  }
  yield JSON.stringify({ format: 'axal.tests/2', rows, files, summary });
}
