/** What a hostile guest leaves behind. The guest code here is written by us and does no harm. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { completenessIssues, countIssues, parseProductCounts, readGuestFile, readReport, removeGuestFolder, type StepResult } from '../index.ts';
import { codes, fast, run, solved, tenant } from './support.ts';
import { diffTrees, overlay, treeOf } from '../index.ts';

const folder = (t: { after(f: () => void): void }): string => { const d = mkdtempSync(join(tmpdir(), 'axal-guest-')); t.after(() => { rmSync(d, { recursive: true, force: true }); }); return d; };
const n = { tests: 1, passed: 1, suites: 0 };
const reportOf = (rows: unknown[], files: unknown[] = [{ file: 'a.test.ts', ...n }], summary: unknown = n): string => JSON.stringify({ format: 'axal.tests/2', rows, files, summary });
const row = { file: 'a.test.ts', name: ['works'], suite: false, outcome: 'passed', kind: null };

test('a report that is a link, a pipe, a folder or a device is not read, and nothing waits for it', (t) => {
  const d = folder(t);
  writeFileSync(join(d, 'host.json'), reportOf([row]));
  assert.equal(readReport(join(d, 'host.json'), d)!.rows.length, 1);
  symlinkSync(join(d, 'host.json'), join(d, 'link')); symlinkSync('/dev/zero', join(d, 'zero')); mkdirSync(join(d, 'folder'));
  assert.equal(spawnSync('mkfifo', [join(d, 'pipe')]).status, 0);
  // In a child with a time limit, because a plain read of the pipe never returns.
  const script = `const { readReport } = await import(${JSON.stringify(new URL('../index.ts', import.meta.url).href)}); console.log(JSON.stringify(${JSON.stringify(['link', 'zero', 'pipe', 'folder', 'none'].map((n) => join(d, n)))}.map((p) => readReport(p, '/'))));`;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000, cwd: fileURLToPath(new URL('../../..', import.meta.url)) });
  assert.deepEqual([r.signal, r.stdout.trim()], [null, '[null,null,null,null,null]']);
  assert.equal(readGuestFile(join(d, 'host.json'), 3), null, 'too large');
});

test('one row that the reporter could not have written voids the report', (t) => {
  const d = folder(t); const path = join(d, 'report.json');
  for (const bad of [{ ...row, outcome: 'great' }, { ...row, file: null }, { ...row, name: 'works' }, { ...row, name: [] }, { ...row, suite: 0 }, { ...row, kind: 'fine' }, null, 7]) {
    writeFileSync(path, reportOf([row, bad]));
    assert.equal(readReport(path, d), null, JSON.stringify(bad));
  }
});

test('a folder that the guest locked is still removed, and a link in it is not followed', (t) => {
  const d = folder(t);
  mkdirSync(join(d, 'keep')); writeFileSync(join(d, 'keep', 'x'), 'x');
  mkdirSync(join(d, 'guest', 'deep'), { recursive: true }); writeFileSync(join(d, 'guest', 'deep', 'y'), 'y'); symlinkSync(join(d, 'keep'), join(d, 'guest', 'link'));
  chmodSync(join(d, 'guest', 'deep'), 0); chmodSync(join(d, 'guest'), 0);
  removeGuestFolder(join(d, 'guest'));
  assert.deepEqual([existsSync(join(d, 'guest')), existsSync(join(d, 'keep', 'x'))], [false, true]);
});

const withSuite = (suite: string) => ({ ...tenant.case.oracle, files: treeOf([...tenant.case.oracle].map(([p, text]) => [p, `${text}\nimport { describe } from 'node:test';\n${suite}\n`] as const)) });
test('a suite that was skipped, left as todo or broke makes the evidence incomplete', async () => {
  for (const [suite, code] of [["describe.skip('later', () => { test('x', () => {}); });", 'TEST_SKIPPED'], ["describe.todo('later');", 'TEST_SKIPPED'], ["describe('broken', () => { throw new Error('x'); });", null]] as const) {
    const c = fast(tenant, { oracle: withSuite(suite).files, neighborTests: null });
    const m = await run(c, diffTrees(c.base, overlay(c.base, treeOf([['src/routes/invoices.ts', solved]]))));
    assert.notEqual(m.verdict, 'repaired', suite);
    // How Node exits after a broken suite depends on its version. Neither way is a pass.
    if (code) assert.deepEqual([m.verdict, codes(m)], ['incomplete', [code]], suite);
  }
});

test('a suite that failed is a failed row, and one that only repeats its test is not', (t) => {
  const d = folder(t); const path = join(d, 'report.json');
  const step = { status: 'exited', exitCode: 0 } as StepResult;
  writeFileSync(path, reportOf([row, { ...row, name: ['s'], suite: true, outcome: 'failed', kind: 'error' }], [{ file: 'a.test.ts', ...n, suites: 1 }]));
  assert.deepEqual(codes({ issues: completenessIssues(step, readReport(path, d), [], ['a.test.ts']) }), ['REPORT_EXIT_MISMATCH']);
  writeFileSync(path, reportOf([{ ...row, outcome: 'failed', kind: 'assertion' }, { ...row, name: ['s'], suite: true, outcome: 'failed', kind: 'child' }]));
  assert.equal(readReport(path, d)!.rows.length, 1);
});

test('the count line of the repaired product reporter is read, and the old one cannot vouch for suites', () => {
  const line = (more: object) => parseProductCounts(JSON.stringify({ a: { tests: 2, failed: 0, skipped: 0, todo: 0, ...more } }))!;
  const of = (more: object) => countIssues(line(more), ['a']).map((i) => i.code);
  assert.deepEqual([of({ skippedSuites: 0, todoSuites: 0 }), of({ skippedSuites: 1, todoSuites: 0 }), of({ skippedSuites: 0, todoSuites: 1 }), of({})], [[], ['TEST_SKIPPED'], ['TEST_SKIPPED'], ['SUITES_NOT_COUNTED']]);
  assert.equal(line({ skippedSuites: 1 }), null);
});
