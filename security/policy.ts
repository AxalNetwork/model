import { readFileSync } from 'node:fs';
import { AxalError, compileSchema, deepFreeze, digestOf } from './support.ts';
import type { DataClass, PrincipalType, ResourceType, Role } from './types.ts';

export type Capability = {
  id: string; plane: string; effect: 'read' | 'compute' | 'write'; principals: PrincipalType[]; roles: Role[]; resources: ResourceType[]; dataClasses: DataClass[];
  /** The request must carry a cost and the ledger must accept the reservation. */
  budget: boolean;
  /** The request must carry the current fence of a write lease. */
  fence: boolean;
  /** `exact`: a person must also approve the exact subject of this one use. */
  approval: 'none' | 'exact';
};
export type PolicyDocument = {
  version: string;
  limits: { maxGrantMs: number; maxApprovalMs: number; maxRequestAgeMs: number; maxClockSkewMs: number };
  planes: { id: string; title: string; owner: string; inside: boolean }[];
  dataClasses: DataClass[]; forbiddenDataClasses: DataClass[];
  capabilities: Capability[];
  forbidden: { prefix: string; reason: string }[];
  decisions: { action: string; roles: Role[] }[];
};
export type Policy = PolicyDocument & { digest: string; capability(id: string): Capability | undefined; isForbidden(id: string): boolean };

const strings = { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 80 } };
const text = { type: 'string', minLength: 1, maxLength: 200 };
const ms = { type: 'integer', minimum: 1, maximum: 31 * 86_400_000 };
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const listOf = (properties: Record<string, object>) => ({ type: 'array', minItems: 1, items: closed(properties) });
const roles = { type: 'array', uniqueItems: true, minItems: 1, items: { enum: ['coordinate', 'read', 'write', 'test', 'review', 'approve', 'publish', 'audit'] } };
const issuesOf = compileSchema(closed({
  version: { type: 'string', pattern: '^[a-z0-9][a-z0-9.-]{0,63}$' },
  limits: closed({ maxGrantMs: ms, maxApprovalMs: ms, maxRequestAgeMs: ms, maxClockSkewMs: ms }),
  planes: listOf({ id: text, title: text, owner: text, inside: { type: 'boolean' } }),
  dataClasses: strings, forbiddenDataClasses: strings,
  capabilities: listOf({
    id: { type: 'string', pattern: '^[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+$' }, plane: text, effect: { enum: ['read', 'compute', 'write'] },
    principals: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: ['human', 'agent', 'tool', 'policy', 'system'] } }, roles, resources: strings, dataClasses: strings,
    budget: { type: 'boolean' }, fence: { type: 'boolean' }, approval: { enum: ['none', 'exact'] },
  }),
  forbidden: listOf({ prefix: text, reason: text }),
  decisions: listOf({ action: text, roles }),
}));

/** Validates a policy document. A document that contradicts itself is refused, not interpreted. */
export function parsePolicy(value: unknown): Policy {
  const bad = (why: string): never => { throw new AxalError('POLICY_INVALID', why); };
  const issues = issuesOf(value);
  if (issues.length) bad(issues.map((i) => `${i.path} ${i.message}`).join('; '));
  const doc = deepFreeze(structuredClone(value)) as PolicyDocument;
  const isForbidden = (id: string): boolean => doc.forbidden.some((f) => id === f.prefix || id.startsWith(f.prefix));
  const byId = new Map<string, Capability>();
  for (const c of doc.capabilities) {
    if (byId.has(c.id)) bad(`${c.id}: listed twice`);
    if (isForbidden(c.id)) bad(`${c.id}: is also forbidden`);
    const plane = doc.planes.find((p) => p.id === c.plane);
    if (!plane) { bad(`${c.id}: unknown plane`); continue; }
    if (!plane.inside) bad(`${c.id}: its plane is outside this system`);
    for (const d of c.dataClasses) if (!doc.dataClasses.includes(d)) bad(`${c.id}: data class ${d} is not allowed`);
    if (c.roles.includes('write') && c.dataClasses.includes('sealed_evaluation')) bad(`${c.id}: a writer cannot see sealed evaluations`);
    if (c.roles.includes('approve')) bad(`${c.id}: approving is a decision, not a capability`);
    byId.set(c.id, c);
  }
  for (const d of doc.decisions) if (d.roles.some((r) => r !== 'approve')) bad(`${d.action}: only the approve role decides`);
  return { ...doc, digest: digestOf(doc), capability: (id) => byId.get(id), isForbidden };
}

export const loadPolicy = (): Policy => parsePolicy(JSON.parse(readFileSync(new URL('./policy.v1.json', import.meta.url), 'utf8')));
