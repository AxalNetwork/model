/**
 * What was watched and what was not (#29). An incident engine sees only what arrives, so a signal that nobody sends
 * looks as quiet as a healthy one. This names every such silence. It opens no incident and closes none.
 */
import { AxalError, nowUtc, type Clock } from '#shared';
import { isReleaseIncident, type Incident, type ResourceSubject } from './contract.ts';
import { SIGNALS, type ResourceObservation, type ResourceSignal } from './resource.ts';

export interface SignalReconciliation { agreed: ResourceSignal[]; /** In the contract, and no reader sends them. */ unsent: ResourceSignal[]; /** A reader has them, and the contract would refuse them. */ refused: string[] }
/** Compares the contract with what a reader says it can send. */
export function reconcileSignals(sent: readonly string[]): SignalReconciliation {
  return { agreed: SIGNALS.filter((signal) => sent.includes(signal)), unsent: SIGNALS.filter((signal) => !sent.includes(signal)), refused: [...new Set(sent)].filter((signal) => !(SIGNALS as readonly string[]).includes(signal)).sort() };
}

/** `current` speaks for now. `stale` spoke for an earlier time. `unreadable` was asked and gave no usable answer. `never-read` was never asked. */
export type WatchState = 'current' | 'stale' | 'unreadable' | 'never-read';
export interface Watch { subject: ResourceSubject; signal: ResourceSignal; state: WatchState; status: ResourceObservation['status'] | null; windowTo: string | null; gap: ResourceObservation['gap'] }
export interface WatchReport { observedAt: string; complete: boolean; watches: Watch[]; counts: Record<WatchState, number> }

export const sameSubject = (a: ResourceSubject, o: Omit<ResourceSubject, 'kind'>): boolean =>
  a.project === o.project && a.account === o.account && a.resourceKind === o.resourceKind && a.resource === o.resource && a.environment === o.environment;
/** The state of every signal that somebody expects. `complete` is true only when each of them speaks for now. */
export function watchReport(expected: readonly { subject: ResourceSubject; signals: readonly ResourceSignal[] }[], readings: readonly ResourceObservation[], clock: Clock): WatchReport {
  const observedAt = nowUtc(clock);
  const watches = expected.flatMap(({ subject, signals }) => signals.map((signal): Watch => {
    // A reading from the future is a broken clock, not news.
    const known = readings.filter((o) => o.signal === signal && sameSubject(subject, o) && o.receivedAt <= observedAt);
    const newest = known.reduce<ResourceObservation | null>((best, o) => (!best || o.windowTo > best.windowTo || (o.windowTo === best.windowTo && (o.status === 'anomaly' || (o.status === 'unknown' && best.status === 'normal'))) ? o : best), null);
    if (!newest) return { subject, signal, state: 'never-read', status: null, windowTo: null, gap: null };
    const state = newest.gap === 'stale' || newest.staleAt <= observedAt ? 'stale' : newest.status === 'unknown' ? 'unreadable' : 'current';
    return { subject, signal, state, status: newest.status, windowTo: newest.windowTo, gap: newest.gap };
  }));
  const counts: Record<WatchState, number> = { current: 0, stale: 0, unreadable: 0, 'never-read': 0 };
  for (const watch of watches) counts[watch.state] += 1;
  return { observedAt, complete: watches.length > 0 && counts.current === watches.length, watches, counts };
}

/** One change of what runs. `verified` needs a deployment record. A merge or a green job is not one. */
export interface DeploymentEvent { subject: ResourceSubject; repository: string; releaseSha: string; at: string; verified: boolean; evidenceDigest: string }
export interface DeploymentCorrelation {
  incident: string;
  /** `proven`: this release had all traffic in every bad window. `near`: a deployment came shortly before or during the first one. `none-near`: the record is complete and shows none. `unknown`: it cannot be said. */
  state: 'proven' | 'near' | 'none-near' | 'unknown';
  releases: { releaseSha: string; at: string | null; minutesBefore: number | null; position: 'all-traffic' | 'before' | 'during' }[];
  /** Always written: closeness in time is a reason to read, and never a cause. */
  note: string;
}
/** Which deployments stand close to the first problem. `complete` says that the record misses no deployment of that time. */
export function correlateDeployments(incident: Incident, events: readonly DeploymentEvent[], { repository, complete, withinMs = 6 * 3_600_000 }: { repository: string; complete: boolean; withinMs?: number }): DeploymentCorrelation {
  if (isReleaseIncident(incident)) throw new AxalError('INCIDENT_HAS_RELEASE', 'an incident of a release names its own commit');
  const note = 'A deployment close in time is a reason to compare, and no proof of a cause.';
  if (incident.release?.repository === repository) return { incident: incident.id, state: 'proven', releases: [{ releaseSha: incident.release.releaseSha, at: null, minutesBefore: null, position: 'all-traffic' }], note };
  const first = incident.original;
  if (!first) return { incident: incident.id, state: 'unknown', releases: [], note };
  const [from, to] = [Date.parse(first.windowFrom), Date.parse(first.at)];
  const place = incident.subject;
  const scoped = events.filter((event) => event.subject && sameSubject(place, event.subject) && event.repository === repository);
  const near = scoped.filter((event) => event.verified).map((event) => ({ event, ms: Date.parse(event.at) })).filter(({ ms }) => ms >= from - withinMs && ms <= to);
  const pins = new Map<number, string>();
  for (const { event, ms } of near) {
    if (pins.has(ms) && pins.get(ms) !== event.releaseSha) return { incident: incident.id, state: 'unknown', releases: [], note };
    pins.set(ms, event.releaseSha);
  }
  const releases = [...new Map(near.map(({ event, ms }) => [ms, { event, ms }])).values()]
    .sort((a, b) => b.ms - a.ms || (a.event.releaseSha < b.event.releaseSha ? -1 : 1))
    .map(({ event, ms }) => ({ releaseSha: event.releaseSha, at: event.at, minutesBefore: Math.max(0, Math.round((from - ms) / 60_000)), position: ms <= from ? 'before' as const : 'during' as const }));
  return { incident: incident.id, state: releases.length ? 'near' : complete && scoped.every((event) => event.verified) ? 'none-near' : 'unknown', releases, note };
}
