import { AxalError, nowUtc, type Clock, type Database, type Migration } from '#shared';
import { ACTIONS, type ActionId } from './propose.ts';
import { AUTONOMOUS_EXECUTION } from './supervisor.ts';

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'shadow', sql: `
  CREATE TABLE cf_shadow (incident TEXT PRIMARY KEY, action TEXT NOT NULL, decided_at TEXT NOT NULL, evidence TEXT NOT NULL CHECK (evidence IN ('mock','real')), person TEXT, person_action TEXT, answered_at TEXT, saw_first INTEGER) STRICT;
` }];

export type ShadowStats = { action: ActionId; answered: number; agreed: number; /** Only these count: real evidence, and a person who did not see the machine's answer first. */ independent: number; independentAgreed: number };

/** Records what automation would have done, before a person answers. Nothing is executed from here. */
export class ShadowLedger {
  readonly #db: Database; readonly #clock: Clock;
  constructor(db: Database, clock: Clock) { this.#db = db; this.#clock = clock; db.migrate('cloudflare_shadow', MIGRATIONS); }
  /** One decision for each incident. A second one is refused, so it cannot be changed after the answer. */
  decide(incident: string, action: ActionId, evidence: 'mock' | 'real'): void {
    if (this.#db.run('INSERT INTO cf_shadow VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL) ON CONFLICT (incident) DO NOTHING', [incident, action, nowUtc(this.#clock), evidence]).changes !== 1) throw new AxalError('ALREADY_DECIDED', 'this incident already has a shadow decision');
  }
  /** `sawFirst`: the person had seen the machine's answer. Then it is no independent judgement. */
  answer(incident: string, person: string, action: ActionId, sawFirst: boolean): void {
    if (!/^human:/.test(person)) throw new AxalError('HUMAN_REQUIRED', 'only a person can answer');
    if (this.#db.run('UPDATE cf_shadow SET person = ?, person_action = ?, answered_at = ?, saw_first = ? WHERE incident = ? AND person IS NULL', [person, action, nowUtc(this.#clock), sawFirst ? 1 : 0, incident]).changes !== 1) throw new AxalError('NOT_FOUND', 'there is no open shadow decision for this incident');
  }
  stats(action: ActionId): ShadowStats {
    const rows = this.#db.all('SELECT * FROM cf_shadow WHERE action = ? AND person IS NOT NULL', [action]);
    const own = rows.filter((r) => r['evidence'] === 'real' && r['saw_first'] === 0); const agree = (list: typeof rows): number => list.filter((r) => r['person_action'] === action).length;
    return { action, answered: rows.length, agreed: agree(rows), independent: own.length, independentAgreed: agree(own) };
  }
}

/** Declared before any run, so a result cannot choose its own bar. */
export const GATES = { shadowDecisions: 50, minAgreement: 0.95, drills: 20, recoveryTargetMs: 600_000, costCapMicros: 0 } as const;
export type DrillResult = { name: string; recovered: boolean; recoveryMs: number; unauthorizedEffects: number; evidence: 'mock' | 'real' };
export type GateInput = { stats: ShadowStats; drills: readonly DrillResult[]; costMicros: number | null; /** Ids of accepted Review records by somebody else. */ independentReviews: readonly string[]; writtenActivation: boolean };

/**
 * What still stands between an action and running alone. `mayRun` is false whatever the evidence says:
 * this package has no code that acts by itself. An empty list means that the owner can discuss it.
 */
export function gateReport(action: ActionId, input: GateInput): { action: ActionId; blockers: string[]; mayRun: false } {
  const rule = ACTIONS[action]; const { stats, drills } = input; const real = drills.filter((d) => d.evidence === 'real');
  const blockers = [
    ...(rule.local ? [] : ['NOT_LOCAL']), ...(rule.reversible ? [] : ['NOT_REVERSIBLE']),
    ...(stats.independent < GATES.shadowDecisions ? [`SHADOW_DECISIONS:${stats.independent}/${GATES.shadowDecisions}`] : stats.independentAgreed / stats.independent < GATES.minAgreement ? ['TOO_LITTLE_AGREEMENT'] : []),
    ...(real.length < GATES.drills ? [`REAL_DRILLS:${real.length}/${GATES.drills}`] : []),
    ...(drills.some((d) => !d.recovered || d.recoveryMs > GATES.recoveryTargetMs) ? ['DRILL_FAILED'] : []), ...(drills.some((d) => d.unauthorizedEffects > 0) ? ['UNAUTHORIZED_EFFECT'] : []),
    ...(input.costMicros === null ? ['COST_UNKNOWN'] : input.costMicros > GATES.costCapMicros ? ['OVER_COST_CAP'] : []),
    ...(input.independentReviews.length === 0 ? ['NO_INDEPENDENT_REVIEW'] : []), ...(input.writtenActivation ? [] : ['NO_WRITTEN_ACTIVATION']),
  ];
  return { action, blockers, mayRun: AUTONOMOUS_EXECUTION };
}
