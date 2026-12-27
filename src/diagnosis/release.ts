/**
 * What to read first when a release failed (#20). It takes the diagnosis of each release and the commits since the
 * last one that worked, and orders those commits by what they touch. It blames nobody: a commit that touches the
 * failed stage is a place to look, and a commit whose files were not read is never cleared.
 */
import type { CommitWindow } from '../github/read/index.ts';
import type { Cause, Diagnosis, Stage } from './contract.ts';

export const RELEASE_SCHEMA = 'axal.release-investigation/1' as const;
export type ReleaseStage = 'admitted' | 'migrated' | 'published' | 'versionMatches' | 'healthy';
const STAGES: ReleaseStage[] = ['admitted', 'migrated', 'published', 'versionMatches', 'healthy'];

export interface ReleaseInvestigation {
  schemaVersion: typeof RELEASE_SCHEMA;
  repository: string;
  release: string;
  verdict: 'released' | 'failed' | 'inconclusive';
  /** The first stage that failed, and what came before it. A later stage is not judged. */
  failedStage: ReleaseStage | null;
  stages: Record<ReleaseStage, Stage>;
  cause: Cause | null;
  /** The newest earlier release whose stages all ended well. */
  lastGood: string | null;
  /** Newer releases than that one which did not end well, newest first. The same stage failing before this one means that this change did not start it. */
  earlier: { release: string; failedStage: ReleaseStage | null }[];
  startedBefore: 'yes' | 'no' | 'unknown';
  suspects: { commit: string; subject: string; pull: number | null; basis: 'touches-stage' | 'not-read' | 'other'; paths: string[] }[];
  unknowns: string[];
  nextStep: string;
}

/** Files that decide what a stage does. Everything else can still be the reason. */
const TOUCHES: Record<ReleaseStage, RegExp> = {
  admitted: /(?:^|\/)(?:\.github\/|scripts\/|package(?:-lock)?\.json$)/,
  migrated: /(?:\.sql$|(?:^|\/)migrations?\/)/i,
  published: /(?:^|\/)(?:wrangler[^/]*\.(?:toml|jsonc?)$|package(?:-lock)?\.json$|\.github\/workflows\/|vite\.config|tsconfig)/,
  versionMatches: /(?:^|\/)(?:wrangler[^/]*\.(?:toml|jsonc?)$|\.github\/workflows\/|scripts\/)/,
  healthy: /(?:^|\/)src\/|(?:^|\/)wrangler[^/]*\.(?:toml|jsonc?)$|\.sql$/,
};
const failedAt = (diagnosis: Diagnosis): ReleaseStage | null => STAGES.find((stage) => diagnosis.release?.[stage] === 'no') ?? null;
const good = (diagnosis: Diagnosis): boolean => diagnosis.release !== null && STAGES.every((stage) => diagnosis.release![stage] === 'yes');

export interface ReleaseQuestion {
  release: Diagnosis;
  /** Diagnoses of earlier releases, newest first. */
  history: readonly Diagnosis[];
  /** False when a release between these may be missing. */
  historyComplete: boolean;
  /** Commits since a given release, or null when they were not read. */
  window: (from: string, to: string) => CommitWindow | null;
}

export function investigateRelease({ release, history, historyComplete, window }: ReleaseQuestion): ReleaseInvestigation {
  const unknowns = new Set<string>(release.missingReceipts);
  const stages = release.release ?? { admitted: 'unknown', migrated: 'unknown', published: 'unknown', versionMatches: 'unknown', healthy: 'unknown' };
  if (!release.release) unknowns.add('the diagnosis is not of a release, so no stage is known');
  const usable = history.filter((item) => item.repository === release.repository && item.headSha !== release.headSha);
  if (usable.length !== history.length) unknowns.add('diagnoses of another repository, or of this same release, were left out');
  const failedStage = failedAt(release);
  const at = usable.findIndex(good);
  const lastGood = at < 0 ? null : usable[at]!.headSha;
  const between = usable.slice(0, at < 0 ? usable.length : at);
  if (!historyComplete) unknowns.add('a release between these may not have been read');
  if (lastGood === null) unknowns.add('no earlier release is shown to have ended well');
  const same = between.some((item) => failedStage !== null && failedAt(item) === failedStage);
  // A release that stopped earlier says nothing about the later stage.
  const silent = between.some((item) => failedStage !== null && failedAt(item) !== failedStage && item.release?.[failedStage] !== 'yes');
  const range = failedStage !== null && lastGood !== null ? window(lastGood, release.headSha) : null;
  if (failedStage !== null && lastGood !== null && !range) unknowns.add('the commits since the last good release were not read');
  for (const gap of range?.gaps ?? []) unknowns.add(gap);
  const suspects = (range?.commits ?? []).map(({ commit, pull, paths }) => {
    const hit = paths?.filter((path) => TOUCHES[failedStage!].test(path)) ?? [];
    return { commit: commit.sha, subject: commit.subject, pull, basis: paths === null ? 'not-read' as const : hit.length ? 'touches-stage' as const : 'other' as const, paths: hit.slice(0, 20) };
  });
  const RANK = { 'touches-stage': 0, 'not-read': 1, other: 2 };
  suspects.sort((a, b) => RANK[a.basis] - RANK[b.basis]); // Stable, so newer commits stay first.
  if (suspects.some((item) => item.basis === 'not-read')) unknowns.add('the files of some commits were not read');
  const verdict = failedStage !== null ? 'failed' : good(release) && release.verdict === 'nothing-failed' ? 'released' : 'inconclusive';
  const first = suspects[0];
  return {
    schemaVersion: RELEASE_SCHEMA, repository: release.repository, release: release.headSha, verdict, failedStage, stages,
    cause: release.verdict === 'cause-identified' ? release.hypotheses[0]?.cause ?? null : null, lastGood,
    earlier: between.map((item) => ({ release: item.headSha, failedStage: failedAt(item) })),
    startedBefore: failedStage === null ? 'unknown' : same ? 'yes' : silent || !historyComplete || lastGood === null ? 'unknown' : 'no',
    suspects, unknowns: [...unknowns].sort(),
    nextStep: failedStage === null ? release.nextStep : lastGood === null ? 'Read the newest earlier release that ended well.' : !range?.commits.length ? 'Read the history between the last good release and this one.'
      : first!.basis === 'touches-stage' ? `Read commit ${first!.commit} against the failed step.` : first!.basis === 'not-read' ? `Read the changed files of commit ${first!.commit}.` : release.nextStep,
  };
}
