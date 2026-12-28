import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { Workbench } from '../../graph/test/helpers.ts';
import { AxalError } from '#shared';
import type { FailureSignature, RecordQuestion } from '../index.ts';
import { readSignatures } from '../index.ts';
import { applied, grade, recordOf, runTools, type Plant } from './bench.ts';
import { APP, DEV } from './dev-plants.ts';

const bench = new Workbench();
after(() => bench.remove());

for (const { plant, mechanism } of DEV) test(`${plant.id}: ${plant.why}`, async () => {
  const head = applied(plant.base, plant.change);
  const [before, now] = await Promise.all([runTools(plant.base, plant.tool), runTools(head, plant.tool)]);
  assert.equal(before.length > 0, plant.older, JSON.stringify(before));
  assert.ok(now.length, 'the commit does not fail');
  const record = await recordOf(bench, plant.base, head, now, before);
  const got = grade(plant, record);
  const shown = JSON.stringify({ symptoms: record.symptoms.map((one) => `${one.id} ${one.code} ${one.subject}`), causes: record.causes, ruledOut: record.ruledOut, uncertainty: record.uncertainty }, null, 1);
  assert.deepEqual([got.first, got.all, got.wrong, got.lost], [true, true, [], []], shown);
  assert.equal(record.causes[0]!.mechanism, mechanism, shown);
  assert.deepEqual(record.unexplained, [], shown);
  assert.equal(record.causes.some((one) => one.status === 'supported'), !['two-suspects', 'new-check'].includes(plant.id), shown);
  for (const one of record.causes) assert.ok(one.wrongIf && one.because.length, shown);
  assert.equal(record.tests.scope, 'full-suite');
});

const failed = (code: FailureSignature['code'], subject: string, more: Partial<FailureSignature> = {}): FailureSignature => ({ jobId: 2, step: 'Tests', code, subject, ...more });
const swap = (path: string, from: string, to: string): Record<string, string> => ({ ...APP, [path]: APP[path]!.replaceAll(from, to) });
const ask = (head: Record<string, string>, signatures: FailureSignature[], before: FailureSignature[] | null = [], more: Partial<RecordQuestion> = {}, base: Record<string, string> = APP) => recordOf(bench, base, head, signatures, before, more);
const brief = (record: Awaited<ReturnType<typeof ask>>): string[] => record.causes.map((one) => `${one.status} ${one.mechanism} ${one.paths.join(',')}`);

test('without the base run, a guess stays a guess, and what the source shows stays shown', async () => {
  const broken = swap('src/money.ts', '* 100', '* 10');
  const guess = await ask(broken, [failed('assertion', 'test/report.test.ts')], null);
  assert.deepEqual(brief(guess), ['possible behaviour-changed src/money.ts']);
  assert.ok(guess.uncertainty.some((one) => /base was not read/.test(one.detail)));
  const { 'src/access.ts': _gone, ...rest } = APP;
  const shown = await ask(rest, [failed('module-not-found', 'src/access.ts from src/index.ts')], null);
  assert.deepEqual(brief(shown), ['supported module-removed src/access.ts']);
  assert.ok(shown.uncertainty.some((one) => /base was not read/.test(one.detail)));
});

test('an import that is not known on the way keeps the cause open', async () => {
  const base = { ...APP, 'src/deals.ts': `${APP['src/deals.ts']}export const load = (name: string) => import(\`./\${name}.ts\`);\n` };
  const record = await ask({ ...base, 'src/money.ts': APP['src/money.ts']!.replace('* 100', '* 10') }, [failed('assertion', 'test/report.test.ts')], [], {}, base);
  assert.deepEqual(brief(record), ['possible behaviour-changed src/money.ts']);
});

test('a file that no link reaches and a setting that changed keep the cause open', async () => {
  for (const [path, text] of [['config/limits.toml', 'max = 3\n'], ['tsconfig.json', '{}\n']] as const) {
    const record = await ask({ ...swap('src/money.ts', '* 100', '* 10'), [path]: text }, [failed('assertion', 'test/report.test.ts')]);
    assert.equal(brief(record)[0], 'possible behaviour-changed src/money.ts', path);
    assert.ok(!record.ruledOut.some((one) => one.path === path));
  }
});

test('migrations: an edited file, a shared number and a file that comes too late', async () => {
  const migrations = ['migrations'];
  assert.deepEqual(brief(await ask(swap('migrations/001_agents.sql', 'active INTEGER', 'active BOOLEAN'), [failed('migration-edited', '001_agents.sql')], [], { migrations })), ['supported migration-edited migrations/001_agents.sql']);
  assert.deepEqual(brief(await ask({ ...APP, 'migrations/002_deals.sql': 'CREATE TABLE deals (id INTEGER);\n' }, [failed('migration-identity', '002_deals.sql')], [], { migrations })), ['supported migration-number-shared migrations/002_deals.sql']);
  assert.deepEqual(brief(await ask({ ...APP, 'migrations/000_deals.sql': 'CREATE TABLE deals (id INTEGER);\n' }, [failed('migration-apply', '000_deals.sql')], [], { migrations })), ['possible migration-out-of-order migrations/000_deals.sql']);
  // An edit is no proof that the database refused the file for it.
  assert.deepEqual(brief(await ask(swap('migrations/001_agents.sql', 'active INTEGER', 'active BOOLEAN'), [failed('migration-apply', '002_seed.sql')], [], { migrations })), ['possible migration-edited migrations/001_agents.sql']);
});

test('packages: a lockfile left behind is shown, and a new major version is only possible', async () => {
  const lock = '{ "lockfileVersion": 3 }\n';
  const base = { ...APP, 'package.json': '{ "type": "module", "dependencies": { "hono": "^4.1.0" } }\n', 'package-lock.json': lock };
  const next = { ...base, 'package.json': base['package.json'].replace('^4.1.0', '^5.0.0') };
  assert.deepEqual(brief(await ask(next, [failed('install-error', 'EUSAGE')], [], {}, base)), ['supported lockfile-behind package.json']);
  assert.deepEqual(brief(await ask({ ...next, 'package-lock.json': '{ "lockfileVersion": 3, "x": 1 }\n' }, [failed('install-error', 'ERESOLVE')], [], {}, base)), ['possible dependency-changed package.json']);
});

test('the held-out commits: no innocent file is called the cause, and no fault is ruled out', async () => {
  const plants = JSON.parse(readFileSync(new URL('./plants/plants-1.json', import.meta.url), 'utf8')) as Plant[];
  const queue = [...plants];
  let first = 0;
  const next = async (): Promise<void> => {
    for (let plant = queue.shift(); plant; plant = queue.shift()) {
      const head = applied(plant.base, plant.change);
      const [before, now] = [await runTools(plant.base, plant.tool), await runTools(head, plant.tool)];
      const got = grade(plant, await recordOf(bench, plant.base, head, now, before));
      assert.deepEqual([got.wrong, got.lost, got.all], [[], [], true], plant.id);
      first += Number(got.first);
    }
  };
  await Promise.all([next(), next(), next()]);
  assert.ok(first >= 22, `the first cause is right in ${first} of ${plants.length}`);
});

test('a broken runner is the cause only of what a runner breaks', async () => {
  const record = await ask(swap('src/money.ts', '* 100', '* 10'), [failed('runner-lost', 'runner'), failed('assertion', 'test/money.test.ts')]);
  assert.ok(!record.causes.some((one) => one.mechanism === 'environment' && one.symptoms.includes('s2')));
});

test('the graph, the schema report and the failure must be of the same commits', async () => {
  const other = { ...APP, 'src/x.ts': 'export const x = 1;\n' };
  const made = await bench.build(other);
  await assert.rejects(ask(swap('src/money.ts', '100', '10'), [failed('assertion', 'test/money.test.ts')], [], { head: { graph: made.graph, manifest: {} as never, source: {} as never } }), (error: unknown) => error instanceof AxalError && error.code === 'DIAGNOSIS_COMMIT_MISMATCH');
});

test('the same question gives the same record, whatever the order of the changes', async () => {
  const { plant } = DEV.find((one) => one.plant.id === 'two-suspects')!;
  const head = applied(plant.base, plant.change);
  const signatures = [failed('assertion', 'test/report.test.ts', { line: 4 })];
  const [a, b] = [await ask(head, signatures), await ask(head, signatures)];
  assert.equal(a.digest, b.digest);
  assert.ok(a.causes.every((one) => one.status === 'possible') && a.causes.length === 2 && a.uncertainty.some((one) => one.about === 'cause'));
});

test('the text of a tool gives codes and paths of the repository, and nothing else', () => {
  const root = ['', 'home', 'runner', 'work', 'app', 'app'].join('/');
  const text = [
    '2026-01-01T00:00:00.0000000Z src/a.ts(3,7): error TS2305: Module has no exported member "secretName".', '\u001b[31msrc/b.ts:4:2 - error TS2322: x\u001b[0m',
    `2026-01-01T00:00:00.0000000Z # Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${root}/src/gone.ts' imported from ${root}/src/c.ts`,
    `Error: Cannot find package 'zod' imported from /somewhere/private/file.ts`, 'not ok 1 - password is hunter2', `  location: '${root}/test/a.test.ts:12:1'`, "  error: 'no such column: a.sponsor_id'", '  ...',
    'not ok 2 - group', `  location: '${root}/test/a.test.ts:3:1'`, "  failureType: 'subtestsFailed'", '  ...', 'token=abc', 'npm error code ERESOLVE',
  ].join('\n');
  const found = readSignatures(text, { jobId: 1, step: null });
  assert.deepEqual(found.map(({ jobId: _job, step: _step, ...rest }) => rest), [
    { code: 'ts-error', subject: 'TS2305 src/a.ts:3' }, { code: 'ts-error', subject: 'TS2322 src/b.ts:4' }, { code: 'module-not-found', subject: 'src/gone.ts from src/c.ts' },
    { code: 'assertion', subject: 'test/a.test.ts', line: 12, missing: 'sponsor_id' }, { code: 'install-error', subject: 'ERESOLVE' },
  ]);
  assert.doesNotMatch(JSON.stringify(found), /hunter2|somewhere|token|secretName/);
  assert.equal(readSignatures(`${'a.'.repeat(200_000)}ts`, { jobId: 1, step: null }).length, 0);
});
