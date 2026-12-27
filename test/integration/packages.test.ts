/** The packed contracts in a folder that knows nothing of this repository (#68). Offline, and nothing is published. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as contracts from '@axalnetwork/engineering-contracts';
import { compileSchema, digestOf, sha256 } from '#shared';
import { claim, task } from '#test-support/records';
import { pack } from '../../scripts/pack.ts';

const NAME = '@axalnetwork/engineering-contracts';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'axal-consumer-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const env = { PATH: process.env['PATH'], HOME: folder, npm_config_cache: join(folder, 'cache'), npm_config_update_notifier: 'false' };
const run = (command: string, args: string[], cwd: string): string => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('another folder installs the packed file and gets the same records, digests and refusals', () => {
  const [file] = pack(join(folder, 'packed'), [NAME]);
  // Whoever packs the same commit gets the same bytes, so a digest is enough to compare two packages.
  const [again] = pack(join(folder, 'again'), [NAME]);
  assert.equal(sha256(readFileSync(again!)), sha256(readFileSync(file!)));
  // The registry is out of reach, so the public dependencies are packed from the installed ones.
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version: string; dependencies?: Record<string, string> }> };
  const needed = new Set<string>();
  const add = (name: string): void => { if (needed.has(name)) return; needed.add(name); for (const d of Object.keys(lock.packages[`node_modules/${name}`]?.dependencies ?? {})) add(d); };
  for (const name of Object.keys(lock.packages['packages/engineering-contracts']?.dependencies ?? {})) add(name);
  const files = Object.fromEntries([...needed].map((name) => {
    const [made] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--offline', '--pack-destination', join(folder, 'packed'), join(ROOT, 'node_modules', name)], folder)) as [{ filename: string }];
    return [name, `file:../packed/${made.filename}`];
  }));
  const consumer = join(folder, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0', private: true, type: 'module', dependencies: { [NAME]: `file:${file}`, ...files } }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], consumer);

  const records = [task(), claim()];
  const spoiled = { ...claim(), statement: 'changed later' };
  writeFileSync(join(consumer, 'input.json'), JSON.stringify({ records, spoiled }));
  writeFileSync(join(consumer, 'use.mjs'), `
    import { readFileSync } from 'node:fs';
    import * as c from '${NAME}';
    const { records, spoiled } = JSON.parse(readFileSync('input.json', 'utf8'));
    const project = records[0].project;
    const check = c.compileSchema({ $ref: 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs/RepoPath' });
    console.log(JSON.stringify({
      exports: Object.keys(c).sort(), valid: records.map((r) => c.validateRecord(r, { project }).ok), digests: records.map((r) => c.digestOf(r)),
      spoiled: c.validateRecord(spoiled, { project }).issues[0].code, schema: check('../outside'), secret: c.scanText('ghp_' + 'a'.repeat(36)).map((i) => i.code),
      at: import.meta.resolve('${NAME}'), now: c.nowUtc(new c.ManualClock('2026-01-01T00:00:00.000Z')),
    }));`);
  const got = JSON.parse(run(process.execPath, ['use.mjs'], consumer)) as Record<string, unknown>;
  assert.deepEqual(got['exports'], Object.keys(contracts).sort());
  assert.deepEqual([got['valid'], got['digests'], got['spoiled'], got['secret'], got['now']], [[true, true], records.map((r) => digestOf(r)), 'DIGEST_MISMATCH', ['SECRET_DETECTED'], '2026-01-01T00:00:00.000Z']);
  assert.deepEqual(got['schema'], compileSchema({ $ref: 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs/RepoPath' })('../outside'));
  assert.ok(String(got['at']).includes('/consumer/node_modules/') && String(got['at']).endsWith('.js'));

  // Only the entry is public, and only code, types, the manifest and the guide are shipped.
  writeFileSync(join(consumer, 'deep.mjs'), `await import('${NAME}/dist/src/canonical.js').then(() => console.log('open'), (e) => console.log(e.code));`);
  assert.equal(run(process.execPath, ['deep.mjs'], consumer).trim(), 'ERR_PACKAGE_PATH_NOT_EXPORTED');
  const shipped = globSync('**/*.*', { cwd: join(consumer, 'node_modules', NAME) }).filter((f) => !/^dist\/.*\.(?:js|d\.ts)$/.test(f)).sort();
  assert.deepEqual(shipped, ['README.md', 'package.json']);

  // TypeScript code there sees the types.
  writeFileSync(join(consumer, 'use.ts'), `import { seal, type Task } from '${NAME}';\nexport const title = (t: Task): string => t.title;\n// @ts-expect-error a number is no title\nexport const wrong: Task['title'] = 1;\nexport { seal };\n`);
  run(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2023', '--types', 'node', '--typeRoots', join(ROOT, 'node_modules/@types'), 'use.ts'], consumer);
  assert.deepEqual(globSync('node_modules/@axalnetwork/engineering-contracts/**/*.ts', { cwd: consumer }).filter((f) => !f.endsWith('.d.ts')), []);
});

test('the contracts package needs nothing of this repository, and covers what the connector core takes from the root', () => {
  for (const path of globSync('packages/engineering-contracts/**/*.ts', { cwd: ROOT })) assert.doesNotMatch(readFileSync(join(ROOT, path), 'utf8'), /from '(?:#|\.\.\/\.\.\/\.\.)/, path);
  const core = globSync('packages/cloudflare-connector/{architecture,inventory,mcp,security,transport}/**/*.ts', { cwd: ROOT }).filter((p) => !p.endsWith('.test.ts'));
  assert.ok(core.length > 8);
  const source = readFileSync(join(ROOT, 'packages/engineering-contracts/src/contracts/types.generated.ts'), 'utf8');
  for (const path of core) for (const [, names] of readFileSync(join(ROOT, path), 'utf8').matchAll(/import (?:type )?\{([^}]*)\} from '#shared'/g)) {
    for (const name of names!.split(',').map((n) => n.trim()).filter(Boolean)) {
      const type = name.startsWith('type ');
      if (type) assert.ok(name === 'type Clock' || name === 'type Sha256Digest' || source.includes(`export type ${name.slice(5)} `), `${path}: ${name}`);
      else assert.ok(name in contracts, `${path}: ${name}`);
    }
  }
});
