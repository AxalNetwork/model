import { sha256 } from '#shared';
import { refuse } from './error.ts';
import type { ChangeState, CodeState } from './lookup.ts';

type Place = { path: string; startLine: number; endLine: number };
/** The part of `GraphQueries` from `src/graph` that memory uses. */
export interface SymbolGraph {
  info(): { commit: string };
  definition(q: { name: string; path: string; includeNonProduction: true; limit: number }): { commit: string; truncated: boolean; results: { ref: Place & { commit: string } }[] };
}

/**
 * The graph says where a symbol is and `read` returns the whole file at that commit, so the digest covers the
 * symbol's own lines. Several definitions of one name count together. Moving a symbol does not change it.
 */
export function symbolDigests(graph: SymbolGraph, commit: string, read: (path: string) => string | null): CodeState['symbolDigest'] {
  const at = (c: string) => { if (c !== commit) refuse('LESSON_INVALID', 'the code graph is for another commit'); };
  at(graph.info().commit);
  return (path, name) => {
    const found = graph.definition({ name, path, includeNonProduction: true, limit: 100 });
    at(found.commit);
    const text = found.results.length && !found.truncated ? read(path) : null;
    if (text === null) return null;
    const lines = text.split(/\r\n|\n/), parts: string[] = [];
    for (const { ref } of found.results.toSorted((a, b) => a.ref.startLine - b.ref.startLine || a.ref.endLine - b.ref.endLine)) {
      at(ref.commit);
      if (ref.path !== path || ref.startLine < 1 || ref.endLine < ref.startLine || ref.endLine > lines.length) return null;
      parts.push(lines.slice(ref.startLine - 1, ref.endLine).join('\n'));
    }
    return sha256(JSON.stringify(parts));
  };
}

/** What the mirror and the GitHub reader know. All of it is about one commit, usually the head of the default branch. */
export type ChangeFacts = {
  commit: string;
  /** Whether this commit is part of the history of `commit`. `null` when the history does not reach far enough to say. */
  contains: (sha: string) => boolean | null;
  /** Pull requests with every commit that was on them. */
  pulls: readonly { state: 'open' | 'closed'; mergeCommit: string | null; commits: readonly string[] }[];
  /** Commits in that history that take another one back, oldest first, as Git writes it: "This reverts commit <sha>". */
  reverts: readonly { by: string; of: string }[];
};
const SHA = /^[0-9a-f]{40}$/;

/**
 * Says what became of a change. A squash merge leaves the commits of a pull request outside the history, so its merge commit
 * stands for them. Taking back a revert puts the change in force again. What the facts do not show is `null`, never a guess.
 */
export function changeStates(facts: ChangeFacts, commit: string): NonNullable<CodeState['change']> {
  if (facts.commit !== commit) refuse('LESSON_INVALID', 'the facts about changes are for another commit');
  if (!SHA.test(facts.commit) || facts.reverts.some((r) => !SHA.test(r.by) || !SHA.test(r.of))) refuse('LESSON_INVALID', 'the facts about changes name no full commits');
  const undone = (sha: string, seen: ReadonlySet<string>): boolean => !seen.has(sha) && facts.reverts.some((r) => r.of === sha && facts.contains(r.by) === true && !undone(r.by, new Set([...seen, sha])));
  return (sha): ChangeState | null => {
    if (!SHA.test(sha)) return null;
    const pulls = facts.pulls.filter((p) => p.mergeCommit === sha || p.commits.includes(sha)), landed = [sha, ...pulls.flatMap((p) => (p.mergeCommit ? [p.mergeCommit] : []))], held = landed.map((s) => facts.contains(s));
    const inside = landed.filter((_, i) => held[i] === true);
    if (inside.length) return inside.some((s) => undone(s, new Set())) ? 'reverted' : 'merged';
    if (held.includes(null)) return null;
    if (pulls.some((p) => p.state === 'open')) return 'open';
    return pulls.length && pulls.every((p) => p.state === 'closed' && !p.mergeCommit) ? 'rejected' : null;
  };
}
