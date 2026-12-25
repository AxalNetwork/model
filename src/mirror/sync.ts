/** Fetch, relate to what is already indexed, and report whether the index is current. */
import type { ChangedPath, CommitSha, HistoryRelation, Manifest } from './contract.ts';
import type { ReadOnlyGit } from './git.ts';
import type { MirrorPolicy } from './policy.ts';
import { policyDigest } from './policy.ts';

export interface SyncResult {
  branch: string;
  /** What the remote reported before the fetch. */
  announced: CommitSha;
  /** What was fetched. This is the pin; the branch name is only how it was found. */
  commit: CommitSha;
  movedDuringFetch: boolean;
  relation: HistoryRelation;
  /** Changes since `previous`. Null when the two commits cannot be compared. */
  changes: ChangedPath[] | null;
  /** Whether facts of the previous manifest may be reused as a basis for change reporting. */
  incremental: boolean;
}

export function sync(git: ReadOnlyGit, policy: MirrorPolicy, previous: CommitSha | null, depth: number | null = 200): SyncResult {
  git.init();
  const remote = git.resolveRemote(policy.url, policy.branch);
  const commit = git.fetchBranch(policy.url, remote.branch, depth);
  const relation = git.relation(previous, commit);
  const comparable = previous !== null && git.hasCommit(previous);
  return {
    branch: remote.branch, announced: remote.commit, commit, movedDuringFetch: remote.commit !== commit, relation,
    changes: comparable ? git.changes(previous, commit) : null,
    // After a rewrite, "what changed since" is not a history a reader can follow: rebuild and say so.
    incremental: relation === 'fast-forward' || relation === 'same',
  };
}

export type Freshness =
  | { state: 'current' }
  | { state: 'stale'; reasons: string[] }
  | { state: 'unknown'; reasons: string[] };

/** Compares a manifest with the remote. Pass null when the remote could not be read. */
export function freshness(manifest: Manifest, policy: MirrorPolicy, remoteCommit: CommitSha | null): Freshness {
  const reasons: string[] = [];
  if (manifest.policyDigest !== policyDigest(policy)) reasons.push('classified under another policy');
  if (remoteCommit !== null && remoteCommit !== manifest.commit) reasons.push(`remote is at ${remoteCommit}`);
  if (reasons.length) return { state: 'stale', reasons };
  return remoteCommit === null ? { state: 'unknown', reasons: ['remote was not read'] } : { state: 'current' };
}
