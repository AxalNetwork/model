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
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { INTERFACE_VERSION } from '../architecture/types.ts';

const HERE = fileURLToPath(new URL('../', import.meta.url));
const ROOT = resolve(HERE, '../..');
export const CONTRACTS = '@axalnetwork/engineering-contracts', CONNECTOR = '@axalnetwork/cloudflare-connector';
const AJV = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: { ajv: string } }).dependencies.ajv;
const COMMON = { private: true, license: 'UNLICENSED', type: 'module', engines: { node: '>=22.24.0 <25' }, files: ['dist'] };

/** The pure files of `src/shared`. Used only until the shared contracts are a package of their own in this tree (#68). */
const PURE = ['errors.ts', 'clock.ts', 'canonical.ts', 'public-data.ts', 'contracts/schema.ts', 'contracts/types.generated.ts'];

/** Every source file that the entry points need. A file of another module is an error, so nothing private can slip in. */
export function portableFiles(entries: readonly string[] = ['index.ts', 'testing/index.ts']): string[] {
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

export type Packed = { name: string; version: string; file: string; sha256: string; files: string[] };
/** Runs npm without a registry, scripts or the user's settings. */
export function npm(args: string[], cwd: string, work: string): string {
  const { PATH = '', SystemRoot } = process.env;
  return execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd, encoding: 'utf8', env: { PATH, ...(SystemRoot ? { SystemRoot } : {}), HOME: work, npm_config_cache: join(work, '.npm'), npm_config_userconfig: join(work, '.npmrc'), npm_config_update_notifier: 'false' } });
}
export function packFolder(folder: string, out: string, work: string): Packed {
  const [p] = JSON.parse(npm(['pack', folder, '--json', '--pack-destination', out], work, work)) as [{ name: string; version: string; filename: string; files: { path: string }[] }];
  const file = join(out, p.filename);
  return { name: p.name, version: p.version, file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex'), files: p.files.map((f) => f.path).sort() };
}

/**
 * The contracts come from the pack script of the repository where it exists, so that both ways give the
 * same bytes. Before that, this builds them from the same source files.
 */
function packContracts(work: string, out: string, types: string): Packed {
  const script = join(ROOT, 'scripts/pack.ts');
  if (existsSync(script)) {
    const file = execFileSync(process.execPath, ['--no-warnings', script, out, CONTRACTS], { cwd: ROOT, encoding: 'utf8' }).trim();
    return { name: CONTRACTS, version: String(/-(\d+\.\d+\.\d+)\.tgz$/.exec(file)?.[1]), file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex'), files: [] };
  }
  const source = join(work, 'contracts-source'), built = join(work, 'engineering-contracts');
  for (const f of PURE) { mkdirSync(dirname(join(source, 'src/shared', f)), { recursive: true }); cpSync(join(ROOT, 'src/shared', f), join(source, 'src/shared', f)); }
  writeFileSync(join(source, 'src/index.ts'), PURE.map((f) => `export ${f.includes('generated') ? 'type ' : ''}* from './shared/${f}';\n`).join(''));
  writeFileSync(join(source, 'package.json'), '{"type":"module"}\n');
  symlinkSync(join(ROOT, 'node_modules'), join(source, 'node_modules'), 'dir');
  emit([join(source, 'src/index.ts')], source, join(built, 'dist'), types);
  // The schema compiler reads these beside its own code. They are public contracts without records.
  mkdirSync(join(built, 'dist/contracts/v1'), { recursive: true });
  for (const f of readdirSync(join(ROOT, 'contracts/v1')).filter((x) => x.endsWith('.schema.json'))) cpSync(join(ROOT, 'contracts/v1', f), join(built, 'dist/contracts/v1', f));
  manifest(built, { name: CONTRACTS, version: '1.0.0', description: 'Records, validation, digests and clocks that the engineering packages share', ...COMMON, exports: { '.': { types: './dist/src/index.d.ts', default: './dist/src/index.js' } }, dependencies: { ajv: AJV } });
  return packFolder(built, out, work);
}
const manifest = (folder: string, content: object): void => writeFileSync(join(folder, 'package.json'), `${JSON.stringify(content, null, 2)}\n`);

export function pack(work: string): Packed[] {
  const out = join(work, 'tarballs'), connector = join(work, 'cloudflare-connector'), source = join(work, 'source');
  for (const d of [out, connector, source]) mkdirSync(d, { recursive: true });
  const types = join(ROOT, 'node_modules/@types');
  const contracts = packContracts(work, out, types);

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
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' }, './testing': { types: './dist/testing/index.d.ts', default: './dist/testing/index.js' } }, dependencies: { [CONTRACTS]: contracts.version },
  });
  return [contracts, packFolder(connector, out, work)];
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const work = process.argv[2] && resolve(process.argv[2]);
  if (!work || !relative(ROOT, work).startsWith('..') || (existsSync(work) && readdirSync(work).length)) { console.error('usage: node packages/cloudflare-connector/tools/pack.ts <empty folder outside the repository>'); process.exit(2); }
  mkdirSync(work, { recursive: true });
  for (const p of pack(work)) console.log(`${p.name}@${p.version}\n  ${p.file}\n  sha256 ${p.sha256}`);
}
