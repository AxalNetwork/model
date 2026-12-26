/** Folders that change in one step and can be put back. Every version is kept under the digest of its content. */
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AxalError, digestOf, sha256, type Sha256Digest } from '#shared';

export type Files = Readonly<Record<string, string>>;
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
export const isFileName = (path: string): boolean => path.length <= 300 && path.split('/').every((s) => SEGMENT.test(s));
export const contentDigest = (files: Files): Sha256Digest => digestOf(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, sha256(text)])));

export class VersionedStore {
  readonly #root: string;
  /** `root` is an existing folder that only this process writes to. */
  constructor(root: string) { this.#root = realpathSync(root); }

  /** The version in use, or null when there is none. */
  current(target: string): Sha256Digest | null {
    const path = join(this.#folder(target), 'current');
    if (!existsSync(path)) return null;
    const text = readFileSync(path, 'utf8');
    if (!/^sha256:[0-9a-f]{64}$/.test(text)) throw new AxalError('STORAGE_CORRUPT', 'the pointer to the current version is damaged');
    return text as Sha256Digest;
  }

  /** Writes a version beside the one in use. Nobody reads it before `point`. */
  stage(target: string, files: Files): Sha256Digest {
    const digest = contentDigest(files);
    const folder = this.#version(target, digest);
    if (this.read(target, digest)) return digest;
    rmSync(folder, { recursive: true, force: true });
    for (const [path, text] of Object.entries(files)) {
      if (!isFileName(path)) throw new AxalError('FORBIDDEN_EFFECT', 'a file lies outside the target');
      const file = join(folder, path);
      mkdirSync(dirname(file), { recursive: true });
      write(file, text);
    }
    return digest;
  }

  /** Switches the version in use with one rename. Null removes the pointer: there was nothing before. */
  point(target: string, digest: Sha256Digest | null): void {
    const path = join(this.#folder(target), 'current');
    if (digest === null) { rmSync(path, { force: true }); return; }
    if (!this.read(target, digest)) throw new AxalError('STORAGE_CORRUPT', 'this version is missing or was changed');
    rmSync(`${path}.next`, { force: true });
    write(`${path}.next`, digest);
    renameSync(`${path}.next`, path);
  }

  /** The files of a version as they are on disk, or null when they are not what the digest says. */
  read(target: string, digest: Sha256Digest): Files | null {
    const root = this.#version(target, digest);
    if (!existsSync(root)) return null;
    const files: Record<string, string> = {};
    const visit = (folder: string, prefix: string): boolean => readdirSync(folder, { withFileTypes: true }).every((e) => {
      if (e.isDirectory()) return visit(join(folder, e.name), `${prefix}${e.name}/`);
      if (!e.isFile()) return false;
      files[prefix + e.name] = readFileSync(join(folder, e.name), 'utf8');
      return true;
    });
    return visit(root, '') && contentDigest(files) === digest ? files : null;
  }

  #version(target: string, digest: Sha256Digest): string { return join(this.#folder(target), 'versions', digest.slice('sha256:'.length)); }
  /** A link on the way would move the work to another place. */
  #folder(target: string): string {
    let path = this.#root;
    for (const segment of target.split('/')) {
      if (!SEGMENT.test(segment)) throw new AxalError('FORBIDDEN_EFFECT', 'the target is not a plain folder');
      path = join(path, segment);
      if (existsSync(path) && !lstatSync(path).isDirectory()) throw new AxalError('FORBIDDEN_EFFECT', 'the target is not a plain folder');
    }
    mkdirSync(path, { recursive: true });
    return path;
  }
}

function write(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
}
