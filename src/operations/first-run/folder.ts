import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { AxalError, sha256, type Sha256Digest } from '#shared';

const refuse = (code: string, why: string): never => { throw new AxalError(code, why); };
const me = (): number => process.getuid?.() ?? -1;
export const within = (inner: string, outer: string): boolean => { const r = relative(outer, inner); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };

/** A path that is really where it says: absolute, without detours and without a link in any part of it. */
export function plainPath(path: string): string {
  if (!isAbsolute(path) || normalize(path) !== path || path.endsWith('/')) refuse('PLACE_REFUSED', 'a place is named by its full path without detours');
  try { if (realpathSync(path) !== path) refuse('PLACE_REFUSED', 'a place may not lead through a link'); } catch (e) { if (e instanceof AxalError) throw e; refuse('PLACE_MISSING', 'a place does not exist'); }
  // Somebody who can write to a folder above can replace everything below it.
  for (let at = dirname(path); ; at = dirname(at)) {
    const s = lstatSync(at);
    if ((s.uid !== 0 && s.uid !== me()) || ((s.mode & 0o022) !== 0 && (s.mode & 0o1000) === 0)) refuse('PLACE_REFUSED', 'other users can change a folder above this place');
    if (at === dirname(at)) return path;
  }
}

/**
 * One private folder of one person. Only the owner can read it, nothing in it is a link, and a file never changes once it is
 * written. Errors name no path, because a path can be private.
 */
export class PrivateFolder {
  readonly path: string;
  constructor(path: string, repository: string) {
    this.path = plainPath(path);
    const s = lstatSync(path);
    if (!s.isDirectory() || s.uid !== me() || (s.mode & 0o077) !== 0) refuse('PLACE_REFUSED', 'the folder has to belong to you, and only you may open it (chmod 700)');
    if (within(path, realpathSync(repository))) refuse('PLACE_REFUSED', 'private files stay outside the repository');
  }
  /** Names in the folder. Something unexpected there is a mistake that somebody has to look at. */
  names(): string[] { return readdirSync(this.path).sort(); }
  has(name: string): boolean { return existsSync(this.at(name)); }
  at(name: string): string { if (!/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*(?:\.[a-z]+)?$/.test(name)) refuse('PLACE_REFUSED', 'this is no name in the folder'); return join(this.path, name); }

  #parents(name: string): void {
    const parts = name.split('/').slice(0, -1);
    parts.reduce((at, part) => { const next = join(at, part), s = lstatSync(next, { throwIfNoEntry: false }); if (!s) refuse('FILE_MISSING', 'a file is missing'); if (!s!.isDirectory() || s!.uid !== me() || (s!.mode & 0o022) !== 0) refuse('PLACE_REFUSED', 'a folder inside is a link, or others can change it'); return next; }, this.path);
  }
  /** Reads through one handle, so the file that was checked is the file that is read. */
  bytes(name: string, maxBytes = 20_000_000): Buffer {
    const path = this.at(name); this.#parents(name);
    let fd = -1;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) { refuse((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'FILE_MISSING' : 'PLACE_REFUSED', 'a file is missing, a link, or not readable'); }
    try {
      const s = fstatSync(fd);
      if (!s.isFile() || s.uid !== me() || (s.mode & 0o077) !== 0 || s.nlink !== 1) refuse('PLACE_REFUSED', 'a file has to belong to you, and only you may open it (chmod 600)');
      if (s.size > maxBytes) refuse('FILE_INVALID', 'a file is too large');
      const out = Buffer.alloc(s.size); let at = 0;
      while (at < s.size) { const n = readSync(fd, out, at, s.size - at, at); if (n === 0) refuse('FILE_CHANGED', 'a file changed while it was read'); at += n; }
      const after = fstatSync(fd);
      if (after.size !== s.size || after.mtimeMs !== s.mtimeMs) refuse('FILE_CHANGED', 'a file changed while it was read');
      return out;
    } finally { closeSync(fd); }
  }
  json(name: string, maxBytes?: number): unknown { const raw = this.bytes(name, maxBytes); try { return JSON.parse(raw.toString('utf8')) as unknown; } catch { return refuse('FILE_INVALID', 'a file is no JSON'); } }
  digest(name: string): Sha256Digest { return sha256(this.bytes(name, 2 ** 31)); }

  folder(name: string): void { mkdirSync(this.at(name), { recursive: true, mode: 0o700 }); }
  /** Only for a folder that this program made and that nobody uses yet. A link is refused and not followed. */
  removeFolder(name: string): void {
    const path = this.at(name), s = lstatSync(path, { throwIfNoEntry: false }); if (!s) return;
    this.#parents(`${name}/x`); rmSync(path, { recursive: true });
  }
  /** Gives a finished folder its name. Fails when something with that name exists. */
  rename(from: string, to: string): void {
    this.#parents(`${from}/x`);
    if (existsSync(this.at(to))) refuse('FILE_EXISTS', 'a folder exists already');
    renameSync(this.at(from), this.at(to));
    const dir = openSync(dirname(this.at(to)), constants.O_RDONLY); try { fsyncSync(dir); } finally { closeSync(dir); }
  }
  /** Whole or not at all, also when the power fails. An existing file is never replaced. */
  write(name: string, value: unknown): Sha256Digest {
    const path = this.at(name), text = Buffer.from(`${JSON.stringify(value, null, 2)}\n`), partial = join(dirname(path), `.partial-${randomUUID()}`);
    if (name.includes('/')) this.folder(name.slice(0, name.lastIndexOf('/')));
    this.#parents(name);
    const fd = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { for (let at = 0; at < text.length;) at += writeSync(fd, text, at); fsyncSync(fd); } finally { closeSync(fd); }
    // A link fails when the name exists. A rename would replace it.
    try { linkSync(partial, path); } catch (e) { refuse((e as NodeJS.ErrnoException).code === 'EEXIST' ? 'FILE_EXISTS' : 'PLACE_REFUSED', 'a file exists already or cannot be written'); } finally { unlinkSync(partial); }
    const dir = openSync(dirname(path), constants.O_RDONLY); try { fsyncSync(dir); } finally { closeSync(dir); }
    return sha256(text);
  }
}
