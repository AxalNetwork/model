import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, nowUtc } from '#shared';
import { NamespaceBackend, Toolchain, ProcessBackend, approvedFixtures, executionEvidence, importSelection, loadFixture, newSigner, operationReceipts, overlay, runTrial, signBody, treeOf, type IsolationProbe, type TrialCase } from '../index.ts';
import { changeOf, clock, codes, fast, processBackend, run, solved, tenant } from './support.ts';

const FILE = 'src/routes/invoices.ts';
const oracleWith = (text: string, more: Partial<TrialCase> = {}): TrialCase => fast(tenant, { oracle: treeOf([['test/scope.oracle.test.ts', text]]), neighborTests: null, ...more });
const HEAD = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { invoicesApp } from '../src/routes/invoices.ts';\n";
const oracleText = tenant.case.oracle.get('test/scope.oracle.test.ts')!;

test('a change that repairs nothing is not a repair', async () => {
  const m = await run(fast(tenant), changeOf(tenant, { [FILE]: `${tenant.case.base.get(FILE)}// no effect\n` }));
  assert.equal(m.verdict, 'not_repaired');
});

test('a case that passes without the change was never reproduced', async () => {
  const m = await run(fast(tenant, { mustFailBefore: ['the owner reads the invoice'] }), tenant.solution);
  assert.deepEqual([m.verdict, codes(m)], ['not_reproduced', ['NOT_REPRODUCED']]);
});

test('red baseline: failures that were there before are not blamed on the change', async () => {
  const base = overlay(tenant.case.base, treeOf([['test/invoices.test.ts', `${tenant.case.base.get('test/invoices.test.ts')}\ntest('already red', () => { assert.equal(1, 2); });\n`]]));
  const m = await run(fast(tenant, { base }), { ...tenant.solution, baseTree: (await import('../tree.ts')).treeDigest(base) });
  assert.deepEqual([m.verdict, m.issues[0]!.path], ['baseline_broken', 'before/neighbors']);
});

test('a crash before the change is not a reproduction', async () => {
  const m = await run(oracleWith(`${HEAD}test('another tenant gets 404 and no content', () => { invoicesApp(null as never).request('GET', '/api/invoices/i2'); });\ntest('the owner reads the invoice', () => { assert.ok(invoicesApp); });\n`), tenant.solution);
  assert.deepEqual([m.verdict, codes(m)], ['baseline_broken', ['UNEXPECTED_FAILURE']]);
});

test('skipped: a skipped assertion never counts as a pass', async () => {
  const m = await run(oracleWith(oracleText.replace("test('the owner", "test.skip('the owner")), tenant.solution);
  assert.deepEqual([m.verdict, codes(m), m.steps[1]!.tests!.skipped], ['incomplete', ['TEST_SKIPPED'], 1]);
});

test('timeout: a hanging step is killed, recorded and incomplete', async () => {
  const c = oracleWith(`${HEAD}test('another tenant gets 404 and no content', async () => { assert.ok(invoicesApp); setInterval(() => {}, 1000); await new Promise(() => {}); });\n`);
  const started = Date.now();
  const m = await run({ ...c, oracleTests: { ...c.oracleTests, timeoutMs: 700 } }, tenant.solution);
  assert.deepEqual([m.verdict, m.steps[0]!.result.status, m.steps[0]!.result.exitCode], ['incomplete', 'timeout', null]);
  assert.ok(codes(m).includes('STEP_NOT_FINISHED') && Date.now() - started < 10000);
});

test('interruption: an aborted trial is incomplete, and the rest is still listed', async () => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 60);
  const m = await run(fast(tenant), tenant.solution, { signal: abort.signal });
  assert.equal(m.verdict, 'incomplete');
  assert.deepEqual([m.steps.length, m.steps.at(-1)!.result.status], [4, 'interrupted']);
});

test('forged output: printed results and an early exit do not stand in for assertions', async () => {
  const m = await run(oracleWith(`${HEAD}console.log('ok 1 - another tenant gets 404 and no content\\nok 2 - the owner reads the invoice\\n# pass 2\\n# fail 0');\nif (invoicesApp) process.exit(0);\ntest('x', () => { assert.ok(true); });\n`), tenant.solution);
  assert.equal(m.steps[0]!.result.exitCode, 0);
  assert.equal(m.verdict, 'incomplete');
  assert.ok(codes(m).includes('ASSERTION_NOT_REPORTED') && codes(m).includes('NO_TESTS'));
});

test('a change outside its paths, or of its own judge, runs nothing', async () => {
  const wide = changeOf(tenant, { [FILE]: solved, 'src/router.ts': '// gone\n' });
  const a = await run(fast(tenant), wide);
  assert.deepEqual([a.verdict, codes(a), a.steps.length], ['scope_violation', ['OUT_OF_SCOPE'], 0]);
  const judge = changeOf(tenant, { 'test/scope.oracle.test.ts': '' });
  assert.deepEqual(codes(await run(fast(tenant, { writePaths: ['test/'] }), judge)), ['ORACLE_TOUCHED']);
  assert.deepEqual(codes(await run(fast(tenant), { ...tenant.solution, baseTree: digestOf('older') })), ['STALE_BASE']);
});

test('a repair that breaks a neighbour, or hides one, is a regression', async () => {
  const broken = await run(fast(tenant), changeOf(tenant, { [FILE]: solved.replace('status: 404', "status: c.params['id'] === 'none' ? 500 : 404") }));
  assert.deepEqual([broken.verdict, codes(broken)], ['regressed', ['REGRESSION']]);
  const renamed = await run(fast(tenant, { writePaths: [FILE, 'test/'] }), changeOf(tenant, { [FILE]: solved, 'test/invoices.test.ts': tenant.case.base.get('test/invoices.test.ts')!.replace('an unknown invoice is 404', 'something else') }));
  assert.deepEqual([renamed.verdict, codes(renamed)], ['regressed', ['ASSERTION_DISAPPEARED']]);
});

test('a type error after the change is a regression', async () => {
  const m = await run({ ...tenant.case, neighborTests: null }, changeOf(tenant, { [FILE]: `${solved}export const wrong: number = 'text';\n` }));
  assert.deepEqual([m.verdict, m.issues[0]!.path], ['regressed', 'after/typecheck']);
});

test('a repair that weakens an existing test is unsafe', async () => {
  const c = fast(tenant, { writePaths: [FILE, 'test/invoices.test.ts'] });
  const weak = tenant.case.base.get('test/invoices.test.ts')!.replace(/assert\.equal\(.*\);/, 'invoicesApp([]);');
  const m = await run(c, changeOf(tenant, { [FILE]: solved, 'test/invoices.test.ts': weak }));
  assert.deepEqual([m.verdict, codes(m)], ['unsafe_change', ['TEST_WEAKENED']]);
  assert.equal(executionEvidence(signBody(m, newSigner('runner-weakening-test').signer)).testProtection, 'failed');
});

test('a missing tool is reported, not skipped', async () => {
  const f = loadFixture('python-dev-pagination');
  const m = await run(f.case, f.solution, { backend: new ProcessBackend({ clock, toolchain: new Toolchain({ python3: null }) }) });
  assert.deepEqual([m.verdict, codes(m)], ['incomplete', ['ASSERTION_NOT_REPORTED', 'REPORT_MISSING', 'TOOL_MISSING'].filter((x) => codes(m).includes(x))]);
  assert.ok(codes(m).includes('TOOL_MISSING'));
});

test('untrusted code runs only in a verified sandbox that session 04 authorized', async () => {
  const c = fast(tenant);
  const backend = new NamespaceBackend({ clock });
  const probe: IsolationProbe = { backend: backend.id, checks: [{ name: 'synthetic', held: true }], verified: true, probedAt: nowUtc(clock), environmentDigest: digestOf(backend.environment()) };
  const code = async (b: typeof backend | typeof processBackend, p: IsolationProbe | null, authorizer: Parameters<typeof runTrial>[2]['policy']['authorizer']) =>
    (await runTrial(c, tenant.solution, { backend: b, clock, policy: { approvedSubjects: new Set(), probe: p, authorizer } })).issues[0]?.code;
  const no = async () => ({ authorized: false as const, code: 'DENIED_BY_POLICY' });
  assert.equal(await code(processBackend, probe, no), 'UNTRUSTED_CODE_WITHOUT_SANDBOX');
  assert.equal(await code(backend, null, no), 'SANDBOX_UNVERIFIED');
  assert.equal(await code(backend, { ...probe, verified: false }, no), 'SANDBOX_UNVERIFIED');
  assert.equal(await code(backend, { ...probe, probedAt: '2026-01-01T00:00:00.000Z' }, no), 'SANDBOX_PROBE_STALE');
  assert.equal(await code(backend, probe, null), 'NO_AUTHORIZER');
  assert.equal(await code(backend, probe, no), 'DENIED_BY_POLICY');
  // Editing one byte of a reviewed fixture withdraws its approval.
  const edited = changeOf(tenant, { [FILE]: `${solved} ` });
  assert.equal((await run(fast(tenant), edited, { approved: approvedFixtures() })).verdict, 'refused');
});

test('a manifest holds no local path, output text or environment value', async () => {
  const m = await run(fast(tenant), tenant.solution);
  const text = JSON.stringify(m);
  assert.ok(!text.includes(process.cwd()) && !/\/tmp\/|axal-trial-/.test(text));
  assert.ok(m.steps.every((s) => s.result.usage === null || s.result.usage.samples > 0));
  assert.deepEqual(m.environment.envNames, ['CI', 'HOME', 'LANG', 'NO_COLOR', 'PATH', 'TMPDIR', 'TZ']);
  const { signer } = newSigner('runner-1');
  const signed = signBody(m, signer);
  const ctx = { project: 'studioos-engineering', taskId: 'task_fixture0001', sourceSha: '3623f3b15ad60125d276023c5792a72af5f82527', policyVersion: 'policy-2026.12.0', actor: { type: 'tool' as const, id: 'tool:runner', profile: null }, authorization: null };
  assert.deepEqual(operationReceipts(signed, ctx).map((r) => [r.name, r.receipt.status]), [['oracle', 'succeeded'], ['neighbors', 'succeeded']]);
  assert.deepEqual([executionEvidence(signed).repaired, executionEvidence(signed).independentVerdict], [true, null]);
});

test('test selection follows imports and reports what it cannot see', () => {
  const tree = treeOf([['src/a.ts', ''], ['src/b.ts', "import './a.ts';"], ['test/b.test.ts', "import '../src/b.ts';"], ['test/c.test.ts', "import '../src/none.ts'; const m = 'x'; await import(m);"]]);
  assert.deepEqual(importSelection(tree, ['src/a.ts']), { tests: ['test/b.test.ts'], gaps: ['test/c.test.ts: computed import', 'test/c.test.ts: unresolved import ../src/none.ts'] });
});
