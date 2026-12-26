/** Reading and removing what a guest wrote. It controls those folders, so nothing in them can be trusted. */
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The text of a regular file, or null. A link could name a host file, and opening a pipe would wait for a writer
 * for ever, outside every time limit. Neither is followed or waited for.
 */
export function readGuestFile(path: string, maxBytes: number): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const s = fstatSync(fd);
    return s.isFile() && s.nlink === 1 && s.size <= maxBytes ? readFileSync(fd, 'utf8') : null;
  } catch { return null; } finally { closeSync(fd); }
}

/** Removes a folder even if the guest took its own permissions away. Links are removed, never followed. */
export function removeGuestFolder(path: string): void {
  const open = (dir: string): void => {
    chmodSync(dir, 0o700);
    for (const e of readdirSync(dir)) if (lstatSync(join(dir, e)).isDirectory()) open(join(dir, e));
  };
  try { rmSync(path, { recursive: true, force: true }); } catch { open(path); rmSync(path, { recursive: true, force: true }); }
}
