import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { capabilities, capabilityPage, commands, diagnose, explain, thisMachine } from '../../scripts/doctor.ts';
import { REASONS } from '../../src/operations/ask/index.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const good = { ...thisMachine, node: '22.24.0', platform: 'linux', arch: 'x64', uid: 1000, has: () => 'version 1' };
const states = (m: typeof thisMachine): Record<string, string> => Object.fromEntries(diagnose(m).map((c) => [c.name, c.state]));

test('a machine is checked, and everything that is not fine says what to do', () => {
  const s = states(good);
  assert.deepEqual([s['node'], s['packages'], s['git'], s['python'], s['isolation']], ['ok', 'ok', 'ok', 'ok', 'not_tested']);
  for (const [node, state] of [['22.23.9', 'failed'], ['20.11.0', 'failed'], ['24.24.0', 'ok'], ['25.0.0', 'failed']] as const) assert.equal(states({ ...good, node })['node'], state, node);
  const poor = { ...good, platform: 'darwin', arch: 'arm64', has: () => null };
  assert.deepEqual([states(poor)['git'], states(poor)['python'], states(poor)['isolation']], ['failed', 'warning', 'warning']);
  for (const m of [good, poor]) for (const c of diagnose(m)) assert.equal(c.next === null, c.state === 'ok', c.name);
  // Root alone proves no isolation.
  assert.equal(states({ ...good, uid: 0 })['isolation'], 'not_tested');
});

test('it runs without installed packages and says that they are missing, and it writes nothing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-doctor-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const f of ['package.json', 'package-lock.json', '.node-version', 'scripts/doctor.ts']) { mkdirSync(join(dir, f, '..'), { recursive: true }); cpSync(join(root, f), join(dir, f)); }
  const before = readdirSync(dir, { recursive: true });
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(dir, 'scripts', 'doctor.ts')], { encoding: 'utf8' });
  assert.deepEqual([r.status, r.stderr], [1, '']);
  assert.match(r.stdout, /FAILED {3}packages .*missing[^]*Run npm ci/);
  assert.deepEqual(readdirSync(dir, { recursive: true }), before);
  // One package of another version is found as well.
  mkdirSync(join(dir, 'node_modules', 'ajv'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'ajv', 'package.json'), '{"version":"0.0.1"}');
  assert.equal(states({ ...good, root: dir })['packages'], 'failed');
});

test('each capability has evidence that exists, a limit and the one field that its state needs', () => {
  const list = capabilities(), field = { works: 'try', needs: 'needs', off: 'who' } as const;
  assert.equal(new Set(list.map((c) => c.id)).size, list.length);
  for (const c of list) {
    assert.ok(existsSync(join(root, c.proof)), c.proof);
    assert.ok(c.limit && c[field[c.state]], c.id);
    assert.equal([c.try, c.needs, c.who].filter(Boolean).length, 1, c.id);
    if (c.state !== 'works') continue;
    assert.match(c.proof, /\.test\.ts$/);
    const [, script, file] = /^(?:npm run ([a-z-]+)|(?:node|python3) (\S+))/.exec(c.try!)!;
    assert.ok(script ? Object.hasOwn((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: object }).scripts, script) : existsSync(join(root, file!)), c.try);
  }
  assert.equal(readFileSync(join(root, 'docs/operations/capabilities.md'), 'utf8'), capabilityPage(), 'run `npm run doctor -- capabilities --write`');
});

test('every script is found, and so is a command that only its own file describes', () => {
  const lines = commands().map((c) => c.line), { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  for (const s of Object.keys(scripts)) assert.ok(lines.some((l) => new RegExp(`npm run ${s}(?![\\w-])`).test(l)), s);
  for (const c of commands().filter((x) => x.line.startsWith('node '))) assert.ok(c.line.includes(c.file), c.line);
  assert.ok(lines.some((l) => l.startsWith('node src/graph/cli.ts build')));
});

test('every code that an operator can meet is explained', () => {
  const folder = join(root, 'src/operations'), codes = new Set<string>(REASONS);
  const files = [folder, join(folder, 'first-run')].flatMap((at) => readdirSync(at).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => join(at, f)));
  for (const f of [...files, join(root, 'src/shared/sqlite.ts')]) for (const [, code] of readFileSync(f, 'utf8').matchAll(/'([A-Z]{2,}(?:_[A-Z]+)+|HALTED|EXPIRED|UNREADABLE|INTERRUPTED)'/g)) codes.add(code!);
  for (const internal of ['ERR_SQLITE_ERROR', 'PLAN_REVOKED', 'NOT_HERE']) codes.delete(internal);
  assert.ok(codes.size > 40);
  assert.deepEqual([...codes].filter((c) => !explain(c).length), []);
  assert.deepEqual(explain('NO_SUCH_CODE'), []);
  assert.match(explain('BACKUP_CORRUPT')[0]!.advice, /older snapshot/);
});
