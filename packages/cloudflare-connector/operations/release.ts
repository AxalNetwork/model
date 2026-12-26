import { AxalError } from '#shared';
import type { Artifact, Change, Handoff } from './contract.ts';

/** Facts of one project's release. They are data of that project, so they come from a profile file. */
export type ReleaseProfile = {
  repository: string; sourceSha: string; workflow: string; environment: string; branch: string;
  /** What the admission script of the release waits for. */
  requiredChecks: { workflow: string; name: string }[];
  /** What the merge rules asked for when this profile was written, and which events run each check. The current rules decide, see `admissionBlockers`. */
  mergeChecks: { workflow: string; name: string; events: string[] }[];
  /** A candidate may trail the branch this far. */
  maxBehindCommits: number; maxBehindMs: number;
  worker: { name: string; main: string; customDomains: string[]; workersDev: false; uploadSourceMaps: false };
  queues: Record<string, { batchSize: number; maxRetries: number; deadLetterQueue: string }>;
};
export type CheckRun = { workflow: string; name: string; headSha: string; branch: string; event: string; attempt: number; conclusion: string | null };
export type Candidate = { commitSha: string; branch: string; behindCommits: number | null; behindMs: number | null; olderThanLive: boolean | null; checks: CheckRun[]; rollbackClass: 'auto' | 'auto-additive' | 'manual' | null };

/**
 * Whether StudioOS's admission would let this commit through. It repeats the published rules so a plan
 * can say early what is missing. The workflow decides again and is the only one that releases.
 */
export function releaseBlockers(c: Candidate, p: ReleaseProfile): string[] {
  const out: string[] = [];
  if (!/^[0-9a-f]{40}$/.test(c.commitSha)) out.push('COMMIT_INVALID');
  if (c.branch !== p.branch) out.push('NOT_ON_RELEASE_BRANCH');
  for (const need of p.requiredChecks) {
    // The release looks at the runs on the branch. Runs in the merge queue have the same commit and belong to the merge rules.
    const runs = c.checks.filter((r) => r.workflow === need.workflow && r.name === need.name && r.event !== 'merge_group');
    // Only the newest attempt counts. An older green result says nothing about a later red one.
    const newest = Math.max(...runs.map((r) => r.attempt));
    const last = runs.filter((r) => r.attempt === newest);
    const [run] = last;
    if (!run) out.push(`CHECK_MISSING:${need.name}`);
    else if (last.length > 1 || run.headSha !== c.commitSha || run.branch !== p.branch || run.event !== 'push') out.push(`CHECK_NOT_TRUSTED:${need.name}`);
    else if (run.conclusion !== 'success') out.push(`CHECK_NOT_GREEN:${need.name}`);
  }
  if (c.behindCommits === null || c.behindMs === null) out.push('DISTANCE_UNKNOWN');
  else if (c.behindCommits > p.maxBehindCommits || c.behindMs > p.maxBehindMs) out.push('TOO_FAR_BEHIND');
  if (c.olderThanLive !== false) out.push(c.olderThanLive === null ? 'LIVE_VERSION_UNKNOWN' : 'OLDER_THAN_LIVE');
  return out;
}

export function handoff(change: Change, artifact: Artifact | null, p: ReleaseProfile): Handoff | null {
  if (change.kind !== 'worker.deploy' || !artifact) return null;
  return {
    repository: p.repository, workflow: p.workflow, environment: p.environment, commitSha: artifact.commitSha, requiredChecks: p.requiredChecks.map((c) => c.name), mergeChecks: p.mergeChecks.map((c) => c.name),
    notes: ['The workflow builds its own artifact from this commit. The digest in this plan is for comparison only.', 'Migrations, secrets, rollback class and post-deploy checks belong to the workflow.', 'Never run wrangler deploy by hand.'],
  };
}

export type WranglerFacts = { name: string; main: string; workersDev: boolean | null; uploadSourceMaps: boolean | null; routes: { pattern: string; customDomain: boolean }[]; environments: string[]; queues: Record<string, { batchSize: number; maxRetries: number; deadLetterQueue: string | null }> };
/** The rules in StudioOS's wrangler.toml that a planned deployment must not break. */
export function wranglerConflicts(w: WranglerFacts, p: ReleaseProfile): string[] {
  const out: string[] = [];
  if (w.name !== p.worker.name || w.main !== p.worker.main) out.push('WORKER_IDENTITY');
  if (w.workersDev !== false) out.push('WORKERS_DEV_MUST_BE_OFF'); // unset can mean on
  if (w.uploadSourceMaps !== false) out.push('SOURCE_MAPS_MUST_BE_OFF'); // unset uploads them, and the publish fails
  if (w.routes.some((r) => !r.customDomain || r.pattern.includes('/'))) out.push('PATH_ROUTE_BREAKS_ASSETS');
  if (p.worker.customDomains.some((d) => !w.routes.some((r) => r.customDomain && r.pattern === d))) out.push('CUSTOM_DOMAIN_MISSING');
  if (w.routes.some((r) => !p.worker.customDomains.includes(r.pattern))) out.push('CUSTOM_DOMAIN_NEW');
  if (!w.environments.includes(p.environment)) out.push('ENVIRONMENT_MISSING');
  for (const [name, want] of Object.entries(p.queues)) { const got = w.queues[name]; if (!got || got.batchSize !== want.batchSize || got.maxRetries !== want.maxRetries || got.deadLetterQueue !== want.deadLetterQueue) out.push(`QUEUE_DIFFERS:${name}`); }
  return out;
}
export function assertProfile(p: ReleaseProfile): ReleaseProfile {
  if (p.requiredChecks.length === 0 || p.mergeChecks.length === 0 || p.mergeChecks.some((c) => c.events.length === 0) || !/^\.github\/workflows\/[\w.-]+\.yml$/.test(p.workflow) || !/^[\w.-]+\/[\w.-]+$/.test(p.repository)) throw new AxalError('PROFILE_INVALID', 'the release profile is incomplete');
  return p;
}
