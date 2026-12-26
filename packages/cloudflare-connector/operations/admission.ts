import { deriveId, digestOf, parseUtc, type Clock, type Decision } from '#shared';
import { refusalOf, type Rules } from '../../../src/coordination/index.ts';
import { releaseBlockers, type Candidate, type ReleaseProfile } from './release.ts';

/**
 * What the merge rules of the repository ask for, read for one exact commit just before a proposal.
 * The list in the profile is only a way to notice a change. This snapshot decides, and it expires.
 */
export type RulesetSnapshot = { repository: string; branch: string; commitSha: string; observedAt: string; /** False when a page or a ruleset could not be read. */ complete: boolean; checks: string[] };
/** The deployment environments that GitHub knows, not the ones in a configuration file. */
export type EnvironmentRead = { observedAt: string; complete: boolean; names: string[] };
/** The version that gets the traffic back if the candidate fails. A person approves this exact one. */
export type RollbackTarget = { project: string; environment: string; worker: string; commitSha: string; artifactDigest: string; observedAt: string; /** Null when nobody could tell. */ available: boolean | null; /** A migration of a Durable Object, or a bound resource that is gone. Null when unread. */ blockedBy: string[] | null };
export type ReleaseEvidence = {
  candidate: Candidate; ruleset: RulesetSnapshot | null; environments: EnvironmentRead | null;
  rollback: { target: RollbackTarget; approval: Decision | null } | null;
};
export type AdmissionContext = { profile: ReleaseProfile; clock: Clock; rules: Rules; maxAgeMs?: number };
export const ROLLBACK_ACTION = 'cloudflare.rollback_target';
const SHA = /^[0-9a-f]{40}$/;

/** What an approval of a rollback target names. When it was read is not part of it. */
export function rollbackSubject(t: RollbackTarget): { id: string; digest: string; project: string } {
  const digest = digestOf({ project: t.project, environment: t.environment, worker: t.worker, commitSha: t.commitSha, artifactDigest: t.artifactDigest });
  return { id: deriveId('art', 'cloudflare-rollback-target', digest), digest, project: t.project };
}

/**
 * Everything that speaks against proposing this release. An empty list is no permission: the release
 * workflow of the project checks again, and it is the only one that deploys.
 */
export function admissionBlockers(e: ReleaseEvidence, at: AdmissionContext): string[] {
  const { profile: p, clock } = at; const c = e.candidate; const out = releaseBlockers(c, p);
  const old = (time: string): boolean => { const age = clock.nowMs() - parseUtc(time); return !(age >= 0) || age > (at.maxAgeMs ?? 900_000); };

  const r = e.ruleset;
  if (!r) out.push('RULESET_MISSING');
  else {
    if (r.repository !== p.repository || r.branch !== p.branch) out.push('RULESET_OTHER_REPOSITORY');
    if (r.commitSha !== c.commitSha) out.push('RULESET_OTHER_COMMIT');
    if (old(r.observedAt)) out.push('RULESET_STALE');
    if (!r.complete || r.checks.length === 0) out.push('RULESET_INCOMPLETE');
    for (const name of new Set(r.checks.filter((n, i) => r.checks.indexOf(n) !== i))) out.push(`RULESET_AMBIGUOUS:${name}`);
    // A name on one side only was added, removed or renamed. A person updates the profile. Guessing which is not safe.
    for (const name of new Set(r.checks)) if (!p.mergeChecks.some((m) => m.name === name)) out.push(`RULESET_CHECK_NEW:${name}`);
    for (const { name } of p.mergeChecks) if (!r.checks.includes(name)) out.push(`RULESET_CHECK_GONE:${name}`);
    for (const need of p.mergeChecks.filter((m) => r.checks.includes(m.name))) {
      const runs = c.checks.filter((x) => x.name === need.name && x.headSha === c.commitSha);
      // GitHub matches a required check by its name. A run of another workflow with this name could stand in for it.
      if (runs.some((x) => x.workflow !== need.workflow)) { out.push(`CHECK_AMBIGUOUS:${need.name}`); continue; }
      // The newest attempt of each event counts, so a green run in the queue does not hide a red one on the branch.
      const last = need.events.flatMap((event) => { const own = runs.filter((x) => x.event === event); const newest = Math.max(...own.map((x) => x.attempt)); return own.filter((x) => x.attempt === newest); });
      if (last.length === 0) out.push(`MERGE_CHECK_MISSING:${need.name}`); else if (last.some((x) => x.conclusion !== 'success')) out.push(`MERGE_CHECK_NOT_GREEN:${need.name}`);
    }
  }

  const env = e.environments;
  if (!env || !env.complete) out.push('ENVIRONMENT_UNKNOWN');
  else {
    if (old(env.observedAt)) out.push('ENVIRONMENT_STALE');
    // GitHub ignores the case of an environment name, so two spellings are one risk.
    const same = env.names.filter((n) => n.trim().toLowerCase() === p.environment.toLowerCase());
    if (same.length > 1) out.push('ENVIRONMENT_AMBIGUOUS'); else if (same[0] !== p.environment) out.push('ENVIRONMENT_MISSING');
  }

  const t = e.rollback?.target;
  if (!t) out.push('ROLLBACK_TARGET_MISSING');
  else {
    if (t.environment !== p.environment || t.worker !== p.worker.name || !SHA.test(t.commitSha) || !/^sha256:[0-9a-f]{64}$/.test(t.artifactDigest)) out.push('ROLLBACK_TARGET_INVALID');
    if (t.commitSha === c.commitSha) out.push('ROLLBACK_TARGET_IS_CANDIDATE');
    if (old(t.observedAt)) out.push('ROLLBACK_TARGET_STALE');
    if (t.available !== true) out.push(t.available === null ? 'ROLLBACK_TARGET_UNKNOWN' : 'ROLLBACK_TARGET_GONE');
    if (t.blockedBy === null) out.push('ROLLBACK_TARGET_UNKNOWN'); else for (const reason of t.blockedBy) out.push(`ROLLBACK_BLOCKED:${reason}`);
    const approval = e.rollback?.approval ?? null;
    const refusal = approval === null ? 'NO_DECISION' : refusalOf(at.rules, approval, rollbackSubject(t), ROLLBACK_ACTION) ?? (approval.actor.type === 'human' ? null : 'HUMAN_REQUIRED');
    if (refusal) out.push(`ROLLBACK_TARGET_NOT_APPROVED:${refusal}`);
  }
  return [...new Set(out)];
}
