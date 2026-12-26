/**
 * Holds the observations of one repository and its approved resources, and answers with incidents of both kinds.
 *
 * The store is a set, so a repeated message changes nothing. Nothing leaves it
 * silently: a refused record is counted by code, and a record that does not
 * fit is handed back to the caller as `deferred`.
 */
import { AxalError, canonicalize, digestOf, isUtc, nowUtc, type Clock } from '#shared';
import { isReleaseIncident, type Incident, type IncidentScope, type IncidentState, type ReleaseIncident, type ResourceIncident } from './contract.ts';
import { correlate, incidentIdOf, type Acknowledgement, type Known } from './correlate.ts';
import { correlateResource, resourceIncidentIdOf } from './correlate-resource.ts';
import { admitObservation, joinCopies, observationId, type ObservationCode, type OperationalObservation } from './observation.ts';
import { admitResourceObservation, joinResourceCopies, RESOURCE_OBSERVATION_SCHEMA, resourceObservationId, type ResourceObservation } from './resource.ts';

type Observation = OperationalObservation | ResourceObservation;
const isResource = (o: Observation): o is ResourceObservation => o.schemaVersion === RESOURCE_OBSERVATION_SCHEMA;
/** One resource, however it is granted: an alias belongs to one project and one environment. */
const placeOf = (r: Pick<ResourceObservation, 'account' | 'resourceKind' | 'resource'>): string => JSON.stringify([r.account, r.resourceKind, r.resource]);

export const CHECKPOINT_SCHEMA = 'axal.incident-checkpoint/1' as const;
/** A source clock may run this far ahead. A later date would block or fake a recovery. */
export const MAX_SKEW_MS = 5 * 60_000;

/** Every change of state that evidence or a person can cause. There is no way back to "no incident". */
export const TRANSITIONS: Readonly<Record<IncidentState | 'none', readonly IncidentState[]>> = {
  none: ['open', 'unknown', 'recovered'], // recovered: the problem and its proof arrived together
  open: ['acknowledged', 'recovered', 'unknown'],
  acknowledged: ['open', 'recovered', 'unknown'],
  unknown: ['open', 'acknowledged', 'recovered'],
  recovered: ['open', 'unknown'],
};

export interface EngineOptions { scope: IncidentScope; clock: Clock; maxBatch?: number; maxObservations?: number }
export interface IngestReport {
  accepted: number;
  duplicates: number;
  refused: { index: number; code: ObservationCode }[];
  /** Number of records at the end of the input that were not looked at. Send them again: nothing was lost. */
  deferred: number;
  changed: string[];
}
export interface EngineStats { observations: number; incidents: number; duplicates: number; refused: Partial<Record<ObservationCode, number>>; maxLagMs: number }
interface Checkpoint { schemaVersion: typeof CHECKPOINT_SCHEMA; repository: string; observations: Observation[]; acknowledgements: Acknowledgement[]; digest: string }

const subjectIdOf = (o: Observation): string => (isResource(o) ? resourceIncidentIdOf(o) : incidentIdOf(o));

export class IncidentEngine {
  readonly #scope: IncidentScope;
  readonly #clock: Clock;
  readonly #maxBatch: number;
  readonly #maxObservations: number;
  readonly #resources = new Map<string, { project: string; environment: string }>();
  /** An incident id is made from its subject, so one set never mixes the two kinds. */
  readonly #known = new Map<string, Map<string, Observation>>();
  readonly #acks = new Map<string, Acknowledgement>();
  readonly #derived = new Map<string, Incident | null>();
  /** Version checks that passed: service, environment and host, then release, then the latest start. */
  readonly #verified = new Map<string, Map<string, string>>();
  #size = 0;
  #duplicates = 0;
  #maxLagMs = 0;
  readonly #refused: Partial<Record<ObservationCode, number>> = {};

  constructor(options: EngineOptions) {
    this.#scope = options.scope;
    this.#clock = options.clock;
    this.#maxBatch = options.maxBatch ?? 500;
    this.#maxObservations = options.maxObservations ?? 50_000;
    for (const grant of options.scope.resources ?? []) {
      if (this.#resources.has(placeOf(grant))) throw new AxalError('INCIDENT_SCOPE_INVALID', 'a resource is granted twice, so its incidents could be split or counted twice');
      this.#resources.set(placeOf(grant), { project: grant.project, environment: grant.environment });
    }
  }

  #admit(value: unknown, live: boolean): { observation: Observation } | { code: ObservationCode } {
    if ((value as Partial<Observation> | null)?.schemaVersion === RESOURCE_OBSERVATION_SCHEMA) return this.#admitResource(value, live);
    const result = admitObservation(value);
    if (!result.ok) return { code: result.issues[0]!.code };
    const o = result.observation;
    const service = Object.hasOwn(this.#scope.services, o.service) ? this.#scope.services[o.service] : undefined;
    if (o.repository !== this.#scope.repository || !service || (o.host !== null && !service.hosts.includes(o.host))) return { code: 'OBSERVATION_OUT_OF_SCOPE' };
    const now = this.#clock.nowMs();
    if (live && (Date.parse(o.receivedAt) > now + MAX_SKEW_MS || Date.parse(o.observedAt) > now + MAX_SKEW_MS)) return { code: 'OBSERVATION_FROM_THE_FUTURE' };
    return { observation: o };
  }

  #admitResource(value: unknown, live: boolean): { observation: Observation } | { code: ObservationCode } {
    const result = admitResourceObservation(value);
    if (!result.ok) return { code: result.issues[0]!.code };
    const o = result.observation;
    const grant = this.#resources.get(placeOf(o));
    if (grant?.project !== o.project || grant.environment !== o.environment || (o.release && o.release.repository !== this.#scope.repository)) return { code: 'OBSERVATION_OUT_OF_SCOPE' };
    if (live && Date.parse(o.receivedAt) > this.#clock.nowMs() + MAX_SKEW_MS) return { code: 'OBSERVATION_FROM_THE_FUTURE' };
    return { observation: o };
  }

  #store(o: Observation): 'new' | 'joined' | 'same' {
    const incident = subjectIdOf(o);
    const set = this.#known.get(incident) ?? new Map<string, Observation>();
    this.#known.set(incident, set);
    const id = isResource(o) ? resourceObservationId(o) : observationId(o);
    const before = set.get(id);
    const after = !before ? o : isResource(o) ? joinResourceCopies(before as ResourceObservation, o) : joinCopies(before as OperationalObservation, o);
    set.set(id, after);
    if (!before) this.#size += 1;
    const changed = !before || canonicalize(before) !== canonicalize(after);
    if (changed) this.#derived.delete(incident);
    if (changed && !isResource(o) && o.kind === 'verification' && o.stage === 'version' && o.status === 'passed' && o.completeness === 'complete' && o.startedAt !== null) this.#verify(o, o.startedAt);
    return !before ? 'new' : changed ? 'joined' : 'same';
  }
  #verify(o: OperationalObservation, startedAt: string): void {
    const place = JSON.stringify([o.service, o.environment, o.host]);
    const releases = this.#verified.get(place) ?? new Map<string, string>();
    this.#verified.set(place, releases);
    if (startedAt <= (releases.get(o.releaseSha) ?? '')) return;
    releases.set(o.releaseSha, startedAt);
    // An older incident on this host may now say that a later release was verified.
    for (const [id, incident] of this.#derived) if (incident && isReleaseIncident(incident) && incident.subject.service === o.service && incident.subject.environment === o.environment && incident.subject.releaseSha !== o.releaseSha) this.#derived.delete(id);
  }

  /** Reads at most `maxBatch` records. The rest is `deferred`. */
  ingest(values: readonly unknown[]): IngestReport {
    const report: IngestReport = { accepted: 0, duplicates: 0, refused: [], deferred: 0, changed: [] };
    const changed = new Set<string>();
    let index = 0;
    for (; index < Math.min(values.length, this.#maxBatch) && this.#size < this.#maxObservations; index += 1) {
      const result = this.#admit(values[index], true);
      if ('code' in result) {
        report.refused.push({ index, code: result.code });
        this.#refused[result.code] = (this.#refused[result.code] ?? 0) + 1;
        continue;
      }
      const { observation } = result;
      const stored = this.#store(observation);
      if (stored === 'new') report.accepted += 1; else { report.duplicates += 1; this.#duplicates += 1; }
      if (stored !== 'same') changed.add(subjectIdOf(observation));
      this.#maxLagMs = Math.max(this.#maxLagMs, Date.parse(observation.receivedAt) - Date.parse(isResource(observation) ? observation.windowTo : observation.observedAt));
    }
    report.deferred = values.length - index;
    report.changed = [...changed].sort();
    return report;
  }

  incident(id: string): Incident | null {
    const known = this.#known.get(id);
    if (!known) return null;
    const cached = this.#derived.get(id);
    if (cached !== undefined) return cached && structuredClone(cached);
    const readings = [...known].flatMap(([observation, o]) => (isResource(o) ? [{ id: observation, o }] : []));
    if (readings.length) {
      const incident = correlateResource(readings, [...this.#acks.values()]);
      this.#derived.set(id, incident);
      return incident && structuredClone(incident);
    }
    const set: Known[] = [...known].flatMap(([observation, o]) => (isResource(o) ? [] : [{ id: observation, o }]));
    const { service, environment, releaseSha } = set[0]!.o;
    const incident = correlate(set, [...this.#acks.values()], (host, after) =>
      [...(this.#verified.get(JSON.stringify([service, environment, host])) ?? [])].some(([release, at]) => release !== releaseSha && at > after));
    this.#derived.set(id, incident);
    return incident && structuredClone(incident);
  }
  incidents(): Incident[] {
    return [...this.#known.keys()].sort().map((id) => this.incident(id)).filter((incident): incident is Incident => incident !== null);
  }

  releases(): ReleaseIncident[] { return this.incidents().filter(isReleaseIncident); }
  resources(): ResourceIncident[] { return this.incidents().filter((incident): incident is ResourceIncident => !isReleaseIncident(incident)); }

  /** A person takes what is open or unknown now. It resolves nothing, and a new problem is not covered by it. */
  acknowledge(incidentId: string, actor: string): Incident {
    if (!/^human:[a-z0-9][a-z0-9._-]{0,79}$/.test(actor)) throw new AxalError('INCIDENT_ACTOR_INVALID', 'only a person can acknowledge an incident');
    const incident = this.incident(incidentId);
    if (!incident) throw new AxalError('INCIDENT_UNKNOWN', 'there is no such incident');
    if (incident.state === 'recovered') throw new AxalError('INCIDENT_TRANSITION_REFUSED', 'a recovered incident cannot be acknowledged');
    if (incident.state === 'acknowledged' && incident.acknowledgedBy.includes(actor)) return incident;
    const tracks = incident.tracks.filter((track) => track.state !== 'recovered').map(({ id, since }) => ({ id, since })).sort((a, b) => (a.id < b.id ? -1 : 1));
    this.#keep({ incidentId, tracks, actor, at: nowUtc(this.#clock) });
    return this.incident(incidentId)!;
  }
  #keep(ack: Acknowledgement): void { this.#acks.set(digestOf(ack), ack); this.#derived.delete(ack.incidentId); }

  stats(): EngineStats { return { observations: this.#size, incidents: this.incidents().length, duplicates: this.#duplicates, refused: { ...this.#refused }, maxLagMs: this.#maxLagMs }; }

  checkpoint(): string {
    const body = {
      schemaVersion: CHECKPOINT_SCHEMA, repository: this.#scope.repository,
      observations: [...this.#known.values()].flatMap((set) => [...set]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, o]) => o),
      acknowledgements: [...this.#acks].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, ack]) => ack),
    };
    return canonicalize({ ...body, digest: digestOf(body) });
  }
  /** Checks every record again. An older checkpoint is safe: replay what came after it, in any order. */
  static restore(text: string, options: EngineOptions): IncidentEngine {
    const refuse = (why: string): never => { throw new AxalError('CHECKPOINT_INVALID', why); };
    let state: Checkpoint;
    try { state = JSON.parse(text) as Checkpoint; } catch { return refuse('the checkpoint is not JSON'); }
    if (state?.schemaVersion !== CHECKPOINT_SCHEMA || state.repository !== options.scope.repository) refuse('the checkpoint has another schema or repository');
    const { digest, ...body } = state;
    if (digest !== digestOf(body) || !Array.isArray(state.observations) || !Array.isArray(state.acknowledgements)) refuse('the checkpoint was changed');
    const engine = new IncidentEngine(options);
    for (const value of state.observations) {
      const result = engine.#admit(value, false);
      if ('code' in result) return refuse(`the checkpoint holds a refused observation: ${result.code}`);
      engine.#store(result.observation);
    }
    for (const { incidentId, tracks, actor, at, ...rest } of state.acknowledgements) {
      if (Object.keys(rest).length || !/^inc_[0-9a-f]{32}$/.test(incidentId) || !/^human:[a-z0-9][a-z0-9._-]{0,79}$/.test(actor) || !isUtc(at) || !Array.isArray(tracks) || !tracks.every((track) => Object.keys(track).length === 2 && /^trk_[0-9a-f]{32}$/.test(track.id) && isUtc(track.since))) return refuse('the checkpoint holds an invalid acknowledgement');
      engine.#keep({ incidentId, tracks, actor, at });
    }
    return engine;
  }
}
