/** Exact file trees and changes. A change names the content it replaces, so it cannot apply to another base. */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AxalError, digestOf, sha256, type Issue, type Sha256Digest } from '#shared';

export type Tree = ReadonlyMap<string, string>;
export interface FileChange { path: string; /** Digest of the replaced content; null for a new file. */ before: Sha256Digest | null; /** New content; null deletes. */ after: string | null }
export interface ChangeSet { schemaVersion: 'axal.change/1'; baseTree: Sha256Digest; changes: FileChange[] }

const MAX_FILES = 5000;
const MAX_BYTES = 32 * 1024 * 1024;
const PATH = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\/\/)[^\\\u0000-\u001f]*[^\\/\u0000-\u001f]$/;
const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

export const contentDigest = (text: string): Sha256Digest => sha256(text);
export const treeOf = (entries: Iterable<readonly [string, string]>): Tree => new Map([...entries].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
export const treeDigest = (tree: Tree): Sha256Digest => digestOf([...treeOf(tree)].map(([path, text]) => [path, contentDigest(text)]));
export const changeDigest = (change: ChangeSet): Sha256Digest => digestOf({ ...change, changes: [...change.changes].sort(byPath) });

/** Reads regular UTF-8 files only. A link could point outside the tree, so any link is an error. */
export function readTree(root: string): Tree {
  const out: [string, string][] = [];
  let bytes = 0;
  const visit = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { visit(path); continue; }
      if (!e.isFile()) throw new AxalError('UNSUPPORTED_FILE', `${path} is not a regular file`);
      const raw = readFileSync(join(root, path));
      bytes += raw.length;
      if (out.length >= MAX_FILES || bytes > MAX_BYTES) throw new AxalError('TREE_TOO_LARGE', 'the tree exceeds the fixture limits');
      const text = raw.toString('utf8');
      if (!Buffer.from(text).equals(raw)) throw new AxalError('UNSUPPORTED_FILE', `${path} is not UTF-8 text`);
      out.push([path, text]);
    }
  };
  visit('');
  return treeOf(out);
}

export function writeTree(root: string, tree: Tree): void {
  for (const [path, text] of tree) {
    if (!PATH.test(path)) throw new AxalError('PATH_INVALID', 'a tree path leaves its root');
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, { flag: 'wx' });
  }
}

export const overlay = (base: Tree, top: Tree): Tree => treeOf([...new Map([...base, ...top])]);

export function diffTrees(before: Tree, after: Tree): ChangeSet {
  const changes: FileChange[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const [a, b] = [before.get(path), after.get(path)];
    if (a !== b) changes.push({ path, before: a === undefined ? null : contentDigest(a), after: b ?? null });
  }
  return { schemaVersion: 'axal.change/1', baseTree: treeDigest(before), changes: changes.sort(byPath) };
}

/** Applies a change exactly or not at all. There is no fuzzy matching. */
export function applyChange(base: Tree, change: ChangeSet): Tree {
  if (change.baseTree !== treeDigest(base)) throw new AxalError('STALE_BASE', 'the change was made for another base');
  if (!change.changes.length) throw new AxalError('EMPTY_CHANGE', 'the change does nothing');
  const out = new Map(base);
  const seen = new Set<string>();
  for (const c of change.changes) {
    if (!PATH.test(c.path)) throw new AxalError('PATH_INVALID', 'a changed path leaves the tree');
    if (seen.has(c.path)) throw new AxalError('PATH_INVALID', `${c.path} is changed twice`);
    seen.add(c.path);
    const now = base.get(c.path);
    if ((now === undefined ? null : contentDigest(now)) !== c.before) throw new AxalError('STALE_BASE', `${c.path} is not what the change replaces`);
    if (c.after === null ? now === undefined : c.after === now) throw new AxalError('EMPTY_CHANGE', `${c.path} does not change`);
    if (c.after === null) out.delete(c.path); else out.set(c.path, c.after);
  }
  const folded = new Map<string, string>();
  for (const path of out.keys()) {
    const key = path.normalize('NFC').toLowerCase();
    if (folded.has(key)) throw new AxalError('PATH_INVALID', `${path} differs from ${folded.get(key)} only in case`);
    folded.set(key, path);
  }
  for (const path of out.keys()) for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) if (out.has(path.slice(0, i))) throw new AxalError('PATH_INVALID', `${path.slice(0, i)} is both a file and a folder`);
  return treeOf(out);
}

/** A grant is a literal path; a trailing slash grants the subtree. */
export const granted = (path: string, grants: readonly string[]): boolean => grants.some((g) => (g.endsWith('/') ? path.startsWith(g) : path === g));

export function scopeIssues(change: ChangeSet, scope: { writePaths: readonly string[]; protectedPaths: readonly string[] }): Issue[] {
  return change.changes.flatMap((c) => {
    if (granted(c.path, scope.protectedPaths)) return [{ code: 'PROTECTED_PATH', message: 'the change edits a protected file', path: c.path }];
    return granted(c.path, scope.writePaths) ? [] : [{ code: 'OUT_OF_SCOPE', message: 'the change leaves its write paths', path: c.path }];
  });
}
