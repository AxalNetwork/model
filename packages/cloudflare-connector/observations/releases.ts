import { deriveId, parseUtc } from '../contracts.ts';
import type { TimeWindow } from './observation.ts';

/** One deployment. Version ids become references, because the ids name private resources. */
export type Deployment = { at: string; versions: readonly { ref: string; percentage: number }[] };
/** Newest first. `complete` means the list reaches back before the window and did not change while it was read. */
export type ReleaseHistory = { state: 'read'; deployments: readonly Deployment[]; complete: boolean } | { state: 'unknown'; reason: string };
export type VersionBinding = { state: 'bound'; ref: string; since: string } | { state: 'unbound'; reason: 'mixed_versions' | 'split_traffic' | 'history_unknown' };

export const versionRef = (account: string, worker: string, versionId: string): string => deriveId('ver', account, worker, versionId);

/**
 * Which version a measurement is about. Only a window in which one version had all the traffic, from
 * the first moment to the last, says anything about that version.
 */
export function bindVersion(window: TimeWindow, history: ReleaseHistory): VersionBinding {
  if (history.state !== 'read' || !history.complete) return { state: 'unbound', reason: 'history_unknown' };
  const from = parseUtc(window.from); const to = parseUtc(window.to);
  const active = history.deployments.find((d) => parseUtc(d.at) <= from);
  if (!active) return { state: 'unbound', reason: 'history_unknown' };
  if (history.deployments.some((d) => parseUtc(d.at) > from && parseUtc(d.at) < to)) return { state: 'unbound', reason: 'mixed_versions' };
  const [only, ...more] = active.versions;
  return only && more.length === 0 && only.percentage === 100 ? { state: 'bound', ref: only.ref, since: active.at } : { state: 'unbound', reason: 'split_traffic' };
}
/** Whether evidence from this window may support a claim about the version that runs now. */
export function validatesCurrent(window: TimeWindow, history: ReleaseHistory): boolean {
  const bound = bindVersion(window, history);
  const live = history.state === 'read' ? history.deployments[0] : undefined;
  return bound.state === 'bound' && live !== undefined && live.versions.length === 1 && live.versions[0]?.ref === bound.ref && live.at === bound.since;
}
