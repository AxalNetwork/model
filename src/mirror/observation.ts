/** Answers "is this commit live?" from dated observations only. */
import type { DeploymentObservation, DeploymentVerdict, ManifestEntry } from './contract.ts';
import { OBSERVATION_SCHEMA } from './contract.ts';
import { AxalError, digestOf } from '#shared';
import { isFullSha } from './canonical.ts';

const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

export function observation(fields: Omit<DeploymentObservation, 'schemaVersion' | 'evidenceDigest'>): DeploymentObservation {
  if (fields.reportedCommit !== null && !isFullSha(fields.reportedCommit)) throw new AxalError('OBSERVATION_COMMIT_INVALID', 'observation commit invalid');
  if (!UTC.test(fields.observedAt) || Number.isNaN(Date.parse(fields.observedAt))) throw new AxalError('OBSERVATION_TIME_INVALID', 'observation time invalid');
  if (!/^https:\/\//.test(fields.source)) throw new AxalError('OBSERVATION_SOURCE_INVALID', 'observation source invalid');
  const body = { schemaVersion: OBSERVATION_SCHEMA, ...fields };
  return { ...body, evidenceDigest: digestOf(body) };
}

export function deploymentVerdict(options: {
  entry: Pick<ManifestEntry, 'unit' | 'status'>;
  commit: string;
  observations: DeploymentObservation[];
  now: string;
  maxAgeMs?: number;
}): DeploymentVerdict {
  const { entry, commit, now } = options;
  const maxAge = options.maxAgeMs ?? 60 * 60 * 1000;
  if (!entry.unit) return { state: 'unavailable', reason: 'The path belongs to no deployable unit' };
  const latest = new Map<string, DeploymentObservation>();
  for (const seen of options.observations) {
    if (seen.unit !== entry.unit || Date.parse(seen.observedAt) > Date.parse(now)) continue;
    const known = latest.get(seen.host);
    if (!known || Date.parse(known.observedAt) < Date.parse(seen.observedAt)) latest.set(seen.host, seen);
  }
  const all = [...latest.values()].sort((a, b) => (a.host < b.host ? -1 : 1));
  if (!all.length) return { state: 'unavailable', reason: `Nobody has observed ${entry.unit}. Configured as "${entry.status}", which is not an observation` };
  const fresh = all.filter((seen) => Date.parse(now) - Date.parse(seen.observedAt) <= maxAge);
  if (!fresh.length) return { state: 'stale', reason: `Last observed ${all[0]!.observedAt}`, observation: all[0]! };
  const commits = new Set(fresh.map((seen) => seen.reportedCommit));
  if (commits.size > 1) return { state: 'contradictory', reason: 'Hosts of one unit report different commits', observations: fresh };
  const first = fresh[0]!;
  if (first.reportedCommit === null) return { state: 'unavailable', reason: `${first.host} did not report a commit` };
  return first.reportedCommit === commit
    ? { state: 'matches-commit', reason: `${first.host} reported this commit at ${first.observedAt}. This is not a health check`, observation: first }
    : { state: 'different-commit', reason: `${first.host} reported ${first.reportedCommit}`, observation: first };
}
