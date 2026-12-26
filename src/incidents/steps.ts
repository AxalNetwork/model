/**
 * What people and supervised tools did about an incident: one append-only list beside the evidence.
 * A step is a record, not evidence. It never opens, recovers or closes an incident; only observations do.
 */
import { AxalError, canonicalize, compileSchema, isUtc, scanValue } from '#shared';

export const STEP_TYPES = ['detected', 'repeated', 'diagnosed', 'proposed', 'approved', 'rejected', 'executed', 'verified', 'recovered', 'closed', 'expired', 'blocked'] as const;
export interface IncidentStep {
  /** The same id can arrive twice after a crash. It is one step. */
  id: string;
  incident: string;
  at: string;
  type: (typeof STEP_TYPES)[number];
  /** A fixed code such as `WITHIN_LIMIT`, never a sentence. */
  code: string;
  /** The person who decided. Needed for `approved` and `rejected`, and null when no person acted. */
  actor: string | null;
  /** Ids of observations, or digests of other records. */
  evidence: string[];
}
/** The port. A connector takes this interface and never a class, so it can run without this module. */
export interface IncidentTimeline { append(step: IncidentStep): void; read(incident: string): IncidentStep[] }

const check = compileSchema({
  type: 'object', additionalProperties: false, required: ['id', 'incident', 'at', 'type', 'code', 'actor', 'evidence'],
  properties: {
    id: { type: 'string', pattern: '^[a-z]{2,8}_[0-9a-f]{32}$' }, incident: { type: 'string', pattern: '^inc_[0-9a-f]{32}$' }, at: { type: 'string', maxLength: 24 }, type: { enum: STEP_TYPES },
    code: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,63}$' }, actor: { anyOf: [{ type: 'string', pattern: '^human:[a-z0-9][a-z0-9._-]{0,79}$' }, { type: 'null' }] },
    evidence: { type: 'array', maxItems: 100, uniqueItems: true, items: { type: 'string', pattern: '^(obs_[0-9a-f]{32}|sha256:[0-9a-f]{64})$' } },
  },
});

/** In memory. `known` says which incidents exist, so a step cannot start one. */
export class MemoryTimeline implements IncidentTimeline {
  readonly #steps = new Map<string, IncidentStep>();
  readonly #known: (incident: string) => boolean;
  constructor(known: (incident: string) => boolean) { this.#known = known; }
  append(step: IncidentStep): void {
    const refuse = (code: string, why: string): never => { throw new AxalError(code, why); };
    if (check(step).length || !isUtc(step.at) || scanValue(step).length) refuse('STEP_INVALID', 'the step is not valid');
    if ((step.type === 'approved' || step.type === 'rejected') && step.actor === null) refuse('STEP_WITHOUT_PERSON', 'only a person can decide');
    if (!this.#known(step.incident)) refuse('INCIDENT_UNKNOWN', 'there is no such incident');
    const before = this.#steps.get(step.id);
    if (before && canonicalize(before) !== canonicalize(step)) refuse('STEP_CONFLICT', 'another step has this id, and a step cannot be changed');
    if (!before) this.#steps.set(step.id, structuredClone(step));
  }
  read(incident: string): IncidentStep[] {
    return [...this.#steps.values()].filter((step) => step.incident === incident).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1)).map((step) => structuredClone(step));
  }
}
