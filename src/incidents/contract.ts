/** Public contract of incidents (#29): what the engine derives from observations. Consumers import types from here only. */
import type { CommitSha, Digest } from '../mirror/index.ts';
import type { Diagnosis } from '../diagnosis/index.ts';
import type { ResourceEnvironment, ResourceKind, ResourceObservation, ResourceSignal, VerifiedRelease } from './resource.ts';
import type { Environment, Measure, ObservationKind, ObservationSource, ObservedStage, ObservedStatus, Reason, SignalGap } from './observation.ts';

export const INCIDENT_SCHEMA = 'axal.incident/2' as const;
export const NOTIFICATION_SCHEMA = 'axal.incident-notification/2' as const;

/** Never contains a customer, a person or a customer's host. A record outside it is refused. */
export interface IncidentScope { repository: string; services: Record<string, { hosts: string[] }>; /** Resources that the owner approved. None by default. */ resources?: ResourceSubject[] }

/** What an incident is about. A release and a resource are never joined into one incident. */
export interface ReleaseSubject { kind: 'release'; repository: string; service: string; environment: Environment; releaseSha: CommitSha }
export interface ResourceSubject { kind: 'resource'; project: string; account: string; resource: string; resourceKind: ResourceKind; environment: ResourceEnvironment }
export type IncidentSubject = ReleaseSubject | ResourceSubject;

export type IncidentState =
  | 'open' // a problem has no accepted proof of recovery
  | 'acknowledged' // as open or unknown, and a person has taken every part of it
  | 'recovered' // every problem has accepted proof of recovery
  | 'unknown'; // no open problem is proven, and a needed signal is missing or about another version

/** The part of an incident that fails and recovers by itself: the same work, at one stage, on one host. */
export interface Track {
  id: string;
  stage: ObservedStage;
  kind: ObservationKind;
  host: string | null;
  work: Digest | null;
  metric: Measure['metric'] | null;
  state: 'open' | 'recovered' | 'unknown';
  /** When the present problem or doubt began. */
  since: string;
  /** The first problem ever seen on this track. A later one never replaces it. */
  original: Evidence | null;
  /** The problem that opened the current or last episode. */
  episodeStart: Evidence | null;
  episodes: number;
  recoveredBy: Evidence | null;
  /** Results that look like a recovery or a failure and were not accepted as one. */
  notCounted: { why: NotCounted; evidence: Evidence }[];
}
export type NotCounted =
  | 'other-version' // the host served another commit
  | 'version-not-reported' // a pass that does not say which commit answered
  | 'started-before-the-problem'
  | 'start-not-reported'
  | 'earlier-attempt'
  | 'contradicts-the-same-attempt'
  | 'partial-read';

/** A pointer to one observation. */
export interface Evidence {
  id: string;
  at: string;
  stage: ObservedStage;
  kind: ObservationKind;
  status: ObservedStatus;
  reason: Reason | null;
  host: string | null;
  servedSha: CommitSha | null;
  runId: number | null;
  attempt: number | null;
  jobId: number | null;
  source: ObservationSource;
  gap: SignalGap | null;
  digest: Digest;
}

/** One run, attempt and stage. Each duration is separate, and null when it was not observed. */
export interface Phase {
  runId: number | null;
  attempt: number | null;
  stage: ObservedStage;
  host: string | null;
  work: Digest | null;
  queueMs: number | null;
  executionMs: number | null;
  verificationMs: number | null;
  rollbackMs: number | null;
  outcome: ObservedStatus;
}

/** Why a normal reading of a resource did not end its problem. */
export type ReadingNotCounted =
  | 'overlapping-window' // its window began before the last bad window ended
  | 'other-rule' // judged by another rule or policy version than the last problem
  | 'shared-measurement' // measured for a whole account, while the problem was measured on the resource
  | 'stale-reading'; // already out of date when it was received
export interface ResourceEvidence {
  id: string;
  /** End of the window. */
  at: string;
  windowFrom: string;
  signal: ResourceSignal;
  comparison: ResourceObservation['comparison'];
  status: ResourceObservation['status'];
  value: number | null;
  lowerBound: number | null;
  threshold: number | null;
  source: ResourceObservation['source'];
  gap: ResourceObservation['gap'];
  digest: Digest;
}
/** One signal of the resource, under one kind of comparison. */
export interface ResourceTrack {
  id: string;
  signal: ResourceSignal;
  comparison: ResourceObservation['comparison'];
  state: 'open' | 'recovered' | 'unknown';
  since: string;
  original: ResourceEvidence | null;
  episodeStart: ResourceEvidence | null;
  episodes: number;
  recoveredBy: ResourceEvidence | null;
  notCounted: { why: ReadingNotCounted; evidence: ResourceEvidence }[];
}

export type Uncertainty = NotCounted | ReadingNotCounted | 'signal-lost' | 'later-pass-on-the-same-commit' | 'cancelled-work-proves-nothing' | 'a-later-release-was-verified';
export type OwnerAction =
  | 'read-the-failed-job' | 'check-runner-capacity' | 'compare-the-migration-ledger' | 'read-the-publish-receipt' | 'read-the-version-of-each-host'
  | 'read-the-resource-metrics' | 'compare-spend-with-the-budget' | 'read-the-admission-decision' | 'read-the-service-health' | 'read-the-rollback-receipt' | 'restore-the-missing-signal' | 'none';

interface IncidentCore<Subject, OneTrack, OneEvidence> {
  schemaVersion: typeof INCIDENT_SCHEMA;
  id: string;
  subject: Subject;
  state: IncidentState;
  /** The first problem in event time. It says what was seen first, and does not claim to be the cause of the rest. */
  original: OneEvidence | null;
  tracks: OneTrack[];
  uncertainty: Uncertainty[];
  owner: Diagnosis['owner'];
  ownerAction: OwnerAction;
  firstSeenAt: string;
  lastSeenAt: string;
  acknowledgedBy: string[];
  /** Digest of the evidence that decides the state. Equal evidence gives an equal digest in any order. */
  evidenceDigest: Digest;
}
export interface ReleaseIncident extends IncidentCore<ReleaseSubject, Track, Evidence> {
  phases: Phase[];
  /** `reported` is a finished rollback. `confirmed` means that every affected host then served the restored release. Neither is a recovery. */
  rollback: 'none' | 'failed' | 'reported' | 'confirmed';
  hosts: string[];
}
export interface ResourceIncident extends IncidentCore<ResourceSubject, ResourceTrack, ResourceEvidence> {
  /** The release that had all traffic in every bad window, when each reading proves the same one. Otherwise null: nothing is guessed. */
  release: VerifiedRelease | null;
}
export type Incident = ReleaseIncident | ResourceIncident;
export const isReleaseIncident = (incident: Incident): incident is ReleaseIncident => incident.subject.kind === 'release';

export type NotificationKind = 'opened' | 'updated' | 'acknowledged' | 'reopened' | 'recovered' | 'unknown';
export interface IncidentNotification {
  schemaVersion: typeof NOTIFICATION_SCHEMA;
  /** The receiver may drop a second message with the same key. */
  key: string;
  incidentId: string;
  kind: NotificationKind;
  state: IncidentState;
  subject: IncidentSubject;
  /** Empty for a resource. */
  hosts: string[];
  original: Pick<Evidence, 'stage' | 'kind' | 'status' | 'reason' | 'at'> | Pick<ResourceEvidence, 'signal' | 'comparison' | 'status' | 'at'> | null;
  openTracks: number;
  unknownTracks: number;
  uncertainty: Uncertainty[];
  owner: Incident['owner'];
  ownerAction: OwnerAction;
}
