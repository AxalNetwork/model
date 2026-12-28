import { AxalError, decisionRefusal, deriveId, nowUtc, validateRecord, type Clock, type Database, type Decision, type Migration } from '#shared';

/** One exact set of model files. `manifestDigest` covers every file, the tokenizer and the settings (#6, #11). */
export type ModelPin = { modelId: string; revision: string; manifestDigest: string };
/** Digest of what is on disk now, or null when it is missing. Owned by #11. */
export type Measure = (pin: ModelPin) => string | null;
type Deciders = { mayDecide(actorId: string, action: string): boolean; isAuthentic(decision: Decision): boolean };

export const pinSubject = (pin: ModelPin, project: string): { id: string; digest: string; project: string } => ({ id: deriveId('art', 'model', pin.modelId, pin.revision, pin.manifestDigest), digest: pin.manifestDigest, project });

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'pins', sql: 'CREATE TABLE operations_pins (seq INTEGER PRIMARY KEY AUTOINCREMENT, model_id TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL, decision TEXT NOT NULL, at TEXT NOT NULL, withdrawn TEXT) STRICT' }, { id: 2, name: 'withdrawn_at', sql: 'ALTER TABLE operations_pins ADD COLUMN withdrawn_at TEXT' }];

/** A snapshot does not know which model was withdrawn after it. So after a restore every model needs a new decision. */
export function closeRestoredPins(db: Database, clock: Clock): void {
  if (!db.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'operations_pins'")) return;
  db.migrate('operations_models', MIGRATIONS);
  db.run("UPDATE operations_pins SET withdrawn = 'RESTORED', withdrawn_at = ? WHERE withdrawn IS NULL", [nowUtc(clock)]);
}

/** Which model may run. A pin needs a `model.pin` decision, and is measured again before every use. */
export class ModelPins {
  readonly #db: Database;
  readonly #o: { clock: Clock; project: string; policyVersion: string; deciders: Deciders; measure: Measure };
  constructor(db: Database, options: { clock: Clock; project: string; policyVersion: string; deciders: Deciders; measure: Measure }) {
    db.migrate('operations_models', MIGRATIONS);
    this.#db = db;
    this.#o = options;
  }

  pin(pin: ModelPin, decision: Decision): void {
    const refusal = this.#refusal(pin, decision) ?? this.#problem(pin);
    if (refusal) throw new AxalError(refusal, 'the model cannot be pinned');
    if (this.#withdrawnSince(pin, decision)) throw new AxalError('REAUTHORIZATION_REQUIRED', 'this model was withdrawn after the decision');
    this.#db.run('INSERT INTO operations_pins (model_id, revision, digest, decision, at) VALUES (?, ?, ?, ?, ?)', [pin.modelId, pin.revision, pin.manifestDigest, JSON.stringify(decision), nowUtc(this.#o.clock)]);
  }
  /** The pinned model, or a refusal. It never falls back to another model on its own. */
  current(): ModelPin {
    const row = this.#rows()[0];
    if (!row) throw new AxalError('NO_MODEL', 'no model is pinned');
    const refusal = this.#refusal(row.pin, row.decision) ?? (this.#withdrawnSince(row.pin, row.decision) ? 'REAUTHORIZATION_REQUIRED' : null) ?? this.#problem(row.pin);
    if (refusal) throw new AxalError(refusal, 'the pinned model cannot be used');
    return row.pin;
  }
  /**
   * Goes back to the last pin that is still approved and unchanged, and withdraws every newer one.
   * With no such pin it withdraws them all and throws: no model is safer than the rejected one.
   */
  rollback(reasonCode: string): ModelPin {
    const found = this.#db.transaction(() => {
      const [active, ...older] = this.#rows();
      if (!active) throw new AxalError('NO_MODEL', 'no model is pinned');
      const target = older.find((r) => r.pin.manifestDigest !== active.pin.manifestDigest && this.#refusal(r.pin, r.decision) === null && !this.#withdrawnSince(r.pin, r.decision) && this.#problem(r.pin) === null);
      this.#db.run('UPDATE operations_pins SET withdrawn = ?, withdrawn_at = ? WHERE seq > ? AND withdrawn IS NULL', [reasonCode, nowUtc(this.#o.clock), target?.seq ?? 0]);
      return target;
    });
    if (!found) throw new AxalError('NO_ROLLBACK_TARGET', 'no earlier model is still approved and unchanged, so none is pinned now');
    return found.pin;
  }

  #rows(): { seq: number; pin: ModelPin; decision: Decision }[] {
    return this.#db.all('SELECT * FROM operations_pins WHERE withdrawn IS NULL ORDER BY seq DESC').map((r) => ({ seq: Number(r['seq']), pin: { modelId: String(r['model_id']), revision: String(r['revision']), manifestDigest: String(r['digest']) }, decision: JSON.parse(String(r['decision'])) as Decision }));
  }
  /** Whoever approves files that were taken out of service must know that, so the decision has to be newer. The same files can have several pins. */
  #withdrawnSince(pin: ModelPin, decision: Decision): boolean {
    const last = this.#db.get('SELECT max(coalesce(withdrawn_at, at)) AS at FROM operations_pins WHERE digest = ? AND withdrawn IS NOT NULL', [pin.manifestDigest])?.['at'];
    return typeof last === 'string' && decision.createdAt <= last;
  }
  #refusal(pin: ModelPin, decision: Decision): string | null {
    const { project, policyVersion, clock, deciders } = this.#o;
    if (!validateRecord(decision, { project, kind: 'Decision' }).ok) return 'DECISION_INVALID';
    const refusal = decisionRefusal(decision, { subject: pinSubject(pin, project), action: 'model.pin', policyVersion, now: nowUtc(clock) });
    if (refusal) return refusal;
    try { return deciders.mayDecide(decision.actor.id, 'model.pin') === true && deciders.isAuthentic(decision) === true ? null : 'NOT_APPROVED'; } catch { return 'AUTHORITY_UNAVAILABLE'; }
  }
  #problem(pin: ModelPin): string | null {
    let found: string | null;
    try { found = this.#o.measure(pin); } catch { found = null; }
    if (found === null) return 'MODEL_MISSING';
    return found === pin.manifestDigest ? null : 'MODEL_CHANGED';
  }
}
