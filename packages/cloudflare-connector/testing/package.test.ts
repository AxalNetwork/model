import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanValue } from '../contracts.ts';
import { CONNECTOR, CONTRACTS, npm, pack, packFolder, portableFiles } from '../tools/pack.ts';
import * as client from '../index.ts';
import * as hostOnly from '../host-only.ts';
import * as kit from './index.ts';
import { EXPORTS } from '../tools/docs.ts';
import { behaviour } from './portable.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const THIRD = ['ajv', 'fast-deep-equal', 'fast-uri', 'json-schema-traverse', 'require-from-string'];
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

test('the portable part imports nothing of this repository except the shared contracts', () => {
  const files = portableFiles();
  assert.ok(files.includes('index.ts') && files.includes('mcp/server.ts') && files.includes('contracts.ts'));
  assert.ok(files.includes('host-only.ts') && !files.some((f) => /^(host|tools|examples)\/|test\.ts$|world\.ts$/.test(f)), files.join());
  // An application that imports only the client entry does not even load the host-only operations.
  assert.ok(!portableFiles(['index.ts']).some((f) => /host-only|host-operations|preflight|testing/.test(f)));
  assert.throws(() => portableFiles(['host/index.ts']), /not part of the package/);
  assert.throws(() => portableFiles(['testing/world.ts']), /not part of the package/);
});

test('the public names are the recorded ones, so a change of them is seen in a review', () => {
  const recorded = JSON.parse(readFileSync(EXPORTS, 'utf8')) as { exports: Record<string, string[]> };
  assert.deepEqual(recorded.exports, { '.': Object.keys(client).sort(), './host-only': Object.keys(hostOnly).sort(), './testing': Object.keys(kit).sort() }, 'run node packages/cloudflare-connector/tools/docs.ts');
});

test('two builds of one tree give the same bytes, and the versions are exact', () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'connector-builds-')));
  try {
    const [a, b] = ['a', 'b'].map((n) => { mkdirSync(join(work, n)); return pack(join(work, n)).map(({ file: _, ...p }) => p); });
    assert.deepEqual(a, b);
    const manifest = JSON.parse(readFileSync(join(work, 'a/cloudflare-connector/package.json'), 'utf8')) as { version: string; dependencies: Record<string, string>; exports: object; private: boolean };
    assert.deepEqual([manifest.version, manifest.private, Object.keys(manifest.exports)], [client.INTERFACE_VERSION, true, ['.', './host-only', './testing']]);
    assert.deepEqual(manifest.dependencies, { [CONTRACTS]: a?.[0]?.version });
    assert.match(String(a?.[0]?.version), /^\d+\.\d+\.\d+$/, 'no range');
    // One changed byte in one file changes the digest of the content.
    const folder = join(work, 'a/cloudflare-connector'), before = a?.[1]?.contentDigest;
    writeFileSync(join(folder, 'README.md'), 'x');
    assert.notEqual(packFolder(folder, join(work, 'b'), work).contentDigest, before);
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test('a clean consumer installs the tarballs offline and gets the same tools and refusals as the repository', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'connector-package-')));
  try {
    const packed = pack(work);
    assert.deepEqual(packed.map((p) => p.name), [CONTRACTS, CONNECTOR]);
    const app = join(work, 'consumer');
    mkdirSync(app);
    const third = THIRD.map((name) => packFolder(join(ROOT, 'node_modules', name), join(work, 'tarballs'), work));
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0', private: true, type: 'module', dependencies: Object.fromEntries([...packed, ...third].map((p) => [p.name, `file:${p.file}`])) }));
    npm(['install'], app, work);
    // Exactly the packages that were given, as copies and not as links into the repository.
    const installed = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version: string; link?: boolean; resolved?: string }> };
    assert.deepEqual(Object.entries(installed.packages).filter(([k]) => k).map(([k, v]) => `${k.replace('node_modules/', '')}@${v.version}`).sort(), [...packed, ...third].map((p) => `${p.name}@${p.version}`).sort());
    for (const p of [...packed, ...third]) assert.ok(!lstatSync(join(app, 'node_modules', p.name)).isSymbolicLink());

    for (const p of packed) {
      const folder = join(app, 'node_modules', p.name);
      const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Record<string, unknown>;
      assert.deepEqual([manifest['private'], manifest['license'], manifest['scripts'], manifest['imports']], [true, 'UNLICENSED', undefined, undefined]);
      for (const file of walk(folder)) {
        const text = readFileSync(file, 'utf8');
        assert.ok(!/['"]#(shared|test-support)|\/home\/|\/Users\/|security\/index|src\/tools/.test(text), `${file} points into the repository`);
        assert.deepEqual(scanValue(text).filter((i) => i.code === 'SECRET_DETECTED'), [], file);
      }
    }

    for (const f of ['app.mts', 'server.mts']) cpSync(new URL(`../examples/consumer/${f}`, import.meta.url), join(app, f));
    writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'NodeNext', strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, skipLibCheck: false, types: ['node'], typeRoots: [join(ROOT, 'node_modules/@types')] }, include: ['*.mts'] }));
    const compile = spawnSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', app], { encoding: 'utf8' });
    assert.equal(compile.stdout + compile.stderr, '');

    const env = { PATH: '' };
    // Only the three entry points can be imported. The adapters of this repository and all inner files cannot.
    writeFileSync(join(app, 'reach.mjs'), `const out = {};
      for (const p of ['', '/host-only', '/testing', '/host', '/host/index.ts', '/dist/host/index.js', '/dist/index.js', '/dist/architecture/host-operations.js', '/package.json']) try { out[p] = Object.keys(await import('${CONNECTOR}' + p)).length > 0; } catch (e) { out[p] = e.code; }
      out.names = Object.keys(await import('${CONNECTOR}')).filter((n) => ${JSON.stringify(Object.keys(hostOnly))}.includes(n));
      console.log(JSON.stringify(out));`);
    const blocked = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--no-warnings', 'reach.mjs'], { cwd: app, encoding: 'utf8', env })), { '': true, '/host-only': true, '/testing': true, '/host': blocked, '/host/index.ts': blocked, '/dist/host/index.js': blocked, '/dist/index.js': blocked, '/dist/architecture/host-operations.js': blocked, '/package.json': blocked, names: [] });
    const out = JSON.parse(execFileSync(process.execPath, ['--no-warnings', 'app.mjs'], { cwd: app, encoding: 'utf8', env })) as Record<string, unknown>;
    const { behaviour: theirs, ...rest } = out;
    assert.deepEqual(rest, { workers: ['api', 'web'], tools: 39, system: true, reply: 3, nodes: rest['nodes'], complete: true, after: 'AUTHORITY_ENDED' });
    assert.ok(Number(rest['nodes']) > 10);
    const ours = await behaviour();
    assert.deepEqual(theirs, JSON.parse(JSON.stringify(ours)));
    // The comparison would be empty talk if every situation ended in the same way.
    const { outcomes } = ours;
    assert.match(String(outcomes['workers.list']?.['allowed']), /^sha256:\w+ after 1$/);
    for (const situation of ['revoked', 'other target', 'account chosen by the caller', 'no credential', 'no permission']) assert.ok(Object.values(outcomes).every((o) => /^[A-Z_]+ after 0$/.test(String(o[situation]))), situation);

    const lines = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cloudflare_workers_list', arguments: { target: 'main' } } }];
    const mcp = spawnSync(process.execPath, ['--no-warnings', 'server.mjs'], { cwd: app, encoding: 'utf8', env, input: lines.map((l) => `${JSON.stringify(l)}\n`).join(''), timeout: 30_000 });
    assert.deepEqual([mcp.status, mcp.stderr], [0, '']);
    const answers = new Map(mcp.stdout.trim().split('\n').map((l) => { const m = JSON.parse(l) as { id: number; result: Record<string, any> }; return [m.id, m.result]; }));
    assert.equal(answers.get(2)?.['tools'].length, 39);
    assert.deepEqual(answers.get(3)?.['structuredContent'].items.map((i: { name: string }) => i.name), ['api', 'web']);
  } finally { rmSync(work, { recursive: true, force: true }); }
});
