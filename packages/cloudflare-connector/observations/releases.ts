import { deriveId, parseUtc } from '../contracts.ts';
import type { TimeWindow } from './observation.ts';
import type { ResourceRef } from './scope.ts';

/** One deployment. Version ids become references, because the ids name private resources. */
export type Deployment = { at: string; /** Redacted provider occurrence when collected through REST. */ occurrence?: string; versions: readonly { ref: string; percentage: number }[] };
/**
 * Newest first. `complete` means the list reaches back before the window and did not change while it was read.
 * `readAt` is when the read began: the list says nothing about deployments after it.
 * `resource` is the Worker that was read. The versions of another one, or of another environment, say nothing about it.
 */
export type ReleaseHistory = { state: 'read'; deployments: readonly Deployment[]; complete: boolean; readAt?: string; resource?: ResourceRef } | { state: 'unknown'; reason: string };
/** Why a list of deployments cannot be used at all. */
export type HistoryProblem =
  | 'history_malformed' // a time or a list is not one
  | 'history_unsorted' // not newest first, so the first entry may not be the live one
  | 'history_conflicting' // two deployments at one instant: nobody knows which one won
  | 'traffic_invalid' // a share is no number from 0 to 100, or they do not add up to 100
  | 'version_repeated'; // one version twice in one deployment
export type UnboundReason =
  | 'mixed_versions' // a deployment lies inside the window
  | 'split_traffic'
  | 'history_unknown' // not read, not complete, or nothing before the window
  | 'history_undated' // the list does not say when it was read
  | 'history_outdated' // read before the window ended
  | 'window_invalid' // no time, or no length
  | HistoryProblem;
/** `since` names the deployment and not only the version: after A, B and A again there are three of them. Times are unique in a valid history. */
export type VersionBinding = { state: 'bound'; ref: string; since: string } | { state: 'unbound'; reason: UnboundReason };

/** One resource: the account, the alias, the environment and the kind together. */
export const sameResource = (a: ResourceRef, b: ResourceRef): boolean => a.account === b.account && a.alias === b.alias && a.environment === b.environment && a.kind === b.kind;

export const versionRef = (account: string, worker: string, versionId: string): string => deriveId('ver', account, worker, versionId);

const time = (v: unknown): number | null => { try { return typeof v === 'string' ? parseUtc(v) : null; } catch { return null; } };
/** Shares have at most two decimals, and sums of them are not exact in binary. */
export const wholeTraffic = (shares: readonly number[]): boolean => shares.every((p) => Number.isFinite(p) && p >= 0 && p <= 100) && Math.round(shares.reduce((n, p) => n + p, 0) * 1e6) === 1e8;
/** The one check of a history. Null means that it can be used. It looks at each deployment once. */
export function historyProblem(deployments: readonly Deployment[]): HistoryProblem | null {
  if (!Array.isArray(deployments)) return 'history_malformed';
  let newer = Infinity;
  const occurrences = new Set<string>();
  for (const d of deployments as readonly Deployment[]) {
    const at = time(d?.at);
    if (at === null || !Array.isArray(d.versions) || d.versions.length === 0 || d.versions.some((v) => typeof v?.ref !== 'string' || v.ref === '')) return 'history_malformed';
    if (at === newer || (d.occurrence !== undefined && occurrences.has(d.occurrence))) return 'history_conflicting';
    if (d.occurrence !== undefined) occurrences.add(d.occurrence);
    if (at > newer) return 'history_unsorted';
    if (!wholeTraffic(d.versions.map((v) => v.percentage))) return 'traffic_invalid';
    if (new Set(d.versions.map((v) => v.ref)).size !== d.versions.length) return 'version_repeated';
    newer = at;
  }
  return null;
}
/** The deployment just before the one that started at `since`. Undefined when the history has none, or cannot be used. */
export function previousDeployment(history: ReleaseHistory, since: string): Deployment | undefined {
  if (history.state !== 'read' || historyProblem(history.deployments)) return undefined;
  const at = history.deployments.findIndex((d) => d.at === since); return at < 0 ? undefined : history.deployments[at + 1];
}

/**
 * Which deployment a measurement is about. Only a window in which one version had all the traffic, from
 * the first moment to the last, says anything about that version. A window holds its start and not its end: a
 * deployment at `from` serves all of it, and one at `to` serves nothing of it.
 */
export function bindVersion(window: TimeWindow, history: ReleaseHistory): VersionBinding {
  const no = (reason: UnboundReason): VersionBinding => ({ state: 'unbound', reason });
  const from = time(window.from); const to = time(window.to);
  if (from === null || to === null || from >= to) return no('window_invalid');
  if (history.state !== 'read' || !history.complete) return no('history_unknown');
  const problem = historyProblem(history.deployments); if (problem) return no(problem);
  // Without the time of the read, nobody knows whether a deployment in the window could be missing from the list.
  if (history.readAt === undefined) return no('history_undated');
  const read = time(history.readAt); if (read === null) return no('history_malformed'); if (read < to) return no('history_outdated');
  if (history.deployments[0] && parseUtc(history.deployments[0].at) > read) return no('history_malformed');
  const active = history.deployments.find((d) => parseUtc(d.at) <= from);
  if (!active) return no('history_unknown');
  if (history.deployments.some((d) => parseUtc(d.at) > from && parseUtc(d.at) < to)) return no('mixed_versions');
  const [only, ...more] = active.versions;
  return only && more.length === 0 && only.percentage === 100 ? { state: 'bound', ref: only.ref, since: active.at } : no('split_traffic');
}
/** Whether evidence from this window may support a claim about the version that runs now. The same version from an earlier deployment does not count. */
export function validatesCurrent(window: TimeWindow, history: ReleaseHistory): boolean {
  const bound = bindVersion(window, history);
  return bound.state === 'bound' && history.state === 'read' && history.deployments[0]?.at === bound.since;
}
