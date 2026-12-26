/** The change of a trial in the form that the sandbox and the handoff use, derived from the real base commit. */
import { createHash } from 'node:crypto';
import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { isWorkspacePath, manifestOf, treeDigestOf, type PatchManifest, type SnapshotFile } from '../sandbox/index.ts';
import { applyChange, treeOf, type ChangeSet, type Tree } from './tree.ts';

const git = (type: 'blob' | 'tree' | 'commit', body: Buffer): Buffer => createHash('sha1').update(`${type} ${body.byteLength}\0`).update(body).digest();

/** The id that Git gives to a tree of regular files. */
export function gitTreeId(files: readonly SnapshotFile[]): string {
  type Folder = Map<string, Folder | SnapshotFile>;
  const root: Folder = new Map();
  for (const f of files) {
    const parts = f.path.split('/');
    let at = root;
    for (const part of parts.slice(0, -1)) {
      const next = at.get(part) ?? new Map<string, never>();
      if (!(next instanceof Map)) throw new AxalError('PATH_INVALID', `${part} is both a file and a folder`);
      at.set(part, next);
      at = next;
    }
    if (at.has(parts.at(-1)!)) throw new AxalError('PATH_INVALID', `${f.path} is listed twice`);
    at.set(parts.at(-1)!, f);
  }
  const id = (folder: Folder): Buffer => {
    // Git sorts a folder as if its name ended in a slash, and compares bytes.
    const entries = [...folder].map(([name, item]) => ({ name, item, key: Buffer.from(item instanceof Map ? `${name}/` : name) })).sort((a, b) => Buffer.compare(a.key, b.key));
    return git('tree', Buffer.concat(entries.flatMap(({ name, item }) => (item instanceof Map
      ? [Buffer.from(`40000 ${name}\0`), id(item)]
      : [Buffer.from(`${item.executable ? '100755' : '100644'} ${name}\0`), git('blob', item.content)]))));
  };
  return id(root).toString('hex');
}

export interface Commit { sha: string; tree: string; parents: string[] }
/** Reads a raw commit object, as `git cat-file commit` prints it. Its id is computed and never taken from somebody's word. */
export function readCommit(raw: Buffer): Commit {
  const head = /^tree ([0-9a-f]{40})\n((?:parent [0-9a-f]{40}\n)*)author /.exec(raw.toString('latin1'));
  if (!head) throw new AxalError('COMMIT_INVALID', 'this is not a commit object');
  return { sha: git('commit', raw).toString('hex'), tree: head[1]!, parents: [...head[2]!.matchAll(/parent ([0-9a-f]{40})/g)].map((m) => m[1]!) };
}

/** Every file of the base commit, and the commit object that names them. */
export interface BaseCommit { files: readonly SnapshotFile[]; commit: Buffer }
/** One state of the repository: its commit when there is one, its Git tree and the sandbox's digest of the same files. */
export interface TreeIdentity { sha: string | null; tree: string; digest: Sha256Digest }
export interface CanonicalPatch { manifest: PatchManifest; digest: Sha256Digest; base: TreeIdentity & { sha: string }; candidate: TreeIdentity; text: Tree }

/**
 * Derives the canonical manifest by applying the change to the files of the commit. It goes one way only: a manifest
 * holds digests, so it cannot become a change again. An executable file stays executable, and a new one is not.
 */
export function patchManifestOf(base: BaseCommit, change: ChangeSet, candidateCommit: Buffer | null = null): CanonicalPatch {
  const before = new Map(base.files.map((f) => [f.path, f]));
  if (before.size !== base.files.length) throw new AxalError('PATH_INVALID', 'the base lists a file twice');
  for (const { path } of [...base.files, ...change.changes]) if (!isWorkspacePath(path)) throw new AxalError('PATH_INVALID', 'a path is not allowed in a patch');
  const commit = readCommit(base.commit);
  if (gitTreeId(base.files) !== commit.tree) throw new AxalError('BASE_MISMATCH', 'the files are not the files of the base commit');
  const text = treeOf(base.files.map((f) => {
    const t = f.content.toString('utf8');
    if (!Buffer.from(t).equals(f.content)) throw new AxalError('UNSUPPORTED_FILE', `${f.path} is not UTF-8 text`);
    return [f.path, t] as const;
  }));
  const after = [...applyChange(text, change)].map(([path, t]): SnapshotFile => ({ path, content: Buffer.from(t), executable: before.get(path)?.executable ?? false }));
  const [was, is] = [manifestOf(base.files), manifestOf(after)];
  const [old, now] = [new Map(was.map((e) => [e.path, e])), new Map(is.map((e) => [e.path, e]))];
  const files = change.changes.map((c) => c.path).sort().map((path) => ({ path, before: old.get(path)?.digest ?? null, after: now.get(path)?.digest ?? null, executable: now.get(path)?.executable ?? false }));
  const manifest: PatchManifest = { schemaVersion: '1.0.0', kind: 'PatchManifest', sourceSha: commit.sha, baseTreeDigest: treeDigestOf(was), files };
  const candidate = { sha: null as string | null, tree: gitTreeId(after), digest: treeDigestOf(is) };
  if (candidateCommit) {
    const c = readCommit(candidateCommit);
    if (c.tree !== candidate.tree || c.parents.length !== 1 || c.parents[0] !== commit.sha) throw new AxalError('CANDIDATE_MISMATCH', 'the candidate commit is not exactly this change on this base');
    candidate.sha = c.sha;
  }
  return { manifest, digest: digestOf(manifest), base: { sha: commit.sha, tree: commit.tree, digest: treeDigestOf(was) }, candidate, text };
}
