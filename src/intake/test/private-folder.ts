import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const modeOf = (path: string): number => statSync(path).mode & 0o7777;
/**
 * A new folder that only its owner can open. `mkdir` alone leaves the mode to the umask, and under `sudo` on Ubuntu that lets the group
 * write, which a private folder must refuse. So the mode is set, and then read back.
 */
export function privateFolder(home: string, name: string): string {
  const dir = join(home, name);
  mkdirSync(dir); chmodSync(dir, 0o700);
  const s = statSync(dir);
  assert.deepEqual([s.isDirectory(), modeOf(dir), process.getuid ? s.uid === process.getuid() : true], [true, 0o700, true], 'a private folder of our own');
  return dir;
}
/** Runs with the umask of a machine that lets the group write, so that a test cannot rest on a stricter one. */
export async function underLaxUmask<T>(f: () => T | Promise<T>): Promise<T> {
  const was = process.umask(0o002);
  try { return await f(); } finally { process.umask(was); }
}
