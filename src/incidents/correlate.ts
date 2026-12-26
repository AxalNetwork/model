/**
 * One incident from the set of observations about one release of one service.
 * This is a pure function of that set, so late, repeated and reordered
 * messages end in the same state.
 */
import { deriveId, digestOf } from '#shared';
import type { CommitSha } from '../mirror/index.ts';
import { INCIDENT_SCHEMA, type Evidence, type IncidentState, type NotCounted, type OwnerAction, type Phase, type ReleaseIncident, type Track, type Uncertainty } from './contract.ts';
import { isProblem, STAGES, type Environment, type OperationalObservation } from './observation.ts';

export interface Known { id: string; o: OperationalObservation }
/** A person took these tracks, each with the problem that began at `since`. A later problem on the same track is not covered. */
export interface Acknowledgement { incidentId: string; tracks: { id: string; since: string }[]; actor: string; at: string }

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const inTime = (a: Known, b: Known): number => byText(a.o.observedAt, b.o.observedAt) || STAGES.indexOf(a.o.stage) - STAGES.indexOf(b.o.stage) || byText(a.id, b.id);
export const incidentIdOf = (o: Pick<OperationalObservation, 'repository' | 'service' | 'environment' | 'releaseSha'>): string => deriveId('inc', o.repository, o.service, o.environment, o.releaseSha);
const trackIdOf = (o: OperationalObservation): string => deriveId('trk', o.stage, o.kind, o.host, o.work, o.measure?.metric ?? null);

export const evidenceOf = ({ id, o }: Known): Evidence => ({
  id, at: o.observedAt, stage: o.stage, kind: o.kind, status: o.status, reason: o.reason, host: o.host, servedSha: o.servedSha,
  runId: o.runId, attempt: o.attempt, jobId: o.jobId, source: o.source, gap: o.gap, digest: o.evidenceDigest,
});

const aboutOtherVersion = (o: OperationalObservation): boolean => o.kind === 'verification' && o.stage !== 'version' && o.servedSha !== null && o.servedSha !== o.releaseSha;

/** Why a pass is no proof for this track whatever failed before, or null. */
function unusable(o: OperationalObservation): NotCounted | null {
  if (o.completeness === 'partial') return 'partial-read';
  if (o.kind !== 'verification') return null;
  return o.servedSha === null ? 'version-not-reported' : o.servedSha !== o.releaseSha ? 'other-version' : null;
}
type Objection = NotCounted | 'other-runs-still-wait' | null;
/** The problems of a track up to one moment. Says why a usable pass does not end them, or null when it ends them all. */
class Problems {
  private latest = '';
  private readonly attempts = new Map<number, number>();
  private readonly exact = new Set<string>();
  add({ o }: Known): void {
    if (o.observedAt > this.latest) this.latest = o.observedAt;
    if (o.runId === null) return;
    this.attempts.set(o.runId, Math.max(this.attempts.get(o.runId) ?? 0, o.attempt!));
    this.exact.add(`${o.runId}/${o.attempt}`);
  }
  objection(pass: OperationalObservation): Objection {
    if (pass.runId !== null && pass.attempt! < (this.attempts.get(pass.runId) ?? 0)) return 'earlier-attempt';
    if (this.exact.has(`${pass.runId}/${pass.attempt}`)) return 'contradicts-the-same-attempt';
    if (pass.startedAt === null) return 'start-not-reported';
    return pass.startedAt > this.latest ? null : 'started-before-the-problem';
  }
}
/** Runs that waited too long. Each ends when it gets its runner, or when a wait that began after it does. */
class Delays {
  private readonly waiting = new Map<string, OperationalObservation>();
  add({ id, o }: Known): void { this.waiting.set(id, o); }
  objection(pass: OperationalObservation): Objection {
    let ended = false;
    for (const [id, delay] of this.waiting) {
      const own = pass.runId !== null && pass.runId === delay.runId && pass.attempt! >= delay.attempt!;
      if (own || (pass.startedAt !== null && pass.startedAt > delay.observedAt)) { this.waiting.delete(id); ended = true; }
    }
    return this.waiting.size === 0 ? null : ended ? 'other-runs-still-wait' : 'started-before-the-problem';
  }
}
const isDoubt = (o: OperationalObservation): boolean => o.status === 'unknown' || aboutOtherVersion(o) || (o.status === 'passed' && o.completeness === 'partial');

/** `events` is in time order. */
function trackOf(id: string, events: Known[]): Track | null {
  const { stage, kind, host, work, measure } = events[0]!.o;
  const notCounted: Track['notCounted'] = [];
  const problems: Known[] = [];
  const passes: Known[] = [];
  for (const known of events) {
    if (isProblem(known.o.status)) {
      if (aboutOtherVersion(known.o)) notCounted.push({ why: 'other-version', evidence: evidenceOf(known) }); else problems.push(known);
    } else if (known.o.status === 'passed') {
      const why = unusable(known.o);
      if (why) notCounted.push({ why, evidence: evidenceOf(known) }); else passes.push(known);
    }
  }
  const track = { id, stage, kind, host, work, metric: measure?.metric ?? null, notCounted };
  if (!problems.length) {
    const doubts = events.filter(({ o }) => isDoubt(o));
    const last = doubts.at(-1);
    if (!last) return null;
    const proof = passes.find(({ o }) => (o.kind === 'queue' ? o.observedAt >= last.o.observedAt : o.startedAt !== null && o.startedAt > last.o.observedAt)) ?? null;
    const before = passes.filter(({ o }) => o.observedAt < last.o.observedAt).at(-1)?.o.observedAt ?? '';
    const since = doubts.find(({ o }) => o.observedAt > before)!.o.observedAt;
    return { ...track, state: proof ? 'recovered' : 'unknown', since, original: null, episodeStart: null, episodes: 0, recoveredBy: proof && evidenceOf(proof) };
  }
  const seen = kind === 'queue' ? new Delays() : new Problems();
  let open = false;
  let start = problems[0]!;
  let recoveredBy: Known | null = null;
  let episodes = 0;
  // At the same instant the problem goes first, so a tie never recovers by its position.
  for (const known of [...problems, ...passes].sort((a, b) => byText(a.o.observedAt, b.o.observedAt) || Number(a.o.status === 'passed') - Number(b.o.status === 'passed') || byText(a.id, b.id))) {
    if (isProblem(known.o.status)) {
      seen.add(known);
      if (!open) { open = true; start = known; recoveredBy = null; episodes += 1; }
    } else if (open) {
      const why = seen.objection(known.o);
      if (why === null) { recoveredBy = known; open = false; } else if (why !== 'other-runs-still-wait') notCounted.push({ why, evidence: evidenceOf(known) });
    }
  }
  // After a recovery the track has no problem, so a later doubt counts as it does on a track that never failed.
  const doubts = open ? [] : events.filter((known) => isDoubt(known.o) && known.o.observedAt > recoveredBy!.o.observedAt);
  const last = doubts.at(-1);
  if (last) {
    const proof = passes.find(({ o }) => (o.kind === 'queue' ? o.observedAt >= last.o.observedAt : o.startedAt !== null && o.startedAt > last.o.observedAt));
    if (!proof) return { ...track, state: 'unknown', since: doubts[0]!.o.observedAt, original: evidenceOf(problems[0]!), episodeStart: null, episodes, recoveredBy: null };
  }
  return { ...track, state: open ? 'open' : 'recovered', since: start.o.observedAt, original: evidenceOf(problems[0]!), episodeStart: evidenceOf(start), episodes, recoveredBy: recoveredBy && evidenceOf(recoveredBy) };
}

function phasesOf(events: Known[]): Phase[] {
  const groups = new Map<string, OperationalObservation[]>();
  for (const { id, o } of events) {
    const key = o.runId === null ? id : JSON.stringify([o.runId, o.attempt, o.stage, o.host, o.work]);
    const group = groups.get(key);
    if (group) group.push(o); else groups.set(key, [o]);
  }
  return [...groups.values()].map((group) => {
    const { runId, attempt, stage, host, work } = group[0]!;
    const longest = (kind: OperationalObservation['kind']): number | null => group.reduce<number | null>((most, o) => (o.kind !== kind || o.startedAt === null ? most : Math.max(most ?? 0, Date.parse(o.observedAt) - Date.parse(o.startedAt))), null);
    const done = group.filter((o) => o.kind !== 'queue');
    // Leaving the queue says that the work started, and nothing about how it ended.
    const outcome = (done.find((o) => isProblem(o.status)) ?? done.at(-1))?.status ?? (group.some((o) => o.status === 'passed') ? 'running' : group.at(-1)!.status);
    return { runId, attempt, stage, host, work, queueMs: longest('queue'), executionMs: longest('execution'), verificationMs: longest('verification'), rollbackMs: longest('rollback'), outcome };
  });
}

function rollbackOf(events: Known[], affected: string[]): ReleaseIncident['rollback'] {
  const last = events.filter(({ o }) => o.kind === 'rollback' && (o.status === 'passed' || isProblem(o.status))).at(-1);
  if (!last) return 'none';
  if (last.o.status !== 'passed') return 'failed';
  const confirmed = affected.length > 0 && affected.every((host) => {
    const after = events.filter(({ o }) => o.kind === 'verification' && o.stage === 'version' && o.host === host && o.startedAt !== null && o.startedAt > last.o.observedAt).at(-1);
    return after?.o.servedSha === last.o.servedSha;
  });
  return confirmed ? 'confirmed' : 'reported';
}

const NEXT: Record<string, { action: OwnerAction; owner: ReleaseIncident['owner'] }> = {
  queue: { action: 'check-runner-capacity', owner: 'platform-operator' },
  build: { action: 'read-the-failed-job', owner: 'change-author' }, test: { action: 'read-the-failed-job', owner: 'change-author' }, security: { action: 'read-the-failed-job', owner: 'change-author' },
  admission: { action: 'read-the-admission-decision', owner: 'release-operator' }, migration: { action: 'compare-the-migration-ledger', owner: 'release-operator' },
  publish: { action: 'read-the-publish-receipt', owner: 'release-operator' }, version: { action: 'read-the-version-of-each-host', owner: 'release-operator' },
  smoke: { action: 'read-the-service-health', owner: 'release-operator' }, health: { action: 'read-the-service-health', owner: 'release-operator' }, rollback: { action: 'read-the-rollback-receipt', owner: 'release-operator' },
};
function ownerOf(track: Track | undefined): { action: OwnerAction; owner: ReleaseIncident['owner'] } {
  if (!track) return { action: 'none', owner: 'nobody-yet' };
  if (track.state === 'unknown') return { action: 'restore-the-missing-signal', owner: 'platform-operator' };
  const next = NEXT[track.kind === 'queue' ? 'queue' : track.stage]!;
  const reason = track.episodeStart?.reason;
  if (reason === 'red-main') return { ...next, owner: 'main-repair' };
  if (reason === 'runner-capacity' || reason === 'queue-delay') return NEXT['queue']!;
  return next;
}

/** The state of an incident of either kind, and who took it. */
export function stateOf(id: string, tracks: readonly Pick<Track, 'id' | 'state' | 'since'>[], acknowledgements: readonly Acknowledgement[]): { state: IncidentState; acknowledgedBy: string[] } {
  const live = tracks.filter((track) => track.state !== 'recovered');
  const covering = acknowledgements.filter((ack) => ack.incidentId === id);
  const taken = live.length > 0 && live.every((track) => covering.some((ack) => ack.tracks.some((entry) => entry.id === track.id && track.since <= entry.since)));
  const state: IncidentState = taken ? 'acknowledged' : live.some((track) => track.state === 'open') ? 'open' : live.length ? 'unknown' : 'recovered';
  const by = covering.filter((ack) => ack.tracks.some((entry) => live.some((track) => track.id === entry.id))).map((ack) => ack.actor);
  return { state, acknowledgedBy: taken ? [...new Set(by)].sort() : [] };
}

/** Null when nothing in the set is a problem or a doubt. `laterVerified` says whether another release passed its version check on a host after a time. */
export function correlate(set: Known[], acknowledgements: Acknowledgement[], laterVerified: (host: string, after: string) => boolean): ReleaseIncident | null {
  const events = [...set].sort(inTime);
  const groups = new Map<string, Known[]>();
  for (const known of events) { const id = trackIdOf(known.o); const list = groups.get(id); if (list) list.push(known); else groups.set(id, [known]); }
  const tracks = [...groups].map(([id, list]) => trackOf(id, list)).filter((track): track is Track => track !== null)
    .sort((a, b) => Number(a.original === null) - Number(b.original === null) || byText(a.since, b.since) || STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || byText(a.id, b.id));
  if (!tracks.length) return null;
  const { repository, service, environment, releaseSha } = events[0]!.o as { repository: string; service: string; environment: Environment; releaseSha: CommitSha };
  const id = incidentIdOf(events[0]!.o);

  const open = tracks.filter((track) => track.state === 'open');
  const unknown = tracks.filter((track) => track.state === 'unknown');
  const live = [...open, ...unknown];
  const { state, acknowledgedBy } = stateOf(id, tracks, acknowledgements);

  const originals = new Set(tracks.map((track) => track.original?.id));
  const original = events.find((known) => originals.has(known.id));
  const uncertainty = new Set<Uncertainty>(tracks.flatMap((track) => track.notCounted.map((entry) => entry.why)));
  if (events.some(({ o }) => o.status === 'unknown')) uncertainty.add('signal-lost');
  if (events.some(({ o }) => o.status === 'cancelled')) uncertainty.add('cancelled-work-proves-nothing');
  if (tracks.some((track) => track.state === 'recovered' && track.kind === 'execution' && track.original)) uncertainty.add('later-pass-on-the-same-commit');
  if (live.some((track) => track.host !== null && laterVerified(track.host, track.since))) uncertainty.add('a-later-release-was-verified');
  const affected = [...new Set(tracks.map((track) => track.host).filter((host): host is string => host !== null))].sort();
  const next = ownerOf(live[0]);
  return {
    schemaVersion: INCIDENT_SCHEMA, id, subject: { kind: 'release', repository, service, environment, releaseSha }, state,
    original: original ? evidenceOf(original) : null, tracks, phases: phasesOf(events), rollback: rollbackOf(events, affected), hosts: affected,
    uncertainty: [...uncertainty].sort(), owner: next.owner, ownerAction: next.action,
    firstSeenAt: events[0]!.o.observedAt, lastSeenAt: events.at(-1)!.o.observedAt,
    acknowledgedBy,
    evidenceDigest: digestOf([state, tracks.map((track) => [track.id, track.state, track.episodes, track.since, track.original?.id ?? null, track.episodeStart?.id ?? null, track.recoveredBy?.id ?? null])]),
  };
}
