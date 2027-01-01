import { chmodSync, lstatSync, mkdirSync, openSync, closeSync, constants, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync, fstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256 } from '#shared';
import { isSafePath } from '../../security/index.ts';
import { refuse, treeDigestOf, type ManifestEntry, type Snapshot, type SnapshotFile } from './contract.ts';

/** Folders that belong to the sandbox or to Git. A `.git` folder could carry remotes, hooks or credentials. */
const RESERVED = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)/i;
export const isWorkspacePath = (path: string): boolean => isSafePath(path) && !path.endsWith('/') && !RESERVED.test(path) && path.split('/').every((s) => Buffer.byteLength(s) <= 255);

export const manifestOf = (files: readonly SnapshotFile[]): ManifestEntry[] => files.map((f) => ({ path: f.path, digest: sha256(f.content), executable: f.executable })).sort((a, b) => (a.path < b.path ? -1 : 1));

/** Builds a snapshot in memory. The source of the files (#7) decides what they are; this fixes their identity. */
export const snapshotOf = (files: SnapshotFile[]): Snapshot => ({ files, treeDigest: treeDigestOf(manifestOf(files)) });

export function checkSnapshot(snapshot: Snapshot, limits: { storageBytes: number; files: number }): ManifestEntry[] {
  if (snapshot.files.length < 1 || snapshot.files.length > limits.files) refuse('SNAPSHOT_INVALID', 'the snapshot has no files or too many');
  if (snapshot.files.reduce((n, f) => n + f.content.byteLength, 0) > limits.storageBytes) refuse('STORAGE_LIMIT', 'the snapshot is too large');
  // Compared without case, so the tree means the same on every file system.
  const names = new Set<string>();
  for (const f of snapshot.files) {
    if (!isWorkspacePath(f.path)) refuse('SNAPSHOT_INVALID', 'the snapshot has a path that is not allowed');
    if (names.has(f.path.toLowerCase())) refuse('SNAPSHOT_INVALID', 'two files have the same name');
    names.add(f.path.toLowerCase());
  }
  for (const f of snapshot.files) for (let d = dirname(f.path); d !== '.'; d = dirname(d)) if (names.has(d.toLowerCase())) refuse('SNAPSHOT_INVALID', 'a file and a folder have the same name');
  const manifest = manifestOf(snapshot.files);
  if (treeDigestOf(manifest) !== snapshot.treeDigest) refuse('SNAPSHOT_CHANGED', 'the files do not match the snapshot digest');
  return manifest;
}

/** Creates the parent folders one at a time and refuses to walk through anything that is not a real folder. */
function openParent(root: string, path: string): void {
  requireDirectory(root);
  let at = root;
  for (const part of path.split('/').slice(0, -1)) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) { mkdirSync(at); chmodSync(at, 0o755); } else if (!stat.isDirectory()) refuse('SYMLINK_REFUSED', 'the path goes through something that is not a folder');
  }
}

function requireDirectory(path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) refuse('SYMLINK_REFUSED', 'the workspace root is not a regular directory');
}

/** Writes beside the target and renames, so a reader sees the old file or the new one, and a link is never followed. */
export function writeInto(root: string, file: SnapshotFile): void {
  openParent(root, file.path);
  const target = join(root, file.path);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) refuse('SYMLINK_REFUSED', 'the target is not a regular file');
  const partial = `${target}.axal-partial`;
  const fd = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { for (let at = 0; at < file.content.byteLength;) at += writeSync(fd, file.content, at); } finally { closeSync(fd); }
  chmodSync(partial, file.executable ? 0o755 : 0o644);
  renameSync(partial, target);
}

export function removeFrom(root: string, path: string): void {
  openParent(root, path);
  if (!lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()) refuse('SYMLINK_REFUSED', 'the target is not a regular file');
  rmSync(join(root, path));
  // As in Git, a folder without files does not exist. Otherwise a file could never take its name.
  for (let at = dirname(path); at !== '.' && readdirSync(join(root, at)).length === 0; at = dirname(at)) rmdirSync(join(root, at));
}

/** Reads a tree back. Anything other than a plain file or folder means that something else wrote there. */
export function readTree(root: string): SnapshotFile[] {
  requireDirectory(root);
  const files: SnapshotFile[] = [];
  const visit = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (prefix === '' && entry.name === 'node_modules' && entry.isDirectory()) {
        if (readdirSync(join(folder, entry.name)).length) refuse('TREE_TAMPERED', 'the dependency mount point is not empty');
      } else if (entry.isDirectory()) visit(join(folder, entry.name), `${path}/`);
      else if (entry.isFile()) {
        const fd = openSync(join(folder, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW);
        try { const stat = fstatSync(fd); if (stat.nlink !== 1) refuse('TREE_TAMPERED', 'a file has a second name'); files.push({ path, content: readFileSync(fd), executable: (stat.mode & 0o111) !== 0 }); } finally { closeSync(fd); }
      } else refuse('SYMLINK_REFUSED', 'the workspace contains a link or a special file');
    }
  };
  visit(root, '');
  return files;
}
