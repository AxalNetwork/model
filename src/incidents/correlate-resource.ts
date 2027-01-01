/**
 * One incident from the set of readings of one resource. Like `correlate.ts` it is a pure function of that
 * set, so late, repeated and reordered readings end in the same state. It reads no clock: a reading speaks
 * for its own window, and silence after it is never a recovery.
 */
import { deriveId, digestOf } from '#shared';
import { INCIDENT_SCHEMA, type OwnerAction, type ReadingNotCounted, type ResourceEvidence, type ResourceIncident, type ResourceTrack, type Uncertainty } from './contract.ts';
import { stateOf, type Acknowledgement } from './correlate.ts';
import type { ResourceObservation, ResourceSignal } from './resource.ts';

export interface KnownReading { id: string; o: ResourceObservation }

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** By the end of the window. In a tie the problem comes first, so its position never makes a recovery. */
const inTime = (a: KnownReading, b: KnownReading): number => byText(a.o.windowTo, b.o.windowTo) || Number(a.o.status === 'normal') - Number(b.o.status === 'normal') || byText(a.o.windowFrom, b.o.windowFrom) || byText(a.id, b.id);
export const resourceIncidentIdOf = (o: Pick<ResourceObservation, 'project' | 'account' | 'resourceKind' | 'resource' | 'environment'>): string =>
  deriveId('inc', 'resource', o.project, o.account, o.resourceKind, o.resource, o.environment);

const evidenceOf = ({ id, o }: KnownReading): ResourceEvidence => ({
  id, at: o.windowTo, windowFrom: o.windowFrom, signal: o.signal, comparison: o.comparison, status: o.status, value: o.value, lowerBound: o.lowerBound, threshold: o.threshold, source: o.source, gap: o.gap, digest: o.evidenceDigest,
});

/** Why a normal reading does not end the problems so far, or null when it does. `last` is the newest problem, `until` the latest end of any. */
function objection(pass: ResourceObservation, last: ResourceObservation, until: string): ReadingNotCounted | null {
  if (pass.receivedAt >= pass.staleAt) return 'stale-reading';
  if (pass.ruleDigest !== last.ruleDigest || (pass.comparison === 'limit' && pass.threshold !== last.threshold)) return 'other-rule';
  if (pass.attribution === 'shared' && last.attribution === 'direct') return 'shared-measurement';
  return pass.windowFrom >= until ? null : 'overlapping-window';
}
/** A doubt ends with a good reading of the same time or of a later one. */
const settles = (pass: ResourceObservation, doubt: ResourceObservation): boolean =>
  pass.receivedAt < pass.staleAt && pass.ruleDigest === doubt.ruleDigest && (doubt.threshold === null || pass.comparison !== 'limit' || pass.threshold === doubt.threshold) &&
  (pass.attribution === 'direct' || doubt.attribution === 'shared') &&
  (pass.windowFrom >= doubt.windowTo || (pass.windowFrom <= doubt.windowFrom && pass.windowTo >= doubt.windowTo));

/** `events` is in time order. */
function trackOf(id: string, events: KnownReading[]): ResourceTrack | null {
  const { signal, comparison } = events[0]!.o;
  const notCounted: ResourceTrack['notCounted'] = [];
  let original: KnownReading | null = null;
  let start: KnownReading | null = null;
  let last: ResourceObservation | null = null;
  let until = '';
  let open = false;
  let episodes = 0;
  let recoveredBy: KnownReading | null = null;
  for (const known of events) {
    if (known.o.status === 'anomaly') {
      original ??= known;
      if (!open) { open = true; start = known; recoveredBy = null; episodes += 1; }
      last = known.o;
      if (known.o.windowTo > until) until = known.o.windowTo;
    } else if (known.o.status === 'normal' && open) {
      const why = objection(known.o, last!, until);
      if (why === null) { open = false; recoveredBy = known; } else notCounted.push({ why, evidence: evidenceOf(known) });
    }
  }
  const track = { id, signal, comparison, original: original && evidenceOf(original), episodes, notCounted };
  if (open) return { ...track, state: 'open', since: start!.o.windowTo, episodeStart: evidenceOf(start!), recoveredBy: null };
  // Nothing is open, so a missing reading counts unless a good one covers its time or follows it.
  const passes = events.filter(({ o }) => o.status === 'normal');
  const doubts = events.filter(({ o }) => o.status === 'unknown' && o.windowTo > (recoveredBy?.o.windowTo ?? ''));
  const unsettled = doubts.filter((doubt) => !passes.some((pass) => settles(pass.o, doubt.o)));
  if (unsettled.length) return { ...track, state: 'unknown', since: unsettled[0]!.o.windowTo, episodeStart: null, recoveredBy: null };
  if (recoveredBy) return { ...track, state: 'recovered', since: start!.o.windowTo, episodeStart: evidenceOf(start!), recoveredBy: evidenceOf(recoveredBy) };
  if (!doubts.length) return null;
  return { ...track, state: 'recovered', since: doubts[0]!.o.windowTo, episodeStart: null, recoveredBy: evidenceOf(passes.find((pass) => settles(pass.o, doubts.at(-1)!.o))!) };
}

const COSTS: readonly ResourceSignal[] = ['ai-cost-usd-micros', 'billed-cost-usd-micros'];
function nextOf(track: ResourceTrack | undefined): { owner: ResourceIncident['owner']; action: OwnerAction } {
  if (!track) return { owner: 'nobody-yet', action: 'none' };
  if (track.state === 'unknown') return { owner: 'platform-operator', action: 'restore-the-missing-signal' };
  if (track.signal === 'build-failures') return { owner: 'change-author', action: 'read-the-failed-job' };
  return { owner: 'platform-operator', action: COSTS.includes(track.signal) ? 'compare-spend-with-the-budget' : 'read-the-resource-metrics' };
}

/** Null when no reading in the set is a problem or a doubt. */
export function correlateResource(set: KnownReading[], acknowledgements: readonly Acknowledgement[]): ResourceIncident | null {
  const events = [...set].sort(inTime);
  const groups = new Map<string, KnownReading[]>();
  for (const known of events) {
    const id = deriveId('trk', 'resource', known.o.signal, known.o.comparison);
    const list = groups.get(id);
    if (list) list.push(known); else groups.set(id, [known]);
  }
  const tracks = [...groups].map(([id, list]) => trackOf(id, list)).filter((track): track is ResourceTrack => track !== null)
    .sort((a, b) => Number(a.original === null) - Number(b.original === null) || byText(a.since, b.since) || byText(a.id, b.id));
  if (!tracks.length) return null;
  const { project, account, resource, resourceKind, environment } = events[0]!.o;
  const id = resourceIncidentIdOf(events[0]!.o);
  const { state, acknowledgedBy } = stateOf(id, tracks, acknowledgements);
  const first = events.find((known) => tracks.some((track) => track.original?.id === known.id));
  const uncertainty = new Set<Uncertainty>(tracks.flatMap((track) => track.notCounted.map((entry) => entry.why)));
  if (events.some(({ o }) => o.status === 'unknown')) uncertainty.add('signal-lost');
  const bad = events.filter(({ o }) => o.status === 'anomaly').map(({ o }) => o.release);
  const release = bad[0] && bad.every((link) => link?.releaseSha === bad[0]!.releaseSha) ? bad[0] : null;
  const next = nextOf(tracks.find((track) => track.state === 'open') ?? tracks.find((track) => track.state === 'unknown'));
  return {
    schemaVersion: INCIDENT_SCHEMA, id, subject: { kind: 'resource', project, account, resource, resourceKind, environment }, state,
    original: first ? evidenceOf(first) : null, tracks, release, uncertainty: [...uncertainty].sort(), owner: next.owner, ownerAction: next.action,
    firstSeenAt: events[0]!.o.windowTo, lastSeenAt: events.at(-1)!.o.windowTo, acknowledgedBy,
    evidenceDigest: digestOf([state, tracks.map((track) => [track.id, track.state, track.episodes, track.since, track.original?.id ?? null, track.episodeStart?.id ?? null, track.recoveredBy?.id ?? null])]),
  };
}
