import { execFileSync } from 'node:child_process';
import type { SourceReader } from './graders.ts';

/** A clone may lack a revision; that is an error and not an absent file. */
export const gitReader = (clone: string): SourceReader => {
  const cache = new Map<string, string | null>();
  return (path, revision) => {
    const key = `${revision}:${path}`;
    if (!cache.has(key)) {
      const listed = execFileSync('git', ['ls-tree', '--name-only', revision, '--', path], { cwd: clone, encoding: 'utf8' }).trim();
      cache.set(key, listed ? execFileSync('git', ['show', key], { cwd: clone, encoding: 'utf8', maxBuffer: 1 << 26 }) : null);
    }
    return cache.get(key)!;
  };
};
