/** Offline fixture interface. The host owns authentication and synthetic grants. */
import { compileSchema, digestOf } from '#shared';
import { assertCapabilitySnapshot, EVIDENCE_VERSION, PERSONAS, type CapabilitySnapshot, type GoalEvidence, type Persona } from './capabilities.ts';

export interface EvidenceQuery {
  version: typeof EVIDENCE_VERSION;
  snapshot: string;
  id: string;
  actor: string;
  role: Persona;
  tenant: string;
  project: string;
  grant: string;
}
export interface Observation {
  id: string;
  /** Link id in the exact capability evidence chain. */
  source: string;
  revision: string;
  value: number | 'recorded' | 'suggested';
}
type ScopedResponse = { request: string; version: typeof EVIDENCE_VERSION };
export type SyntheticProductResponse = ScopedResponse & (
  { state: 'present'; kind: GoalEvidence; observations: Observation[] } |
  { state: 'absent' | 'unknown' | 'error' | 'denied' }
);
export interface CapabilityReader {
  /** Consult the trusted actor, current project grant and snapshot. Do not derive permission from input strings. */
  permitted(query: Readonly<EvidenceQuery>): Promise<boolean>;
  read(query: Readonly<EvidenceQuery>): Promise<unknown>;
}
export type EvidenceRead =
  | { state: 'present'; kind: GoalEvidence; snapshot: string; observations: Observation[] }
  | { state: 'absent' | 'denied' | 'error' }
  | { state: 'unknown'; reason: 'stale-snapshot' | 'incomplete-chain' | 'source-unavailable' };

const id = { type: 'string', pattern: '^syn-[a-z0-9][a-z0-9-]{0,62}$(?![\\s\\S])' };
const digest = { type: 'string', pattern: '^sha256:[a-f0-9]{64}$(?![\\s\\S])' };
const isQuery = compileSchema({
  type: 'object', additionalProperties: false,
  required: ['version', 'snapshot', 'id', 'actor', 'role', 'tenant', 'project', 'grant'],
  properties: { version: { const: EVIDENCE_VERSION }, snapshot: digest, id: { type: 'string', maxLength: 63 },
    role: { enum: PERSONAS }, actor: id, tenant: id, project: id, grant: id },
});
const common = { request: digest, version: { const: EVIDENCE_VERSION } };
const isResponse = compileSchema({
  oneOf: [
    { type: 'object', additionalProperties: false, required: ['state', 'request', 'version'],
      properties: { ...common, state: { enum: ['absent', 'unknown', 'error', 'denied'] } } },
    { type: 'object', additionalProperties: false, required: ['state', 'request', 'version', 'kind', 'observations'],
      properties: {
        ...common, state: { const: 'present' }, kind: { enum: ['goal-snapshot', 'decision-packet'] },
        observations: { type: 'array', minItems: 1, maxItems: 32, items: {
          type: 'object', additionalProperties: false, required: ['id', 'source', 'revision', 'value'],
          properties: { id, source: { type: 'string', minLength: 1, maxLength: 2048 }, revision: id,
            value: { oneOf: [{ type: 'integer', minimum: 0, maximum: 1000000000 }, { enum: ['recorded', 'suggested'] }] } },
        } },
      } },
  ],
});

/** `current` is prepared by the trusted local graph host. This function accepts untrusted queries and fixture replies. */
export async function readCapability(current: CapabilitySnapshot, input: unknown, host: CapabilityReader): Promise<EvidenceRead> {
  const denied = { state: 'denied' } as const;
  try {
    assertCapabilitySnapshot(current);
    if (isQuery(input).length) return denied;
    const query = Object.freeze(structuredClone(input) as EvidenceQuery);
    const capability = current.capabilities.find(one => one.selector.id === query.id);
    if (!capability || capability.selector.persona !== query.role || await host.permitted(query) !== true) return denied;
    if (query.snapshot !== current.digest) return { state: 'unknown', reason: 'stale-snapshot' };
    if (capability.readiness !== 'synthetic-read') return { state: 'unknown', reason: 'incomplete-chain' };
    const raw = await host.read(query);
    if (await host.permitted(query) !== true) return denied;
    if (isResponse(raw).length) return { state: 'error' };
    const response = structuredClone(raw) as SyntheticProductResponse;
    if (response.request !== digestOf(query)) return denied;
    if (response.state === 'unknown') return { state: 'unknown', reason: 'source-unavailable' };
    if (response.state !== 'present') return { state: response.state };
    const sources = new Set(capability.links.filter(one => one.step === 'statement' && one.edge === 'reads' && !one.ambiguity).map(one => one.id));
    if (response.kind !== capability.selector.evidence || response.observations.some(one => !sources.has(one.source)) ||
        new Set(response.observations.map(one => one.id)).size !== response.observations.length) return { state: 'error' };
    return { state: 'present', kind: response.kind, observations: response.observations, snapshot: current.digest };
  } catch {
    return { state: 'error' };
  }
}
