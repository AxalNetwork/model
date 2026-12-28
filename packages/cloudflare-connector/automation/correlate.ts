import { parseUtc } from '#shared';
import { bindVersion, historyProblem, type ReleaseHistory } from '../observations/index.ts';
import type { Incident } from './classify.ts';
import { hasGap, historyIsAbout, resourceKey, windowsOf, type Verdict } from './detect.ts';

/** How the last deployment before an incident fits to it in time. It is never the proof of a cause. */
export type Correlation = {
  state: 'supports' | 'contradicts' | 'inconclusive';
  reason:
    | 'NORMAL_BEFORE_BAD_AFTER' // every alarm was normal when the version before was last seen
    | 'ALREADY_BAD_BEFORE' // the version before had the same alarm
    | 'NORMAL_UNDER_THIS_VERSION' // this version ran normally for at least three windows first
    | 'DEPLOYED_DURING_INCIDENT' | 'SPLIT_TRAFFIC' | 'SAME_VERSION' | 'NO_EARLIER_READING' | /** Hours between the last good one and the first bad one were not read. */ 'EARLIER_HOURS_NOT_READ' | 'NO_EARLIER_DEPLOYMENT' | 'HISTORY_UNKNOWN' | 'HISTORY_INVALID' | 'HISTORY_OUTDATED' | 'HISTORY_UNDATED' | 'NOT_A_WORKER';
  deployment: { version: string; at: string; minutesBefore: number } | null;
  cause: 'not_established';
};
const ENOUGH = 3;
export function correlate(incident: Incident, history: ReleaseHistory | undefined, before: readonly Verdict[]): Correlation {
  const say = (state: Correlation['state'], reason: Correlation['reason'], deployment: Correlation['deployment'] = null): Correlation => ({ state, reason, deployment, cause: 'not_established' });
  const rules = new Set(incident.alarms.filter((a) => resourceKey(a) === resourceKey(incident) && /^worker\./.test(a.rule)).map((a) => a.rule));
  if (rules.size === 0) return say('inconclusive', 'NOT_A_WORKER');
  if (history?.state !== 'read' || !history.complete || historyIsAbout(history, incident) === 'no') return say('inconclusive', 'HISTORY_UNKNOWN');
  const [from, to] = [parseUtc(incident.firstWindow), parseUtc(incident.lastWindow)];
  if (historyProblem(history.deployments)) return say('inconclusive', 'HISTORY_INVALID');
  // Without the time of the read, nobody knows whether a deployment during the incident could be missing from the list.
  if (history.readAt === undefined) return say('inconclusive', 'HISTORY_UNDATED');
  if (parseUtc(history.readAt) < to) return say('inconclusive', 'HISTORY_OUTDATED');
  if (history.deployments.some((d) => parseUtc(d.at) > from && parseUtc(d.at) < to)) return say('inconclusive', 'DEPLOYED_DURING_INCIDENT');
  const at = history.deployments.findIndex((d) => parseUtc(d.at) <= from); const last = history.deployments[at]; const previous = history.deployments[at + 1];
  if (!last) return say('inconclusive', 'NO_EARLIER_DEPLOYMENT');
  const [only] = last.versions; if (!only || last.versions.length !== 1 || only.percentage !== 100) return say('inconclusive', 'SPLIT_TRAFFIC');
  const deployment = { version: only.ref, at: last.at, minutesBefore: Math.round((from - parseUtc(last.at)) / 60_000) };
  if (!previous) return say('inconclusive', 'NO_EARLIER_DEPLOYMENT', deployment);
  if (previous.versions.length === 1 && previous.versions[0]?.ref === only.ref) return say('inconclusive', 'SAME_VERSION', deployment);
  // Newest first. A window that no single version had to itself says nothing about either.
  const earlier = windowsOf(before.filter((v) => rules.has(v.rule) && resourceKey(v) === resourceKey(incident) && v.environment === incident.environment && v.window.to <= incident.firstWindow)).filter((v) => v.state !== 'unknown').map((v) => ({ v, bound: bindVersion(v.window, history) }));
  const mine = earlier.filter(({ bound }) => bound.state === 'bound' && bound.since === last.at); const old = earlier.filter(({ bound }) => bound.state === 'bound' && bound.since === previous.at);
  // Every alarm of this incident has to have been normal. One rule that was fine says nothing about another.
  const fine = (v: Verdict | undefined): boolean => v?.state === 'normal' && v.contested.length === 0;
  const normal = [...rules].every((rule) => fine(old.find(({ v }) => v.rule === rule)?.v));
  if ([...rules].some((rule) => old.find(({ v }) => v.rule === rule)?.v.state === 'anomaly')) return say('contradicts', 'ALREADY_BAD_BEFORE', deployment);
  if ([...rules].every((rule) => mine.filter(({ v }) => v.rule === rule && fine(v)).length >= ENOUGH)) return say('contradicts', 'NORMAL_UNDER_THIS_VERSION', deployment);
  if (normal && [...rules].some((rule) => hasGap(earlier.filter(({ v }) => v.rule === rule).map(({ v }) => v), old.find(({ v }) => v.rule === rule)?.v as Verdict, incident.firstWindow))) return say('inconclusive', 'EARLIER_HOURS_NOT_READ', deployment);
  return normal ? say('supports', 'NORMAL_BEFORE_BAD_AFTER', deployment) : say('inconclusive', 'NO_EARLIER_READING', deployment);
}
