/** Writes one line for each result of `node --test`, so that a run can be compared by the names of its tests and not by a total. */
import { relative } from 'node:path';

export default async function* lines(source) {
  for await (const { type, data } of source) {
    // Tests can be written in a helper, and then they carry its name. The summary names the file that was started. A file without a test has none.
    if (type === 'test:summary') {
      const { tests, passed, failed, skipped, cancelled, todo, suites } = data.counts;
      const row = data.file
        ? { started: relative(process.cwd(), data.file), passed }
        : { summary: { tests, passed, failed, skipped, cancelled, todo, suites } };
      yield `${JSON.stringify(row)}\n`;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    // A file that ends with an error is reported as a test with the name of the file.
    const file = data.file ? relative(process.cwd(), data.file) : null, state = data.skip !== undefined && data.skip !== false ? 'skipped' : data.todo !== undefined && data.todo !== false ? 'todo' : type === 'test:pass' ? 'passed' : /cancel/i.test(data.details?.error?.failureType ?? '') ? 'cancelled' : 'failed';
    yield `${JSON.stringify({ file, name: data.name, depth: data.nesting, suite: data.details?.type === 'suite', state })}\n`;
  }
}
