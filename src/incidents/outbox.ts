/**
 * Offline rehearsal of engineering notifications.
 *
 * There is one sink, in memory. No option names a channel, an address or a
 * credential, and any other sink is refused. The outbox keeps the discipline
 * of the StudioOS design (D5664, D5665): metadata only, one stable key for each
 * message, and a send whose result is not known is never repeated blindly.
 */
import { AxalError, canonicalize, deriveId, digestOf, scanValue } from '#shared';
import { isReleaseIncident, NOTIFICATION_SCHEMA, type Incident, type IncidentNotification, type NotificationKind } from './contract.ts';

export const OUTBOX_SCHEMA = 'axal.incident-outbox/2' as const;
export const MAX_ATTEMPTS = 3;

/** `lost-before`: the message never arrived. `lost-after`: it arrived and the answer did not. The sender cannot tell them apart. */
export type SinkFault = 'refused' | 'lost-before' | 'lost-after';
export class MemorySink {
  readonly #messages: IncidentNotification[] = [];
  readonly #keys = new Set<string>();
  readonly #fault: (attempt: number) => SinkFault | null;
  #attempts = 0;
  constructor(fault: (attempt: number) => SinkFault | null = () => null) { this.#fault = fault; }
  /** Throws when the answer is lost. */
  deliver(message: IncidentNotification): 'accepted' | 'refused' {
    this.#attempts += 1;
    const fault = this.#fault(this.#attempts);
    if (fault === 'refused') return 'refused';
    if (fault === 'lost-before') throw new AxalError('SINK_ANSWER_LOST', 'no answer from the sink', { retryable: true });
    this.#messages.push(structuredClone(message));
    this.#keys.add(message.key);
    if (fault === 'lost-after') throw new AxalError('SINK_ANSWER_LOST', 'no answer from the sink', { retryable: true });
    return 'accepted';
  }
  has(key: string): boolean { return this.#keys.has(key); }
  get messages(): IncidentNotification[] { return structuredClone(this.#messages); }
  get attempts(): number { return this.#attempts; }
}

export type DeliveryState = 'pending' | 'sending' | 'delivered' | 'delivery-unknown' | 'failed' | 'superseded';
export interface Delivery { message: IncidentNotification; stateKey: string; state: DeliveryState; attempts: number; order: number }
interface Snapshot { schemaVersion: typeof OUTBOX_SCHEMA; stopped: boolean; next: number; deliveries: Delivery[]; last: [string, string][]; digest: string }

/** What a reader must be told about. Another failure of the same open problem is not news. */
function stateKeyOf(incident: Incident): string {
  const of = (state: string): unknown[] => incident.tracks.flatMap((track) => (track.state === state ? [[track.id, track.episodes]] : []));
  if (!isReleaseIncident(incident)) return digestOf([incident.state, incident.original?.signal ?? null, of('open'), of('unknown')]);
  return digestOf([incident.state, incident.original?.stage ?? null, incident.state === 'recovered' ? null : incident.original?.reason ?? null, of('open'), of('unknown'), incident.rollback]);
}
function kindOf(incident: Incident, before: IncidentNotification | undefined): NotificationKind {
  if (incident.state !== 'open') return incident.state;
  return !before || before.state === 'unknown' ? 'opened' : before.state === 'recovered' ? 'reopened' : 'updated';
}
/** `repeat` counts the earlier messages that said the same, when something else was said in between. */
export function notificationOf(incident: Incident, before?: IncidentNotification, repeat = 0): IncidentNotification {
  let original: IncidentNotification['original'] = null;
  if (isReleaseIncident(incident)) {
    if (incident.original) { const { stage, kind, status, reason, at } = incident.original; original = { stage, kind, status, reason, at }; }
  } else if (incident.original) { const { signal, comparison, status, at } = incident.original; original = { signal, comparison, status, at }; }
  const count = (state: string): number => incident.tracks.reduce((sum, track) => sum + Number(track.state === state), 0);
  const message: IncidentNotification = {
    schemaVersion: NOTIFICATION_SCHEMA, key: deriveId('ntf', incident.id, stateKeyOf(incident), incident.evidenceDigest, ...(repeat ? [repeat] : [])), incidentId: incident.id, kind: kindOf(incident, before), state: incident.state,
    subject: incident.subject, hosts: isReleaseIncident(incident) ? incident.hosts : [], original, openTracks: count('open'), unknownTracks: count('unknown'),
    uncertainty: incident.uncertainty, owner: incident.owner, ownerAction: incident.ownerAction,
  };
  if (scanValue(message).length) throw new AxalError('NOTIFICATION_SENSITIVE', 'the notification looks like it holds a secret');
  return message;
}

export interface OutboxOptions {
  sink: MemorySink;
  /** Called with a snapshot after every change, and before every send. Keep the last one: it is the delivery ledger. */
  persist?: (snapshot: string) => void;
  maxPending?: number;
}
export interface PlanReport { queued: number; unchanged: number; replaced: number; /** Incidents that did not fit. Plan them again after a drain. */ deferred: string[] }
export interface DrainReport { delivered: number; refused: number; unknown: number; remaining: number; stopped: boolean }

export class Outbox {
  readonly #sink: MemorySink;
  readonly #ledger: ((snapshot: string) => void) | undefined;
  readonly #maxPending: number;
  readonly #deliveries = new Map<string, Delivery>();
  /** Incident to the state that was last queued for it. */
  readonly #last = new Map<string, string>();
  #stopped = false;
  #next = 1;

  constructor(options: OutboxOptions) {
    if (Object.getPrototypeOf(options.sink) !== MemorySink.prototype) throw new AxalError('SINK_NOT_ALLOWED', 'only the in-memory sink exists here');
    this.#sink = options.sink;
    this.#ledger = options.persist;
    this.#maxPending = options.maxPending ?? 1_000;
  }

  #persist(): void { this.#ledger?.(this.snapshot()); }

  /** Queues a message for each incident whose state is new. A waiting message of the same incident is replaced, so a slow sink gets the latest state. */
  plan(incidents: readonly Incident[]): PlanReport {
    const report: PlanReport = { queued: 0, unchanged: 0, replaced: 0, deferred: [] };
    let pending = this.#in('pending').length;
    const waitingFor = new Map(this.#in('pending').map((delivery) => [delivery.message.incidentId, delivery]));
    const sent = new Map<string, Delivery[]>();
    for (const delivery of this.#in('sending', 'delivered', 'delivery-unknown', 'failed', 'superseded')) sent.set(delivery.message.incidentId, [...(sent.get(delivery.message.incidentId) ?? []), delivery]);
    for (const incident of incidents) {
      const stateKey = stateKeyOf(incident);
      const waiting = waitingFor.get(incident.id);
      const history = sent.get(incident.id) ?? [];
      if (this.#last.get(incident.id) === stateKey) {
        // Nobody was told: the sink refused the last message every time. It gets as many tries again, under the same key.
        const refused = waiting ? undefined : history.at(-1);
        if (refused?.state !== 'failed' || refused.stateKey !== stateKey) { report.unchanged += 1; continue; }
        if (pending >= this.#maxPending) { report.deferred.push(incident.id); continue; }
        refused.state = 'pending'; refused.attempts = 0;
        waitingFor.set(incident.id, refused); pending += 1; report.queued += 1;
        continue;
      }
      const before = history.filter((delivery) => delivery.state !== 'failed' && delivery.state !== 'superseded').at(-1);
      // Nobody was told about a doubt that was settled before the first message.
      if (!before && incident.state === 'recovered' && !incident.original) {
        if (waiting) { this.#deliveries.delete(waiting.message.key); waitingFor.delete(incident.id); pending -= 1; }
        this.#last.set(incident.id, stateKey); report.unchanged += 1; continue;
      }
      if (!waiting && pending >= this.#maxPending) { report.deferred.push(incident.id); continue; }
      const message = notificationOf(incident, before?.message, history.filter((delivery) => delivery.stateKey === stateKey).length);
      if (waiting) { this.#deliveries.delete(waiting.message.key); waitingFor.delete(incident.id); pending -= 1; report.replaced += 1; }
      this.#last.set(incident.id, stateKey);
      if (before?.stateKey === stateKey) { report.unchanged += 1; continue; } // the reader's last message already says this
      const delivery: Delivery = { message, stateKey, state: 'pending', attempts: 0, order: this.#next++ };
      this.#deliveries.set(message.key, delivery);
      waitingFor.set(incident.id, delivery);
      pending += 1;
      report.queued += 1;
    }
    this.#persist();
    return report;
  }

  #in(...states: DeliveryState[]): Delivery[] { return [...this.#deliveries.values()].filter((delivery) => states.includes(delivery.state)).sort((a, b) => a.order - b.order); }

  /** Sends at most `max` messages, each once. */
  drain(max = 50): DrainReport {
    const report: DrainReport = { delivered: 0, refused: 0, unknown: 0, remaining: 0, stopped: false };
    for (const delivery of this.#in('pending').slice(0, max)) {
      if (this.#stopped) break;
      // An older ledger may have been restored. What the sink already holds is not sent again.
      if (this.#sink.has(delivery.message.key)) { delivery.state = 'delivered'; this.#persist(); continue; }
      delivery.state = 'sending';
      delivery.attempts += 1;
      this.#persist();
      let answer: 'accepted' | 'refused' | null = null;
      try { answer = this.#sink.deliver(delivery.message); } catch { answer = null; }
      if (answer === 'accepted') { delivery.state = 'delivered'; report.delivered += 1; }
      else if (answer === 'refused') { delivery.state = delivery.attempts < MAX_ATTEMPTS ? 'pending' : 'failed'; report.refused += 1; }
      else { delivery.state = 'delivery-unknown'; report.unknown += 1; }
      this.#persist();
    }
    report.remaining = this.#in('pending').length;
    report.stopped = this.#stopped;
    return report;
  }

  /** Asks the sink about every send without an answer. Only proof that it never arrived allows another send. */
  reconcile(): { delivered: number; requeued: number } {
    const report = { delivered: 0, requeued: 0 };
    for (const delivery of this.#in('delivery-unknown')) {
      if (this.#sink.has(delivery.message.key)) { delivery.state = 'delivered'; report.delivered += 1; continue; }
      // A newer message for the incident may be waiting already, or have been sent. Then the old one is not worth sending.
      const newer = [...this.#deliveries.values()].some((other) => other.message.incidentId === delivery.message.incidentId && other.order > delivery.order);
      delivery.state = newer ? 'superseded' : delivery.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
      if (delivery.state === 'pending') report.requeued += 1;
    }
    this.#persist();
    return report;
  }

  /** Emergency stop. Nothing is sent until `resume`, also after a restart. Incidents are still recorded. */
  stop(): void { this.#stopped = true; this.#persist(); }
  resume(): void { this.#stopped = false; this.#persist(); }
  get stopped(): boolean { return this.#stopped; }
  deliveries(): Delivery[] { return structuredClone(this.#in('pending', 'sending', 'delivered', 'delivery-unknown', 'failed', 'superseded')); }

  snapshot(): string {
    const body = { schemaVersion: OUTBOX_SCHEMA, stopped: this.#stopped, next: this.#next, deliveries: this.#in('pending', 'sending', 'delivered', 'delivery-unknown', 'failed', 'superseded'), last: [...this.#last].sort(([a], [b]) => (a < b ? -1 : 1)) };
    return canonicalize({ ...body, digest: digestOf(body) });
  }
  /** After a crash, a send that had begun is `delivery-unknown`. Call `reconcile` before the next `drain`. */
  static restore(text: string, options: OutboxOptions): Outbox {
    let state: Snapshot;
    try { state = JSON.parse(text) as Snapshot; } catch { throw new AxalError('OUTBOX_INVALID', 'the snapshot is not JSON'); }
    const { digest, ...body } = state ?? {};
    if (state?.schemaVersion !== OUTBOX_SCHEMA || digest !== digestOf(body)) throw new AxalError('OUTBOX_INVALID', 'the snapshot was changed or has another schema');
    const outbox = new Outbox(options);
    outbox.#stopped = state.stopped;
    outbox.#next = state.next;
    for (const delivery of state.deliveries) outbox.#deliveries.set(delivery.message.key, { ...delivery, state: delivery.state === 'sending' ? 'delivery-unknown' : delivery.state });
    for (const [incident, stateKey] of state.last) outbox.#last.set(incident, stateKey);
    return outbox;
  }
}
