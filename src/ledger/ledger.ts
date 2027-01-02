import {
  assertRecord, AxalError, canonicalize, decisionRefusal, deriveId, digestOf, isUtc, nowUtc, parseUtc,
  type Budget, type Clock, type Cost, type Database, type Decision, type Migration, type Row, type Sha256Digest, type Task,
} from '#shared';
import { assertQuantity, assertRateCard, inputTokens, METER_NAMES, METERS, priceUsage, rateCardDigest, sum, type Ceiling, type Meter, type RateCard, type Usage } from './rates.ts';

export const BUDGET_ACTION = 'budget.reserve';
export const LEDGER_CODES = [
  'ACCOUNT_MISSING', 'ACCOUNT_CLOSED', 'ACCOUNT_CONFLICT', 'ACCOUNT_BUSY', 'AUTHORIZATION_REFUSED', 'DEADLINE_PASSED',
  'BUDGET_EXCEEDED', 'CURRENCY_MISMATCH', 'RATE_MISSING', 'RATE_EXPIRED', 'RATE_OUT_OF_RANGE', 'RATE_CARD_INVALID', 'RATE_CARD_CONFLICT',
  'QUANTITY_INVALID', 'INTENT_CHANGED', 'ATTEMPT_BLOCKED', 'ATTEMPTS_EXHAUSTED', 'RESERVATION_MISSING', 'ALREADY_STARTED', 'NOT_STARTED',
  'RESERVATION_STATE', 'SETTLEMENT_CONFLICT', 'LEDGER_TAMPERED', 'PROGRAMME_UNAVAILABLE', 'PROGRAMME_EXCEEDED',
] as const;
export type LedgerCode = (typeof LEDGER_CODES)[number];
const refuse = (code: LedgerCode, message: string): never => { throw new AxalError(code, message); };

/** `cash` leaves the bank account. `imputed` is owned hardware, energy or staff time. Customers are never a payer. */
export type PayerClass = 'cash' | 'imputed';
export type Dimension = 'costMicros' | 'inputTokens' | 'outputTokens' | 'wallMs' | 'calls';
export type Totals = Record<Dimension, number>;
const DIMENSIONS: readonly Dimension[] = ['costMicros', 'inputTokens', 'outputTokens', 'wallMs', 'calls'];
const zero = (): Totals => ({ costMicros: 0, inputTokens: 0, outputTokens: 0, wallMs: 0, calls: 0 });
const add = (into: Totals, more: Totals, sign: 1 | -1 = 1): void => { for (const d of DIMENSIONS) into[d] += sign * more[d]; };

export type ReserveRequest = {
  taskId: string;
  operation: string;
  /** Stays the same across retries of one operation. */
  idempotencyKey: string;
  attempt: number;
  inputDigest: Sha256Digest;
  /** Registry id of the model, or null when no model runs. */
  model: string | null;
  payer: PayerClass;
  rateCard: { id: string; version: number };
  /** The most the operation can use. The caller must enforce these limits while it runs. */
  ceiling: Ceiling;
  wallMs: number;
  /** A hold that this reservation replaces, in the same transaction. The price must fit inside the hold. */
  holdKey?: string;
};
/** Money held under a caller's key, without meters. */
export type HoldRequest = { key: string; taskId: string; currency: string; micros: number };
export const HOLD_OPERATION = 'hold';
export type ReservationState = 'reserved' | 'settled' | 'released' | 'unresolved';
export type Reservation = {
  id: string; taskId: string; operation: string; idempotencyKey: string; attempt: number; inputDigest: string; model: string | null; payer: PayerClass;
  /** Null for a hold, which has an amount but no price list. */
  currency: string; rateCard: { id: string; version: number; digest: string } | null;
  ceiling: Ceiling; wallMs: number; reservedMicros: number;
  state: ReservationState; reservedAt: string; startedAt: string | null; finishedAt: string | null;
  outcome: Outcome | null; usage: Usage | null; actualWallMs: number | null;
  /** Null until the charge is known. */
  billedMicros: number | null; billedByMeter: Partial<Record<Meter, number>> | null;
  /** Why the charge is unknown. */
  unresolvedReason: string | null; evidenceDigest: string | null;
  /** The reservation that took over this hold. Both are one attempt. */
  replacedBy: string | null;
};
export type Outcome = 'succeeded' | 'failed' | 'cancelled';
export type Settlement = { usage: Usage; wallMs: number | null; outcome: Outcome; evidenceDigest: Sha256Digest };
/** What a reconciler found out about an unknown charge, with the evidence for it. */
export type Finding = { result: 'charged'; micros: number } | { result: 'not_charged' };
export type AccountView = {
  taskId: string; parentTaskId: string | null; currency: string; closed: boolean;
  limits: Totals; reserved: Totals; used: Totals; allocatedToChildren: Totals; available: Totals;
  unresolvedMicros: number; unresolvedCount: number; overrun: boolean;
};

export type LedgerOptions = {
  project: string;
  policyVersion: string;
  clock: Clock;
  /** Session 04's check that the decision is authentic and not revoked. Any answer except true refuses. */
  isAuthentic: (decision: Decision) => boolean;
  /** How long a reservation that never started may be held. */
  startWithinMs?: number;
  /** Pilot host configuration. A database with active terms enforces them for all updated clients. */
  programmeRequired?: boolean;
};

export type ProgrammeTerms = { revision: number; currency: string; startsAt: string; endsAt: string; maxMicros: number; policyVersion: string };
export type ProgrammeView = {
  terms: ProgrammeTerms; active: boolean; billedMicros: number; pendingMicros: number; unresolvedMicros: number;
  carriedMicros: number; unresolvedAttempts: number; unusedMicros: number; providerOverageMicros: number;
  attempts: number; retries: number;
};
const PROGRAMME = '@programme';

type EventType = 'opened' | 'renewed' | 'child_opened' | 'child_closed' | 'closed' | 'reserved' | 'started' | 'settled' | 'unresolved' | 'released' | 'programme_configured';
type Event = { type: EventType; reservationId: string | null; at: string; body: Record<string, unknown> };
type Subject = { id: string; digest: string; project: string };
type State = {
  taskId: string; parentTaskId: string | null; subject: Subject; budget: Budget; maxCalls: number; deadline: string; decision: Decision; closed: boolean;
  children: Map<string, { open: boolean; amount: Totals }>; reservations: Map<string, Reservation>; requestDigests: Map<string, string>; settlements: Map<string, string>;
};
type ProgrammeAttempt = Pick<Reservation, 'attempt' | 'currency' | 'reservedAt' | 'reservedMicros' | 'finishedAt' | 'billedMicros' | 'replacedBy' | 'state'>;

const MIGRATIONS: readonly Migration[] = [{
  id: 1, name: 'events and rate cards',
  sql: `CREATE TABLE ledger_events (
    seq INTEGER PRIMARY KEY, project TEXT NOT NULL, task_id TEXT NOT NULL, reservation_id TEXT, type TEXT NOT NULL, at TEXT NOT NULL,
    body TEXT NOT NULL, previous TEXT NOT NULL, digest TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE INDEX ledger_events_by_task ON ledger_events (project, task_id, seq);
  CREATE INDEX ledger_events_by_reservation ON ledger_events (reservation_id, seq);
  CREATE UNIQUE INDEX ledger_events_one_reserve ON ledger_events (reservation_id) WHERE type = 'reserved';
  CREATE TRIGGER ledger_events_no_update BEFORE UPDATE ON ledger_events BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;
  CREATE TRIGGER ledger_events_no_delete BEFORE DELETE ON ledger_events BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;
  CREATE TABLE ledger_rate_cards (id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (id, version)) STRICT;
  CREATE TRIGGER ledger_rate_cards_no_update BEFORE UPDATE ON ledger_rate_cards BEGIN SELECT RAISE(ABORT, 'rate cards are append-only'); END;
  CREATE TRIGGER ledger_rate_cards_no_delete BEFORE DELETE ON ledger_rate_cards BEGIN SELECT RAISE(ABORT, 'rate cards are append-only'); END;`,
}, { id: 2, name: 'project event time', sql: 'CREATE INDEX ledger_events_by_project_time ON ledger_events (project, at);' }];
const GENESIS = digestOf('axal ledger');
const COLUMNS = ['seq', 'project', 'task_id', 'reservation_id', 'type', 'at', 'body', 'previous', 'digest'] as const;
/** Rows that one ledger remembers. After that it starts again, so the memory stays small. */
const MOST_CHECKED = 10_000;

/**
 * Hard spending limits for engineering tasks. Every balance is recomputed from append-only events
 * inside one immediate transaction, so there is no stored balance that can drift or be raced.
 *
 * Order of use: reserve, start, do the work, then settle. See docs/ledger/README.md.
 */
export class BudgetLedger {
  readonly #db: Database;
  readonly #o: Required<LedgerOptions>;
  /** Rows whose digest was right when they were last read. */
  readonly #checked = new Map<number, Row>();
  /** What the transaction that runs now has read, or null outside of one. */
  #read: Map<string, State | null> | null = null;
  constructor(db: Database, options: LedgerOptions) {
    this.#db = db;
    this.#o = { startWithinMs: 600_000, programmeRequired: false, ...options };
    db.migrate('ledger', MIGRATIONS);
  }

  addRateCard(value: RateCard): 'inserted' | 'duplicate' {
    const card = assertRateCard(value);
    const digest = rateCardDigest(card);
    return this.#atomic(() => {
      const existing = this.#db.get('SELECT digest FROM ledger_rate_cards WHERE id = ? AND version = ?', [card.id, card.version]);
      if (existing) return existing['digest'] === digest ? 'duplicate' : refuse('RATE_CARD_CONFLICT', `${card.id} version ${card.version} already has other prices`);
      this.#db.run('INSERT INTO ledger_rate_cards VALUES (?, ?, ?, ?)', [card.id, card.version, digest, canonicalize(card)]);
      return 'inserted';
    });
  }

  /** Worst-case price at this moment, or null when there is no valid price. Holds nothing. */
  quote(ref: { id: string; version: number }, ceiling: Ceiling): number | null {
    const row = this.#db.get('SELECT 1 FROM ledger_rate_cards WHERE id = ? AND version = ?', [ref.id, ref.version]);
    if (!row) return null;
    const card = this.#card(ref);
    const now = nowUtc(this.#o.clock);
    const priced = priceUsage(card, ceiling);
    return now >= card.validFrom && now < card.validUntil && priced.ok ? priced.micros : null;
  }

  /** Trusted host setup. Each project has one shared envelope, with explicit renewal or rollover. */
  configureProgramme(value: ProgrammeTerms): void {
    const { revision, currency, startsAt, endsAt, maxMicros, policyVersion } = value;
    const terms = { revision, currency, startsAt, endsAt, maxMicros, policyVersion };
    if (!Number.isSafeInteger(revision) || revision < 1 || !/^[A-Z]{3}$/.test(currency) || !isUtc(startsAt) || !isUtc(endsAt) || startsAt >= endsAt) refuse('PROGRAMME_UNAVAILABLE', 'invalid programme terms');
    assertQuantity(maxMicros, 'programme maxMicros');
    this.#atomic(() => {
      const current = this.#programmeTerms();
      if (current && digestOf(terms) === digestOf(current)) return;
      if (!this.#programmeActive(terms) || revision !== (current?.revision ?? 0) + 1) refuse('PROGRAMME_UNAVAILABLE', 'the period, clock, policy or revision is stale');
      if (current) {
        if (currency !== current.currency) refuse('CURRENCY_MISMATCH', 'the programme currency cannot change');
        const samePeriod = startsAt === current.startsAt && endsAt === current.endsAt;
        if (!samePeriod && startsAt < current.endsAt) refuse('PROGRAMME_UNAVAILABLE', 'the new period overlaps the previous period');
      }
      this.#programmeView(terms);
      this.#append('programme_configured', PROGRAMME, null, terms);
    });
  }

  /** A snapshot of actual reservations and liabilities in this project, including every descendant. */
  programme(): ProgrammeView | null {
    return this.#atomic(() => {
      const terms = this.#programmeTerms();
      return terms ? this.#programmeView(terms) : null;
    });
  }

  /**
   * Opens the budget of a task. A child budget is carved out of its parent, so all children together
   * can never exceed the parent. The unused part returns to the parent when the child closes.
   */
  open(input: { task: Task; decision: Decision; maxCalls: number }): 'opened' | 'existing' {
    const task = assertRecord(input.task, { project: this.#o.project, kind: 'Task' });
    const decision = assertRecord(input.decision, { project: this.#o.project, kind: 'Decision' });
    assertQuantity(input.maxCalls, 'maxCalls');
    const subject: Subject = { id: task.id, digest: task.digest, project: task.project };
    return this.#atomic(() => {
      const existing = this.#load(task.id);
      if (existing) return existing.subject.digest === task.digest && existing.maxCalls === input.maxCalls ? 'existing' : refuse('ACCOUNT_CONFLICT', 'the task already has a different budget');
      this.#authorize(decision, subject);
      if (nowUtc(this.#o.clock) >= task.deadline) refuse('DEADLINE_PASSED', 'the task deadline has passed');
      const body = { subject, budget: task.budget, maxCalls: input.maxCalls, deadline: task.deadline, parentTaskId: task.parentTaskId, decision };
      if (task.parentTaskId !== null) {
        const parent = this.#usable(task.parentTaskId);
        if (parent.budget.currency !== task.budget.currency) refuse('CURRENCY_MISMATCH', 'a child budget must use the currency of its parent');
        const amount = limitsOf(task.budget, input.maxCalls);
        this.#fits(parent, amount);
        this.#append('child_opened', parent.taskId, null, { childTaskId: task.id, amount });
      }
      this.#append('opened', task.id, null, body);
      return 'opened';
    });
  }

  /** Replaces an expired approval. The limits do not change; a larger budget needs a new task. */
  renew(taskId: string, value: Decision): void {
    const decision = assertRecord(value, { project: this.#o.project, kind: 'Decision' });
    this.#atomic(() => {
      const state = this.#need(taskId);
      if (state.closed) refuse('ACCOUNT_CLOSED', 'the budget is closed');
      this.#authorize(decision, state.subject);
      this.#append('renewed', taskId, null, { decision });
    });
  }

  /** Ends a budget. Refused while any charge is open or unknown, so nothing is returned by mistake. */
  close(taskId: string): AccountView {
    return this.#atomic(() => {
      const state = this.#need(taskId);
      if (state.closed) return view(state);
      if ([...state.children.values()].some((c) => c.open)) refuse('ACCOUNT_BUSY', 'a child budget is still open');
      if ([...state.reservations.values()].some((r) => r.state === 'reserved' || r.state === 'unresolved')) refuse('ACCOUNT_BUSY', 'a reservation is open or unresolved');
      const { used } = totals(state);
      this.#append('closed', taskId, null, {});
      if (state.parentTaskId !== null) this.#append('child_closed', state.parentTaskId, null, { childTaskId: taskId, amount: used });
      return view(this.#need(taskId));
    });
  }

  /**
   * Holds the worst-case cost. `existing` means this exact attempt was reserved before; it does not
   * mean that the caller may run it. Only `start` decides that.
   */
  reserve(request: ReserveRequest): { status: 'created' | 'existing'; reservation: Reservation } {
    const r = checkRequest(request);
    const id = deriveId('rsv', this.#o.project, r.taskId, r.idempotencyKey, r.attempt);
    const requestDigest = digestOf(r);
    return this.#atomic(() => {
      let state = this.#need(r.taskId);
      const siblings = [...state.reservations.values()].filter((x) => x.idempotencyKey === r.idempotencyKey);
      if (siblings.some((x) => intentOf(x) !== intentOf(r))) refuse('INTENT_CHANGED', 'this idempotency key belongs to a different operation');
      const existing = state.reservations.get(id);
      if (existing) return state.requestDigests.get(id) === requestDigest ? { status: 'existing', reservation: existing } : refuse('INTENT_CHANGED', 'this attempt was reserved with other limits');
      this.#usable(r.taskId);
      if (r.attempt > state.budget.maxAttempts) refuse('ATTEMPTS_EXHAUSTED', `at most ${state.budget.maxAttempts} attempts are allowed`);
      const last = siblings.sort((a, b) => a.attempt - b.attempt).at(-1);
      if ((last?.attempt ?? 0) !== r.attempt - 1) refuse('ATTEMPT_BLOCKED', 'attempts must be consecutive');
      if (last && last.state !== 'settled' && last.state !== 'released') refuse('ATTEMPT_BLOCKED', `the previous attempt is ${last.state}; reconcile it first`);
      if (last?.outcome === 'succeeded') refuse('ATTEMPT_BLOCKED', 'the operation already succeeded');
      const card = this.#card(r.rateCard);
      const now = nowUtc(this.#o.clock);
      if (now < card.validFrom || now >= card.validUntil) refuse('RATE_EXPIRED', `${card.id} version ${card.version} is not valid now`);
      if (card.currency !== state.budget.currency) refuse('CURRENCY_MISMATCH', 'the rate card uses another currency');
      const priced = priceUsage(card, r.ceiling);
      if (!priced.ok) return refuse(priced.code === 'USAGE_UNKNOWN' ? 'QUANTITY_INVALID' : priced.code, `cannot price ${priced.meter}`);
      if (r.holdKey !== undefined) {
        const hold = state.reservations.get(this.#holdId(r.holdKey));
        if (!hold || hold.state !== 'reserved') return refuse('RESERVATION_STATE', 'there is no open hold for this key and task');
        if (priced.micros > hold.reservedMicros) refuse('BUDGET_EXCEEDED', `costMicros: needs ${priced.micros}, ${hold.reservedMicros} authorized`);
        this.#append('released', r.taskId, hold.id, { evidenceDigest: null, replacedBy: id });
        state = this.#need(r.taskId);
      }
      this.#fits(state, { ...totalsOf(r.ceiling, r.wallMs), costMicros: priced.micros });
      this.#programmeFits(card.currency, priced.micros);
      this.#append('reserved', r.taskId, id, { request: r, requestDigest, cardDigest: rateCardDigest(card), currency: card.currency, micros: priced.micros });
      return { status: 'created', reservation: this.#need(r.taskId).reservations.get(id)! };
    });
  }

  /**
   * Holds an amount under a key. It counts as started at once, because the ledger cannot see when the
   * work begins, so only its owner ends it and `recover` leaves it alone.
   */
  hold(request: HoldRequest): Reservation {
    const { key, taskId, currency, micros } = request;
    if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(key)) refuse('QUANTITY_INVALID', 'invalid key');
    assertQuantity(micros, 'micros');
    const id = this.#holdId(key);
    return this.#atomic(() => {
      if (this.#db.get("SELECT 1 FROM ledger_events WHERE reservation_id = ? AND type = 'reserved'", [id])) {
        const { reservation: r } = this.#find(id);
        if (r.taskId !== taskId || r.currency !== currency || r.reservedMicros !== micros) refuse('INTENT_CHANGED', 'this key holds another amount');
        if (r.state !== 'reserved') refuse('RESERVATION_STATE', `the hold is ${r.state}`);
        // A repeated answer still allows work, so the approval must still stand.
        this.#usable(taskId);
        this.#programmeFits(currency, 0);
        return r;
      }
      const state = this.#usable(taskId);
      if (state.budget.currency !== currency) refuse('CURRENCY_MISMATCH', 'the hold uses another currency');
      this.#fits(state, { ...totalsOf({}, 0), costMicros: micros });
      this.#programmeFits(currency, micros);
      const body = { taskId, operation: HOLD_OPERATION, idempotencyKey: key, attempt: 1, inputDigest: digestOf(key), model: null, payer: 'imputed', rateCard: null, ceiling: {}, wallMs: 0 };
      this.#append('reserved', taskId, id, { request: body, requestDigest: digestOf(body), cardDigest: null, currency, micros });
      this.#append('started', taskId, id, {});
      return this.#find(id).reservation;
    });
  }

  /** Ends a hold. Null keeps the amount held until somebody reconciles it. */
  settleHold(key: string, billedMicros: number | null): Reservation {
    if (billedMicros !== null) assertQuantity(billedMicros, 'billedMicros');
    const id = this.#holdId(key);
    return this.#atomic(() => {
      const { state, reservation: r } = this.#find(id);
      const end = (type: EventType, body: Record<string, unknown>): Reservation => { this.#append(type, state.taskId, id, { evidenceDigest: null, ...body }); return this.#find(id).reservation; };
      if (r.state === 'reserved') return billedMicros === null ? end('unresolved', { reason: 'USAGE_UNKNOWN' }) : billedMicros === 0 ? end('released', {}) : end('settled', { micros: billedMicros, byMeter: null });
      // Repeating the same answer is harmless. Anything else after the end needs a person.
      const same = r.state === 'settled' ? r.billedMicros === billedMicros : r.state === 'released' ? billedMicros === 0 : billedMicros === null;
      return same ? r : refuse('SETTLEMENT_CONFLICT', `the hold is already ${r.state}`);
    });
  }

  /** Call immediately before the effect. Succeeds once, so two workers cannot run the same attempt. */
  start(reservationId: string): Reservation {
    return this.#atomic(() => {
      const { state, reservation } = this.#find(reservationId);
      if (reservation.state !== 'reserved') refuse('RESERVATION_STATE', `the reservation is ${reservation.state}`);
      if (reservation.startedAt !== null) refuse('ALREADY_STARTED', 'this attempt already started');
      this.#usable(state.taskId);
      this.#programmeFits(reservation.currency, 0);
      this.#append('started', state.taskId, reservationId, {});
      return this.#find(reservationId).reservation;
    });
  }

  /**
   * Records the real usage. If any reading or rate is missing, the reservation becomes `unresolved`
   * and keeps its full amount. A charge above the reservation is recorded as it is and stops the task.
   */
  settle(reservationId: string, settlement: Settlement): { status: 'settled' | 'unresolved' | 'duplicate'; reservation: Reservation } {
    const usage = checkUsage(settlement.usage);
    if (settlement.wallMs !== null) assertQuantity(settlement.wallMs, 'wallMs');
    checkDigest(settlement.evidenceDigest);
    const body = { usage, wallMs: settlement.wallMs, outcome: settlement.outcome, evidenceDigest: settlement.evidenceDigest };
    const digest = digestOf(body);
    return this.#atomic(() => {
      const { state, reservation: r } = this.#find(reservationId);
      const previous = state.settlements.get(reservationId);
      if (previous === digest) return { status: 'duplicate', reservation: r };
      if (r.state === 'settled') refuse('SETTLEMENT_CONFLICT', 'the reservation was settled with other usage');
      if (r.rateCard === null) return refuse('RESERVATION_STATE', 'a hold is ended with settleHold');
      if (r.startedAt === null) refuse('NOT_STARTED', 'the attempt never started');
      // A charge can still arrive after somebody concluded that there was none. It is recorded, not dropped.
      if (r.state === 'released' && state.closed) refuse('ACCOUNT_CLOSED', 'a late charge arrived for a closed budget; report it');
      const missing = METER_NAMES.find((m) => r.ceiling[m] !== undefined && usage[m] === undefined);
      const priced = missing ? { ok: false as const, code: 'USAGE_UNKNOWN' as const, meter: missing } : priceUsage(this.#card(r.rateCard), usage);
      if (priced.ok && settlement.wallMs !== null) this.#append('settled', state.taskId, reservationId, { ...body, digest, micros: priced.micros, byMeter: priced.byMeter });
      else this.#append('unresolved', state.taskId, reservationId, { ...body, digest, reason: priced.ok ? 'USAGE_UNKNOWN wallMs' : `${priced.code} ${priced.meter}` });
      const after = this.#find(reservationId).reservation;
      return { status: after.state === 'settled' ? 'settled' : 'unresolved', reservation: after };
    });
  }

  /** For a crash, a lost reply or a timeout: something may have been charged. The amount stays held. */
  markUnknown(reservationId: string, reason: string, evidenceDigest: Sha256Digest): Reservation {
    return this.#atomic(() => {
      const { state, reservation } = this.#find(reservationId);
      if (reservation.state === 'unresolved') return reservation;
      if (reservation.state !== 'reserved' || reservation.startedAt === null) refuse('RESERVATION_STATE', 'only a started attempt can have an unknown charge');
      this.#append('unresolved', state.taskId, reservationId, { reason, evidenceDigest });
      return this.#find(reservationId).reservation;
    });
  }

  /** Returns the held amount of an attempt that never started. A started attempt needs `reconcile`. */
  release(reservationId: string): Reservation {
    return this.#atomic(() => {
      const { state, reservation } = this.#find(reservationId);
      if (reservation.state === 'released') return reservation;
      if (reservation.state !== 'reserved' || reservation.startedAt !== null) refuse('RESERVATION_STATE', 'the attempt started, so its charge must be settled or reconciled');
      this.#append('released', state.taskId, reservationId, { evidenceDigest: null });
      return this.#find(reservationId).reservation;
    });
  }

  /** Settles an unknown charge from evidence. A model-driven agent cannot decide that nothing was charged. */
  reconcile(reservationId: string, by: Decision['actor'], finding: Finding, evidenceDigest: Sha256Digest): Reservation {
    if (by.type === 'agent') refuse('AUTHORIZATION_REFUSED', 'an agent cannot reconcile a charge');
    checkDigest(evidenceDigest);
    if (finding.result === 'charged') assertQuantity(finding.micros, 'micros');
    return this.#atomic(() => {
      const { state, reservation } = this.#find(reservationId);
      if (reservation.state !== 'unresolved') refuse('RESERVATION_STATE', `the reservation is ${reservation.state}`);
      if (finding.result === 'charged') this.#append('settled', state.taskId, reservationId, { digest: digestOf([finding, evidenceDigest]), micros: finding.micros, byMeter: null, evidenceDigest, by: by.id });
      else this.#append('released', state.taskId, reservationId, { evidenceDigest, by: by.id });
      return this.#find(reservationId).reservation;
    });
  }

  /** After a restart: releases what never started and marks overdue attempts as unknown. Never repeats work. */
  recover(graceMs = 60_000): { released: string[]; unresolved: string[] } {
    return this.#atomic(() => {
      const now = this.#o.clock.nowMs();
      const out = { released: [] as string[], unresolved: [] as string[] };
      for (const taskId of this.#taskIds()) {
        for (const r of this.#need(taskId).reservations.values()) {
          if (r.state !== 'reserved' || r.rateCard === null) continue;
          if (r.startedAt === null) {
            if (now < parseUtc(r.reservedAt) + this.#o.startWithinMs) continue;
            this.#append('released', taskId, r.id, { evidenceDigest: null });
            out.released.push(r.id);
          } else if (now >= parseUtc(r.startedAt) + r.wallMs + graceMs) {
            this.#append('unresolved', taskId, r.id, { reason: 'RECEIPT_LOST', evidenceDigest: null });
            out.unresolved.push(r.id);
          }
        }
      }
      return out;
    });
  }

  account(taskId: string): AccountView { return view(this.#need(taskId)); }
  reservation(id: string): Reservation { return this.#find(id).reservation; }
  /** The given tasks and everything below them, each with its parent. The given tasks themselves have none. */
  family(taskIds: readonly string[]): { taskIds: string[]; parents: Record<string, string> } {
    const all = [...new Set(taskIds)]; const parents: Record<string, string> = {};
    for (const id of all) for (const child of this.#need(id).children.keys()) if (!all.includes(child)) { all.push(child); parents[child] = id; }
    return { taskIds: all, parents };
  }
  /** Every attempt of the given tasks, or of the whole project. */
  attempts(taskIds: readonly string[] = this.#taskIds()): Reservation[] { return taskIds.flatMap((id) => [...this.#need(id).reservations.values()]); }

  /** The `cost` field of a shared OperationReceipt. */
  costOf(reservationId: string): Cost {
    const r = this.#find(reservationId).reservation;
    return { currency: r.currency, state: r.state, reservedMicros: r.reservedMicros, billedMicros: r.state === 'released' ? 0 : r.billedMicros };
  }

  /**
   * Recomputes the hash chain. Whoever can rewrite the file can rebuild the chain, and a chain cannot
   * show that its end was cut off, so store `head` somewhere else and compare it.
   */
  verify(): { events: number; head: string } {
    let previous: string = GENESIS;
    let seq = 0;
    for (const row of this.#db.all('SELECT * FROM ledger_events ORDER BY seq')) {
      seq += 1;
      if (row['seq'] !== seq || row['previous'] !== previous || row['digest'] !== eventDigest(row)) refuse('LEDGER_TAMPERED', `event ${seq} does not match the chain`);
      previous = String(row['digest']);
    }
    return { events: seq, head: previous };
  }

  #holdId(key: string): string { return deriveId('rsv', this.#o.project, HOLD_OPERATION, key); }

  #taskIds(): string[] { return this.#db.all("SELECT task_id FROM ledger_events WHERE project = ? AND type = 'opened' ORDER BY seq", [this.#o.project]).map((r) => String(r['task_id'])); }

  #programmeTerms(): ProgrammeTerms | null {
    const row = this.#db.get('SELECT * FROM ledger_events WHERE project = ? AND task_id = ? ORDER BY seq DESC LIMIT 1', [this.#o.project, PROGRAMME]);
    if (!row) return null;
    if (row['type'] !== 'programme_configured' || !this.#intact(row)) refuse('LEDGER_TAMPERED', 'the programme terms changed');
    return JSON.parse(String(row['body'])) as ProgrammeTerms;
  }

  #latestProjectTime(): string {
    return String(this.#db.get('SELECT max(at) AS latest FROM ledger_events WHERE project = ?', [this.#o.project])?.['latest'] ?? '');
  }

  #programmeActive(terms: ProgrammeTerms): boolean {
    const now = nowUtc(this.#o.clock);
    return terms.policyVersion === this.#o.policyVersion && now >= terms.startsAt && now < terms.endsAt && now >= this.#latestProjectTime();
  }

  #programmeView(terms: ProgrammeTerms): ProgrammeView {
    let billedMicros = 0, pendingMicros = 0, unresolvedMicros = 0, unresolvedAttempts = 0, providerOverageMicros = 0, carriedMicros = 0, attempts = 0, retries = 0;
    for (const r of this.#programmeAttempts()) {
      if (r.replacedBy !== null) continue;
      const open = r.state === 'reserved' || r.state === 'unresolved';
      if (!open && r.reservedAt < terms.startsAt && (r.finishedAt ?? '') < terms.startsAt) continue;
      if (r.currency !== terms.currency) refuse('CURRENCY_MISMATCH', 'an attempt in the programme uses another currency');
      attempts += 1;
      if (r.attempt > 1) retries += 1;
      if (open && r.reservedAt < terms.startsAt) carriedMicros = sum([carriedMicros, r.reservedMicros]);
      if (r.state === 'reserved') pendingMicros = sum([pendingMicros, r.reservedMicros]);
      if (r.state === 'unresolved') { unresolvedMicros = sum([unresolvedMicros, r.reservedMicros]); unresolvedAttempts += 1; }
      if (r.state === 'settled') {
        const charge = assertQuantity(r.billedMicros, 'billedMicros');
        billedMicros = sum([billedMicros, charge]);
        providerOverageMicros = sum([providerOverageMicros, Math.max(0, charge - r.reservedMicros)]);
      }
    }
    const unusedMicros = Math.max(0, terms.maxMicros - sum([billedMicros, pendingMicros, unresolvedMicros]));
    return { terms, active: this.#programmeActive(terms), billedMicros, pendingMicros, unresolvedMicros, carriedMicros, unresolvedAttempts, unusedMicros, providerOverageMicros, attempts, retries };
  }

  /** One snapshot from the same ledger transaction. Task approvals and child allocations do not affect programme totals. */
  #programmeAttempts(): Iterable<ProgrammeAttempt> {
    const rows = this.#db.rows(`SELECT * FROM ledger_events WHERE project = ? AND type = 'reserved'
      UNION ALL
      SELECT * FROM ledger_events WHERE seq IN (
        SELECT max(seq) FROM ledger_events WHERE project = ? AND type IN ('settled', 'unresolved', 'released') GROUP BY reservation_id
      ) ORDER BY seq`, [this.#o.project, this.#o.project]);
    const attempts = new Map<string, ProgrammeAttempt>();
    for (const row of rows) {
      if (!this.#intact(row)) refuse('LEDGER_TAMPERED', `programme event ${String(row['seq'])} changed`);
      const id = String(row['reservation_id']), at = String(row['at']);
      const body = JSON.parse(String(row['body'])) as { request?: { attempt: number }; currency?: string; micros?: number; replacedBy?: string };
      if (row['type'] === 'reserved') {
        if (!body.request || !body.currency || body.micros === undefined || attempts.has(id)) return refuse('LEDGER_TAMPERED', 'invalid programme reservation');
        attempts.set(id, { attempt: body.request.attempt, currency: body.currency, reservedAt: at, reservedMicros: body.micros, state: 'reserved', finishedAt: null, billedMicros: null, replacedBy: null });
        continue;
      }
      const attempt = attempts.get(id);
      if (!attempt) return refuse('LEDGER_TAMPERED', 'a programme outcome lacks its reservation');
      attempt.state = row['type'] as ReservationState;
      attempt.finishedAt = at;
      attempt.billedMicros = attempt.state === 'settled' ? body.micros ?? null : null;
      attempt.replacedBy = attempt.state === 'released' ? body.replacedBy ?? null : null;
    }
    return attempts.values();
  }

  #programmeFits(currency: string, micros: number): void {
    const terms = this.#programmeTerms();
    if (!terms && !this.#o.programmeRequired) return;
    if (!terms || !this.#programmeActive(terms)) return refuse('PROGRAMME_UNAVAILABLE', 'the programme has no current authority');
    if (currency !== terms.currency) refuse('CURRENCY_MISMATCH', 'the attempt uses another programme currency');
    const { billedMicros, pendingMicros, unresolvedMicros } = this.#programmeView(terms);
    if (micros > terms.maxMicros - sum([billedMicros, pendingMicros, unresolvedMicros])) refuse('PROGRAMME_EXCEEDED', 'the programme has insufficient headroom');
  }

  #append(type: EventType, taskId: string, reservationId: string | null, body: Record<string, unknown>): void {
    const last = this.#db.get('SELECT seq, digest FROM ledger_events ORDER BY seq DESC LIMIT 1');
    const now = nowUtc(this.#o.clock);
    // A provider receipt may arrive while the clock is behind. Keep its charge in the period already reached.
    const latest = type === 'settled' && this.#programmeTerms() ? this.#latestProjectTime() : '';
    const row = { seq: Number(last?.['seq'] ?? 0) + 1, project: this.#o.project, task_id: taskId, reservation_id: reservationId, type, at: latest > now ? latest : now, body: canonicalize(body), previous: String(last?.['digest'] ?? GENESIS) };
    this.#db.run('INSERT INTO ledger_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [row.seq, row.project, row.task_id, row.reservation_id, row.type, row.at, row.body, row.previous, eventDigest(row)]);
    // A parent holds what its children used, so every history of this transaction is read again.
    this.#read?.clear();
  }

  #authorize(decision: Decision, subject: Subject): void {
    if (decision.decisionType !== 'budget') refuse('AUTHORIZATION_REFUSED', 'a budget needs a budget decision');
    const reason = decisionRefusal(decision, { subject, action: BUDGET_ACTION, policyVersion: this.#o.policyVersion, now: nowUtc(this.#o.clock) });
    if (reason) refuse('AUTHORIZATION_REFUSED', reason);
    let authentic = false;
    try { authentic = this.#o.isAuthentic(decision) === true; } catch { /* An unavailable check refuses. */ }
    if (!authentic) refuse('AUTHORIZATION_REFUSED', 'the decision is not authentic, or was revoked');
  }

  /** The approval of the task and of every ancestor is checked again at each use. */
  #usable(taskId: string): State {
    const state = this.#need(taskId);
    const now = nowUtc(this.#o.clock);
    for (let s: State | null = state; s; s = s.parentTaskId === null ? null : this.#need(s.parentTaskId)) {
      if (s.closed) refuse('ACCOUNT_CLOSED', 'the budget is closed');
      if (now >= s.deadline) refuse('DEADLINE_PASSED', 'the task deadline has passed');
      this.#authorize(s.decision, s.subject);
      const { available } = totals(s);
      if (available.costMicros < 0) refuse('BUDGET_EXCEEDED', 'a charge exceeded its reservation; the budget is overdrawn');
    }
    return state;
  }

  #fits(state: State, amount: Totals): void {
    const { available } = totals(state);
    for (const d of DIMENSIONS) if (amount[d] > available[d]) refuse('BUDGET_EXCEEDED', `${d}: needs ${amount[d]}, ${available[d]} available`);
  }

  #card(ref: { id: string; version: number }): RateCard {
    const row = this.#db.get('SELECT digest, body FROM ledger_rate_cards WHERE id = ? AND version = ?', [ref.id, ref.version]);
    if (!row) return refuse('RATE_MISSING', `no rate card ${ref.id} version ${ref.version}`);
    const card = JSON.parse(String(row['body'])) as RateCard;
    return rateCardDigest(card) === row['digest'] ? card : refuse('LEDGER_TAMPERED', 'a stored rate card changed');
  }

  #find(reservationId: string): { state: State; reservation: Reservation } {
    const row = this.#db.get("SELECT task_id FROM ledger_events WHERE reservation_id = ? AND type = 'reserved' AND project = ?", [reservationId, this.#o.project]);
    if (!row) return refuse('RESERVATION_MISSING', 'unknown reservation');
    const state = this.#need(String(row['task_id']));
    return { state, reservation: state.reservations.get(reservationId)! };
  }

  /** Nobody else can write during a transaction, so a history that was read in it stays right until something is added. */
  #atomic<T>(work: () => T): T {
    if (this.#read) return this.#db.transaction(work);
    this.#read = new Map();
    try { return this.#db.transaction(work); } finally { this.#read = null; }
  }

  #need(taskId: string): State { return this.#load(taskId) ?? refuse('ACCOUNT_MISSING', 'the task has no budget'); }

  #load(taskId: string): State | null {
    const read = this.#read?.get(taskId);
    if (read !== undefined) return read;
    const state = this.#replay(taskId);
    this.#read?.set(taskId, state);
    return state;
  }

  /**
   * Every row is read from the file each time. Its digest is calculated once, and again whenever any column differs from
   * what was checked. So a changed row is found as before, without hashing the whole history for every call.
   */
  #intact(row: Row): boolean {
    const seq = Number(row['seq']), known = this.#checked.get(seq);
    if (known && COLUMNS.every((c) => known[c] === row[c])) return true;
    if (row['digest'] !== eventDigest(row)) return false;
    if (this.#checked.size >= MOST_CHECKED) this.#checked.clear();
    this.#checked.set(seq, row);
    return true;
  }

  #replay(taskId: string): State | null {
    let state: State | null = null;
    for (const row of this.#db.all('SELECT * FROM ledger_events WHERE project = ? AND task_id = ? ORDER BY seq', [this.#o.project, taskId])) {
      if (!this.#intact(row)) refuse('LEDGER_TAMPERED', `event ${String(row['seq'])} changed`);
      const event: Event = { type: row['type'] as EventType, reservationId: row['reservation_id'] as string | null, at: String(row['at']), body: JSON.parse(String(row['body'])) as Event['body'] };
      state = apply(state, taskId, event);
    }
    // A late charge can exceed what a child was given. The parent must see that before the child closes.
    for (const [id, child] of state?.children ?? []) {
      const own = child.open ? this.#load(id) : null;
      if (!own) continue;
      const t = totals(own);
      for (const d of DIMENSIONS) child.amount = { ...child.amount, [d]: Math.max(child.amount[d], t.used[d] + t.reserved[d] + t.children[d]) };
    }
    return state;
  }
}

function eventDigest(row: Row | Record<string, unknown>): Sha256Digest {
  const { digest: _digest, ...rest } = row as Record<string, unknown>;
  return digestOf(rest);
}

/** Event bodies are written only by this file, and their digest is checked before this runs. */
function apply(state: State | null, taskId: string, e: Event): State {
  const b = e.body as any;
  if (e.type === 'opened') {
    return { taskId, parentTaskId: b.parentTaskId, subject: b.subject, budget: b.budget, maxCalls: b.maxCalls, deadline: b.deadline, decision: b.decision, closed: false, children: new Map(), reservations: new Map(), requestDigests: new Map(), settlements: new Map() };
  }
  if (!state) return refuse('LEDGER_TAMPERED', 'an event precedes the opening of its budget');
  const id = e.reservationId ?? '';
  const change = (over: Partial<Reservation>): void => { state.reservations.set(id, { ...state.reservations.get(id)!, ...over }); };
  switch (e.type) {
    case 'renewed': state.decision = b.decision; break;
    case 'closed': state.closed = true; break;
    case 'child_opened': state.children.set(b.childTaskId, { open: true, amount: b.amount }); break;
    case 'child_closed': state.children.set(b.childTaskId, { open: false, amount: b.amount }); break;
    case 'reserved': {
      const { rateCard, holdKey: _, ...r } = b.request as Omit<ReserveRequest, 'rateCard'> & { rateCard: ReserveRequest['rateCard'] | null };
      state.requestDigests.set(id, b.requestDigest);
      state.reservations.set(id, { id, ...r, rateCard: rateCard && { ...rateCard, digest: b.cardDigest }, currency: b.currency, reservedMicros: b.micros, state: 'reserved', reservedAt: e.at, startedAt: null, finishedAt: null, outcome: null, usage: null, actualWallMs: null, billedMicros: null, billedByMeter: null, unresolvedReason: null, evidenceDigest: null, replacedBy: null });
      break;
    }
    case 'started': change({ startedAt: e.at }); break;
    case 'settled':
    case 'unresolved': {
      if (b.digest) state.settlements.set(id, b.digest);
      const seen = b.usage ? { usage: b.usage, outcome: b.outcome, actualWallMs: b.wallMs } : {};
      change({ ...seen, state: e.type, finishedAt: e.at, evidenceDigest: b.evidenceDigest, billedMicros: e.type === 'settled' ? b.micros : null, billedByMeter: b.byMeter ?? null, unresolvedReason: b.reason ?? null });
      break;
    }
    case 'released': change({ state: 'released', finishedAt: e.at, evidenceDigest: b.evidenceDigest, unresolvedReason: null, replacedBy: b.replacedBy ?? null }); break;
  }
  return state;
}

const limitsOf = (b: Budget, maxCalls: number): Totals => ({ costMicros: b.maxCostMicros, inputTokens: b.maxInputTokens, outputTokens: b.maxOutputTokens, wallMs: b.maxWallMs, calls: maxCalls });
const totalsOf = (c: Ceiling, wallMs: number): Totals => ({ costMicros: 0, inputTokens: inputTokens(c) ?? 0, outputTokens: c.output_tokens ?? 0, wallMs, calls: 1 });

function totals(state: State): { limits: Totals; reserved: Totals; used: Totals; children: Totals; available: Totals } {
  const reserved = zero(); const used = zero(); const children = zero();
  for (const r of state.reservations.values()) {
    const ceiling = { ...totalsOf(r.ceiling, r.wallMs), costMicros: r.reservedMicros };
    if (r.state === 'reserved' || r.state === 'unresolved') add(reserved, ceiling);
    // A charge reconciled by amount alone has no usage, so its token and time ceilings stay counted as used.
    else if (r.state === 'settled') {
      const tokens = r.usage ? inputTokens(r.usage) : null;
      add(used, { costMicros: r.billedMicros ?? r.reservedMicros, inputTokens: tokens ?? ceiling.inputTokens, outputTokens: !r.usage || r.usage.output_tokens === null ? ceiling.outputTokens : r.usage.output_tokens ?? 0, wallMs: r.actualWallMs ?? ceiling.wallMs, calls: 1 });
    }
  }
  for (const c of state.children.values()) add(c.open ? children : used, c.amount);
  const limits = limitsOf(state.budget, state.maxCalls);
  const available = { ...limits };
  for (const t of [reserved, used, children]) add(available, t, -1);
  return { limits, reserved, used, children, available };
}

function view(state: State): AccountView {
  const t = totals(state);
  const unresolved = [...state.reservations.values()].filter((r) => r.state === 'unresolved');
  return {
    taskId: state.taskId, parentTaskId: state.parentTaskId, currency: state.budget.currency, closed: state.closed,
    limits: t.limits, reserved: t.reserved, used: t.used, allocatedToChildren: t.children, available: t.available,
    unresolvedMicros: sum(unresolved.map((r) => r.reservedMicros)), unresolvedCount: unresolved.length, overrun: DIMENSIONS.some((d) => t.available[d] < 0),
  };
}

const intentOf = (r: Pick<ReserveRequest, 'operation' | 'inputDigest' | 'model' | 'payer'> | Reservation): string => digestOf([r.operation, r.inputDigest, r.model, r.payer]);

function checkDigest(value: string): void { if (!/^sha256:[0-9a-f]{64}$/.test(value)) refuse('QUANTITY_INVALID', 'evidence needs a digest'); }
function checkUsage(usage: Usage): Usage {
  for (const [meter, quantity] of Object.entries(usage)) {
    if (!(meter in METERS)) refuse('QUANTITY_INVALID', 'unknown meter');
    if (quantity !== null) assertQuantity(quantity, meter);
  }
  return usage;
}
function checkRequest(r: ReserveRequest): ReserveRequest {
  if (r.operation === HOLD_OPERATION) refuse('QUANTITY_INVALID', 'use hold()');
  if (!/^[a-z][a-z0-9_.:-]{0,79}$/.test(r.operation) || !/^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$/.test(r.idempotencyKey) || !/^sha256:[0-9a-f]{64}$/.test(r.inputDigest)) refuse('QUANTITY_INVALID', 'invalid operation, idempotency key or digest');
  if (r.payer !== 'cash' && r.payer !== 'imputed') refuse('QUANTITY_INVALID', 'invalid payer');
  if (!Number.isInteger(r.attempt) || r.attempt < 1) refuse('QUANTITY_INVALID', 'attempt starts at 1');
  if (!Number.isSafeInteger(r.wallMs) || r.wallMs < 1) refuse('QUANTITY_INVALID', 'wallMs must be positive');
  if (Object.keys(r.ceiling).length === 0) refuse('QUANTITY_INVALID', 'a reservation needs at least one meter');
  checkUsage(r.ceiling);
  if (Object.values(r.ceiling).some((q) => q === null || q === undefined)) refuse('QUANTITY_INVALID', 'a ceiling must be known');
  // Copied field by field, so an extra property cannot enter the ledger.
  return { taskId: r.taskId, operation: r.operation, idempotencyKey: r.idempotencyKey, attempt: r.attempt, inputDigest: r.inputDigest, model: r.model, payer: r.payer, rateCard: { id: r.rateCard.id, version: r.rateCard.version }, ceiling: { ...r.ceiling }, wallMs: r.wallMs, ...(r.holdKey === undefined ? {} : { holdKey: r.holdKey }) };
}
