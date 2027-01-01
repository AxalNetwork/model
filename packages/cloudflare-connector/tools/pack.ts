/**
 * Builds the two packages as local tarballs. It publishes nothing: both are private and unlicensed.
 *
 *   node packages/cloudflare-connector/tools/pack.ts <empty folder outside the repository>
 *
 * The manifests are written here and not kept in the source tree, because a package.json beside the
 * sources would cut the other modules in it off from the `#shared` alias of the repository.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import ts from 'typescript';
import { NODE_ENGINE } from '../../../scripts/runtime-policy.ts';
import { INTERFACE_VERSION } from '../architecture/types.ts';

const HERE = fileURLToPath(new URL('../', import.meta.url));
const ROOT = resolve(HERE, '../..');
export const CONTRACTS = '@axalnetwork/engineering-contracts', CONNECTOR = '@axalnetwork/cloudflare-connector';
const COMMON = { private: true, license: 'UNLICENSED', type: 'module', engines: { node: NODE_ENGINE }, files: ['dist'] };

/** Every source file that the entry points need. A file of another module is an error, so nothing private can slip in. */
export function portableFiles(entries: readonly string[] = ['index.ts', 'host-only.ts', 'testing/index.ts']): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    if (file === 'contracts.ts') return;
    for (const { fileName } of ts.preProcessFile(readFileSync(join(HERE, file), 'utf8')).importedFiles) {
      if (fileName.startsWith('node:')) continue;
      const next = relative(HERE, resolve(HERE, dirname(file), fileName));
      if (!fileName.startsWith('.') || next.startsWith('..')) throw new Error(`${file} imports ${fileName}, which is not part of the package`);
      visit(next);
    }
  };
  entries.forEach(visit);
  return [...seen].sort();
}

function emit(files: string[], rootDir: string, outDir: string, typeRoots: string): void {
  const read = ts.readConfigFile(join(ROOT, 'tsconfig.json'), (f) => readFileSync(f, 'utf8'));
  const { options } = ts.convertCompilerOptionsFromJson((read.config as { compilerOptions: object }).compilerOptions, ROOT);
  const program = ts.createProgram(files, { ...options, noEmit: false, declaration: true, rewriteRelativeImportExtensions: true, noEmitOnError: true, rootDir, outDir, typeRoots: [typeRoots] });
  const { diagnostics } = program.emit();
  const problems = [...ts.getPreEmitDiagnostics(program), ...diagnostics];
  if (problems.length) throw new Error(ts.formatDiagnostics(problems, { getCanonicalFileName: (f) => f, getCurrentDirectory: () => rootDir, getNewLine: () => '\n' }));
}

export type Packed = {
  name: string; version: string; file: string; files: string[];
  /** Of the tarball. It also depends on the version of npm and of zlib. */
  sha256: string;
  /** Over the names and digests of the files, so it stays the same however they were packed. */
  contentDigest: string;
};
/** Reads a tarball without unpacking it to disk. A name outside `package/` is an error. */
export function describe(file: string): Packed {
  const bytes = readFileSync(file), tar = gunzipSync(bytes);
  const files = new Map<string, Buffer>();
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const text = (from: number, length: number): string => tar.subarray(at + from, at + from + length).toString('utf8').replace(/\0[^]*$/, '');
    const size = Number.parseInt(text(124, 12).trim() || '0', 8), kind = text(156, 1), prefix = text(345, 155);
    const name = `${prefix ? `${prefix}/` : ''}${text(0, 100)}`;
    if ((kind !== '' && kind !== '0') || !name.startsWith('package/') || name.includes('..') || files.has(name)) throw new Error(`${file} has an entry that is no plain file: ${name}`);
    files.set(name.slice('package/'.length), tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
  const names = [...files.keys()].sort();
  const { name, version } = JSON.parse(String(files.get('package.json'))) as { name: string; version: string };
  return { name, version, file, files: names, sha256: sha(bytes), contentDigest: sha(Buffer.from(names.map((n) => `${sha(files.get(n) ?? Buffer.alloc(0))}  ${n}\n`).join(''))) };
}
/** Runs npm without a registry, scripts or the user's settings. */
export function npm(args: string[], cwd: string, work: string): string {
  const { PATH = '', SystemRoot } = process.env;
  return execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd, encoding: 'utf8', env: { PATH, ...(SystemRoot ? { SystemRoot } : {}), HOME: work, npm_config_cache: join(work, '.npm'), npm_config_userconfig: join(work, '.npmrc'), npm_config_update_notifier: 'false' } });
}
export function packFolder(folder: string, out: string, work: string): Packed {
  const [p] = JSON.parse(npm(['pack', folder, '--json', '--pack-destination', out], work, work)) as [{ filename: string }];
  return describe(join(out, p.filename));
}

/** The contracts belong to the root of the repository, so its own script packs them and both ways give the same bytes. */
function packContracts(out: string): Packed {
  const file = execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/pack.ts'), out, CONTRACTS], { cwd: ROOT, encoding: 'utf8' }).trim();
  return describe(file);
}
const manifest = (folder: string, content: object): void => writeFileSync(join(folder, 'package.json'), `${JSON.stringify(content, null, 2)}\n`);

export function pack(work: string): Packed[] {
  const out = join(work, 'tarballs'), connector = join(work, 'cloudflare-connector'), source = join(work, 'source');
  for (const d of [out, connector, source]) mkdirSync(d, { recursive: true });
  const types = join(ROOT, 'node_modules/@types');
  const contracts = packContracts(out);

  const files = portableFiles();
  for (const f of files) { mkdirSync(dirname(join(source, f)), { recursive: true }); cpSync(join(HERE, f), join(source, f)); }
  // The only file that differs from the repository: where the shared contracts come from.
  writeFileSync(join(source, 'contracts.ts'), readFileSync(join(HERE, 'contracts.ts'), 'utf8').replace("'#shared'", `'${CONTRACTS}'`));
  manifest(source, { type: 'module' });
  // Compiled against the tarball itself, so a symbol that it lacks is an error here and not at the consumer.
  const installed = join(source, 'node_modules', CONTRACTS);
  mkdirSync(installed, { recursive: true });
  execFileSync('tar', ['-xzf', contracts.file, '-C', installed, '--strip-components=1']);
  emit(files.map((f) => join(source, f)), source, join(connector, 'dist'), types);
  cpSync(join(HERE, 'docs/packaging.md'), join(connector, 'README.md'));
  manifest(connector, {
    name: CONNECTOR, version: INTERFACE_VERSION, description: 'Read-only Cloudflare connector with default-deny authorization', ...COMMON,
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' }, './host-only': { types: './dist/host-only.d.ts', default: './dist/host-only.js' }, './testing': { types: './dist/testing/index.d.ts', default: './dist/testing/index.js' } }, dependencies: { [CONTRACTS]: contracts.version },
  });
  return [contracts, packFolder(connector, out, work)];
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const work = process.argv[2] && resolve(process.argv[2]);
  if (!work || !relative(ROOT, work).startsWith('..') || (existsSync(work) && readdirSync(work).length)) { console.error('usage: node packages/cloudflare-connector/tools/pack.ts <empty folder outside the repository>'); process.exit(2); }
  mkdirSync(work, { recursive: true });
  for (const p of pack(work)) console.log(`${p.name}@${p.version}\n  ${p.file}\n  sha256  ${p.sha256}\n  content ${p.contentDigest}`);
}
