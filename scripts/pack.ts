/**
 * Packs workspace packages for use in another folder: node scripts/pack.ts <empty folder> [package ...]
 * Node runs TypeScript here, but not below node_modules, so the packed files are JavaScript with type declarations.
 * Nothing is published. Every package stays `private`.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Manifest = { name: string; private?: boolean; exports: Record<string, string>; dependencies?: Record<string, string>; [key: string]: unknown };
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const workspaces = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { workspaces: string[] }).workspaces;

export function pack(folder: string, only: readonly string[] = []): string[] {
  const out = resolve(folder);
  mkdirSync(out, { recursive: true });
  const all = workspaces.map((path) => ({ path: join(ROOT, path), manifest: JSON.parse(readFileSync(join(ROOT, path, 'package.json'), 'utf8')) as Manifest }));
  for (const name of only) if (!all.some((p) => p.manifest.name === name)) throw new Error(`no package ${name}`);
  return all.filter((p) => !only.length || only.includes(p.manifest.name)).map(({ path, manifest }) => {
    if (manifest.private !== true) throw new Error(`${manifest.name} must stay private`);
    const stage = mkdtempSync(join(tmpdir(), 'axal-pack-'));
    try {
      // rootDir makes an import from outside the package an error.
      execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2023', '--lib', 'ES2024', '--module', 'NodeNext', '--types', 'node', '--strict', '--exactOptionalPropertyTypes', '--noUncheckedIndexedAccess', '--erasableSyntaxOnly', '--verbatimModuleSyntax', '--skipLibCheck', '--declaration', '--rewriteRelativeImportExtensions', '--rootDir', path, '--outDir', join(stage, 'dist'), ...Object.values(manifest.exports).map((entry) => join(path, entry))], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
      const allowed = new Set([manifest.name, ...Object.keys(manifest.dependencies ?? {})]);
      for (const file of readdirSync(join(stage, 'dist'), { recursive: true, encoding: 'utf8' }).filter((f) => /\.(?:js|d\.ts)$/.test(f))) {
        for (const [, name] of readFileSync(join(stage, 'dist', file), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'".][^'"]*)['"]/g)) {
          const owner = name!.split('/').slice(0, name!.startsWith('@') ? 2 : 1).join('/');
          if (!name!.startsWith('node:') && !allowed.has(owner)) throw new Error(`${manifest.name}: ${file} imports ${name}, which is not a dependency`);
        }
      }
      const built = (entry: string, extension: string): string => entry.replace(/^\.\//, './dist/').replace(/\.ts$/, extension);
      const exports = Object.fromEntries(Object.entries(manifest.exports).map(([key, entry]) => [key, { types: built(entry, '.d.ts'), default: built(entry, '.js') }]));
      writeFileSync(join(stage, 'package.json'), `${JSON.stringify({ ...manifest, exports, files: ['dist'] }, null, 2)}\n`);
      if (existsSync(join(path, 'README.md'))) cpSync(join(path, 'README.md'), join(stage, 'README.md'));
      const [made] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', '--pack-destination', out, '--cache', join(stage, '.cache')], { cwd: stage, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as [{ filename: string }];
      return join(out, made.filename);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder, ...names] = process.argv.slice(2);
  if (!folder) { console.error('usage: npm run pack -- <empty folder> [package ...]'); process.exit(2); }
  for (const file of pack(folder, names)) console.log(file);
}
