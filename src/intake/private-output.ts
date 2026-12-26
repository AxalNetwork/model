import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { IntakeError } from './canonical.ts';

/** Refuses a place in any Git checkout or bare repository. Links are followed first, so a detour through one does not help. */
export function outsideGit(path: string): string {
  const full = resolve(path);
  let at = full;
  while (!existsSync(at)) {
    // A link to nowhere would be created where it points, and nobody has looked there.
    if (lstatSync(at, { throwIfNoEntry: false })) throw new IntakeError('a private path leads through a broken link');
    at = dirname(at);
  }
  const real = realpathSync(at);
  for (let d = real; ; d = dirname(d)) {
    if (existsSync(join(d, '.git')) || (existsSync(join(d, 'HEAD')) && existsSync(join(d, 'objects')) && existsSync(join(d, 'refs')))) throw new IntakeError('private output must be outside every Git checkout');
    if (d === dirname(d)) break;
  }
  return join(real, full.slice(at.length));
}

/** A folder that only its owner can open, outside Git. Shared folders and the home folder itself are refused, not locked. */
export function privateDir(path: string): string {
  const full = outsideGit(path);
  if (existsSync(full)) {
    const s = statSync(full);
    if (!s.isDirectory()) throw new IntakeError('the private folder is not a folder');
    if (s.mode & 0o1000 || full === dirname(full) || full === realpathSync(homedir()) || (process.getuid && s.uid !== process.getuid())) throw new IntakeError('use a folder of your own for private files, not a shared one or your home folder');
    // Somebody else may already have put a file here. A folder that others can only read is locked below.
    if (s.mode & 0o022) throw new IntakeError('others can write to the private folder; look at what is in it, then run chmod 700 on it');
  } else mkdirSync(full, { recursive: true, mode: 0o700 });
  // Looked at again, because a part of the path could have been replaced in the meantime.
  const real = outsideGit(realpathSync(full));
  chmodSync(real, 0o700);
  return real;
}

/** A regular file with one name in a private folder. A link, also a hard one, could lead the writing somewhere else. */
export function privateFile(path: string, o: { create?: boolean } = {}): string {
  const name = basename(path);
  if (!name || name === '.' || name === '..') throw new IntakeError('a private file needs a name');
  const full = join(o.create ? privateDir(dirname(path)) : outsideGit(dirname(path)), name);
  // SQLite writes its journal beside the file, under these names.
  for (const f of [full, ...['-journal', '-wal', '-shm'].map((x) => full + x)]) {
    const s = lstatSync(f, { throwIfNoEntry: false });
    if (s && (!s.isFile() || s.nlink !== 1)) throw new IntakeError('a private file is a link or not a regular file');
  }
  if (!existsSync(full)) {
    if (!o.create) throw new IntakeError('a private file is missing');
    closeSync(openSync(full, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  } else if (o.create) chmodSync(full, 0o600);
  return full;
}
/** Reads a private input, such as rights or a register, from outside Git. */
export const readPrivate = (path: string): Buffer => readFileSync(privateFile(path));

/** Written whole or not at all, readable by the owner only. */
export function writePrivate(dir: string, name: string, value: unknown): void {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, join(dir, name));
}
