import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf } from '#shared';
import { ReceiptLog, applyChange, completenessIssues, countIssues, dependencyIssues, diffTrees, evidenceReport, loadFixture, migrationIssues, newSigner, overlay, parseProductCounts, readTree, secretIssues, signBody, signatureIssue, treeDigest, treeOf, verifyLog, weakenedTests, type AttemptRecord, type StepResult } from '../index.ts';

const codes = (issues: { code: string }[]) => [...new Set(issues.map((i) => i.code))].sort();
const base = treeOf([['a.ts', 'one\n'], ['b.ts', 'two\n']]);

test('a change applies exactly or not at all', () => {
  const after = treeOf([['a.ts', 'ONE\n'], ['c.ts', 'new\n']]);
  const change = diffTrees(base, after);
  assert.equal(treeDigest(applyChange(base, change)), treeDigest(after));
  const refuse = (changes: typeof change.changes, code: string) => assert.throws(() => applyChange(base, { ...change, changes }), { code });
  refuse([], 'EMPTY_CHANGE');
  refuse([{ path: 'a.ts', before: null, after: 'x' }], 'STALE_BASE');
  refuse([{ path: '../a.ts', before: null, after: 'x' }], 'PATH_INVALID');
  refuse([{ path: '/etc/x', before: null, after: 'x' }], 'PATH_INVALID');
  refuse([{ path: 'A.ts', before: null, after: 'x' }], 'PATH_INVALID');
  refuse([{ path: 'a.ts/x', before: null, after: 'x' }], 'PATH_INVALID');
});

test('trees refuse links and binary files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-tree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'x'), Buffer.from([0xff, 0xfe]));
  assert.throws(() => readTree(dir), { code: 'UNSUPPORTED_FILE' });
  rmSync(join(dir, 'x'));
  symlinkSync('/etc/passwd', join(dir, 'link'));
  assert.throws(() => readTree(dir), { code: 'UNSUPPORTED_FILE' });
});

test('weakened tests are found, stronger ones are not', () => {
  const T = "import assert from 'node:assert';\ntest('a', () => { assert.equal(f(), 1); });\n";
  const tree = treeOf([['test/a.test.ts', T], ['src/a.ts', '']]);
  const found = (after: string | null) => weakenedTests(tree, { schemaVersion: 'axal.change/1', baseTree: treeDigest(tree), changes: [{ path: 'test/a.test.ts', before: digestOf('x'), after }] }).map((i) => i.message);
  assert.equal(found(null).length, 1);
  assert.ok(found(T.replace('assert.equal(f(), 1);', '')).includes('fewer assertions'));
  assert.ok(found(T.replace("test('a'", "test.skip('a'")).length);
  assert.ok(found(T.replace('assert.equal(f(), 1)', 'assert.ok(true)')).includes('an assertion that cannot fail'));
  assert.ok(found(T.replace('assert.equal', '// assert.equal')).includes('fewer assertions'));
  assert.deepEqual(found(`${T}test('b', () => { assert.equal(g(), 2); });\n`), []);
});

test('migrations stay additive, ordered, final once applied, and readable by the deployed version', () => {
  const f = loadFixture('d1-archived-deals');
  const plan = f.meta.migration!;
  const check = (path: string, sql: string) => {
    const after = overlay(f.case.base, treeOf([[path, sql]]));
    return codes(migrationIssues(after, diffTrees(f.case.base, after), plan));
  };
  assert.deepEqual(codes(migrationIssues(applyChange(f.case.base, f.solution), f.solution, plan)), []);
  assert.deepEqual(check('sql/migrations/001_deals.sql', 'CREATE TABLE deals (id TEXT PRIMARY KEY, name TEXT NOT NULL, x TEXT);'), ['MIGRATION_EDITED']);
  assert.deepEqual(check('sql/migrations/0015_x.sql', 'CREATE TABLE x (id TEXT);'), ['MIGRATION_ORDER']);
  assert.deepEqual(check('sql/migrations/003_x.sql', 'BEGIN TRANSACTION; CREATE TABLE x (id TEXT); COMMIT;'), ['MIGRATION_REFUSED']);
  assert.deepEqual(check('sql/migrations/003_x.sql', 'ALTER TABLE deals RENAME COLUMN name TO title;'), ['MIGRATION_NOT_ADDITIVE', 'OLD_READER_BROKEN']);
  assert.deepEqual(check('sql/migrations/003_x.sql', 'ALTER TABLE none ADD COLUMN x TEXT;'), ['MIGRATION_FAILED']);
  assert.deepEqual(check('sql/migrations/003_x.sql', "CREATE TRIGGER t AFTER INSERT ON deals BEGIN UPDATE deals SET owner = 'x'; END;"), []);
});

test('a dependency change needs its lock, a registry and an integrity hash', () => {
  const pkg = (deps: object, scripts = {}) => JSON.stringify({ dependencies: deps, scripts });
  const lock = (p: object) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/x': p } });
  const from = treeOf([['package.json', pkg({ x: '1.0.0' })], ['package-lock.json', lock({ version: '1.0.0' })]]);
  const check = (files: Record<string, string>) => { const after = overlay(from, treeOf(Object.entries(files))); return codes(dependencyIssues(from, after, diffTrees(from, after))); };
  assert.deepEqual(check({ 'package.json': pkg({ x: '2.0.0' }) }), ['LOCK_NOT_UPDATED']);
  assert.deepEqual(check({ 'package.json': pkg({ x: '1.0.0' }, { postinstall: 'x' }) }), ['INSTALL_SCRIPT']);
  assert.deepEqual(check({ 'package-lock.json': lock({ version: '2.0.0', resolved: 'https://example.com/x.tgz', hasInstallScript: true }) }), ['INSTALL_SCRIPT', 'NO_INTEGRITY', 'UNKNOWN_REGISTRY']);
  assert.deepEqual(check({ 'package.json': pkg({ x: '2.0.0' }), 'package-lock.json': lock({ version: '2.0.0', resolved: 'https://registry.npmjs.org/x/-/x-2.0.0.tgz', integrity: 'sha512-x' }) }), []);
  const key = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
  const leak = secretIssues(diffTrees(base, overlay(base, treeOf([['a.ts', key]]))));
  assert.deepEqual([codes(leak), JSON.stringify(leak).includes(key)], [['SECRET_DETECTED'], false]);
});

test('the log finds edits, removals, forged signatures and missing tails', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipts.jsonl');
  const { signer, publicKey } = newSigner('runner-1');
  const keys = (id: string) => (id === 'runner-1' ? publicKey : null);
  const log = new ReceiptLog(path, signer, keys);
  for (const n of [1, 2, 3]) log.append({ n });
  const text = readFileSync(path, 'utf8');
  const lines = text.trimEnd().split('\n');
  const check = (parts: string[], head = log.head) => codes(verifyLog(`${parts.join('\n')}\n`, keys, head).issues);
  assert.deepEqual(check(lines), []);
  assert.deepEqual(check([lines[0]!, lines[1]!.replace('"n":2', '"n":9'), lines[2]!]), ['RECEIPT_TAMPERED']);
  assert.deepEqual(check([lines[0]!, lines[2]!]), ['CHAIN_BROKEN']);
  assert.deepEqual(check(lines.slice(0, 2)), ['LOG_TRUNCATED']);
  assert.deepEqual(codes(verifyLog(text.slice(0, -5), keys).issues).includes('LOG_TRUNCATED'), true);
  // A forger can recompute a digest and copy the key id, but cannot sign.
  const forged = signBody({ verdict: 'repaired' }, { ...newSigner('x').signer, keyId: 'runner-1' });
  assert.equal(signatureIssue(forged, keys)!.code, 'RECEIPT_FORGED');
  assert.equal(signatureIssue({ ...forged, keyId: 'runner-9' }, keys)!.code, 'RECEIPT_UNTRUSTED');
  writeFileSync(path, lines[1]!);
  assert.throws(() => new ReceiptLog(path, signer, keys));
});

test('the product count line is read strictly', () => {
  const line = '{"a.test.mjs":{"tests":3,"failed":0,"skipped":1,"todo":0},"b.test.mjs":{"tests":0,"failed":0,"skipped":0,"todo":0}}';
  const counts = parseProductCounts(line)!;
  assert.deepEqual(countIssues(counts, ['a.test.mjs', 'b.test.mjs', 'c.test.mjs']).map((i) => [i.path, i.code]), [['a.test.mjs', 'TEST_SKIPPED'], ['a.test.mjs', 'SUITES_NOT_COUNTED'], ['b.test.mjs', 'NO_TESTS'], ['b.test.mjs', 'SUITES_NOT_COUNTED'], ['c.test.mjs', 'NO_TESTS']]);
  for (const bad of ['no', '[]', '{"a":{"tests":-1,"failed":0,"skipped":0,"todo":0}}', '{"a":{"tests":1}}']) assert.equal(parseProductCounts(bad), null);
});

test('history keeps the first failure, and never changes the verdict', () => {
  const current = { base: 'b', head: 'h', tree: digestOf('t') };
  const at = (assertionId: string, attempt: number, outcome: AttemptRecord['outcome'], more: Partial<AttemptRecord> = {}): AttemptRecord => ({ assertionId, runId: 'r1', attempt, retryOf: attempt > 1 ? { runId: 'r1', attempt: attempt - 1 } : null, outcome, ...current, ...more });
  const { verdict, assertions } = evidenceReport('failed', [
    at('flaky', 1, 'failed'), at('flaky', 2, 'passed'), at('two', 1, 'passed'), at('two', 1, 'failed'), at('ok', 1, 'passed'), at('old', 1, 'passed', { tree: digestOf('other') }), at('orphan', 3, 'passed'), at('skip', 1, 'skipped'),
  ], current);
  assert.equal(verdict, 'failed');
  assert.deepEqual(assertions.map((a) => [a.assertionId, a.history, a.first, a.reusable]), [['flaky', 'retried_to_green', 'failed', false], ['ok', 'passed', 'passed', true], ['old', 'passed', 'passed', false], ['orphan', 'broken_ancestry', 'passed', false], ['skip', 'skipped', 'skipped', false], ['two', 'conflicting', 'passed', false]]);
});

test('a green exit with a red report is a contradiction', () => {
  const step = { status: 'exited', exitCode: 0 } as StepResult;
  const row = { id: 'asrt_1', file: 'a', name: 'x', outcome: 'failed' as const, kind: 'assertion' as const };
  const report = (outcome: 'passed' | 'failed') => { const n = { tests: 1, passed: outcome === 'passed' ? 1 : 0, suites: 0 }; return { rows: [{ ...row, outcome }], suites: 0, emptySuites: [], ends: [{ file: 'a', ...n }], listed: n }; };
  assert.deepEqual(codes(completenessIssues(step, report('failed'), [], ['a'])), ['REPORT_EXIT_MISMATCH']);
  assert.deepEqual(codes(completenessIssues({ ...step, exitCode: 1 }, report('passed'), [], ['a'])), ['REPORT_EXIT_MISMATCH']);
});
