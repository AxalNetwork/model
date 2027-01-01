import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOf } from '../contracts.ts';
import { npm, packFolder, type Packed } from './pack.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const THIRD = ['ajv', 'fast-deep-equal', 'fast-uri', 'json-schema-traverse', 'require-from-string'];
const sha = (algorithm: string, value: Buffer, format: 'hex' | 'base64') => createHash(algorithm).update(value).digest(format);
type LockPackage = { version: string; integrity?: string; resolved?: string; link?: boolean };

/** Stage the materialized contracts dependencies. Setup uses the root lock and `npm ci --offline`. */
export function packConsumerDependencies(work: string, legacyRoot?: string): Packed[] {
  const lock = (root: string): Record<string, LockPackage> => JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages;
  const pins = lock(ROOT), legacy = legacyRoot ? lock(legacyRoot) : pins, out = join(work, 'tarballs');
  mkdirSync(out, { recursive: true });
  return THIRD.map(name => {
    const path = `node_modules/${name}`, current = pins[path], prior = legacy[path];
    if (!current?.integrity || current.version !== prior?.version || current.integrity !== prior.integrity) throw new Error('the consumer dependency closures differ');
    const packed = packFolder(join(ROOT, path), out, work);
    if (packed.name !== name || packed.version !== current.version) throw new Error('a staged dependency differs from the checked-in lock');
    return packed;
  });
}

/** New Git repository, relative tarball pins, generated lock and a clean install from that lock. */
export function installConsumer(folder: string, packages: readonly Packed[], name: string) {
  const app = join(folder, 'consumer'), tarballs = join(folder, 'artifacts');
  mkdirSync(folder);
  mkdirSync(app);
  mkdirSync(tarballs);
  const files = Object.fromEntries(packages.map(p => [p.name, `file:../artifacts/${basename(p.file)}`]));
  if (Object.keys(files).length !== packages.length || new Set(Object.values(files)).size !== packages.length) throw new Error('duplicate packages in the consumer closure');
  for (const p of packages) cpSync(p.file, join(tarballs, basename(p.file)));
  execFileSync('git', ['init', '-q'], { cwd: app, stdio: 'ignore' });
  writeFileSync(join(app, 'package.json'), `${JSON.stringify({ name, version: '0.1.0', private: true, type: 'module', dependencies: files }, null, 2)}\n`);
  npm(['install', '--package-lock-only'], app, folder);
  const lockBytes = readFileSync(join(app, 'package-lock.json'));
  const lock = JSON.parse(String(lockBytes)).packages as Record<string, LockPackage>;
  const entries = Object.keys(lock).filter(Boolean).sort();
  if (entries.join('\n') !== packages.map(p => `node_modules/${p.name}`).sort().join('\n')) throw new Error('the consumer has an unexpected dependency');
  for (const p of packages) {
    const item = lock[`node_modules/${p.name}`], bytes = readFileSync(join(tarballs, basename(p.file)));
    const integrity = `sha512-${sha('sha512', bytes, 'base64')}`;
    if (!item || item.link || item.version !== p.version || item.resolved !== files[p.name] || item.integrity !== integrity || sha('sha256', bytes, 'hex') !== p.sha256) throw new Error('the consumer lock does not pin the expected tarball');
  }
  npm(['ci'], app, folder);
  if (!lockBytes.equals(readFileSync(join(app, 'package-lock.json')))) throw new Error('the clean install changed the consumer lock');
  for (const p of packages) {
    const dir = join(app, 'node_modules', p.name);
    if (!lstatSync(dir).isDirectory() || (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }).version !== p.version) throw new Error('the consumer resolved a different package');
    for (const f of p.files) if (!lstatSync(join(dir, f)).isFile()) throw new Error('an installed file is missing or is a link');
    const content = Buffer.from(p.files.map(f => `${sha('sha256', readFileSync(join(dir, f)), 'hex')}  ${f}\n`).join(''));
    if (sha('sha256', content, 'hex') !== p.contentDigest) throw new Error('installed content differs from the verified tarball');
  }
  const receipt = { node: process.versions.node, npm: npm(['--version'], app, folder).trim(), lockSha256: sha('sha256', lockBytes, 'hex'), packages: packages.map(p => ({ name: p.name, version: p.version, sha256: p.sha256, contentDigest: p.contentDigest, files: p.files.length })) };
  return { app, receipt: { ...receipt, digest: digestOf(receipt) } };
}
