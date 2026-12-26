import { existsSync, readFileSync } from 'node:fs';
import { AxalError, compileSchema } from '#shared';
import { SPECIALTIES, SPECIALTY_RULES, type Specialty } from '../../src/inference/index.ts';

export type Capability = { id: Specialty; measures: string[]; cases: string[]; grader: string | null; metrics: string[]; gap: string };
export type CapabilityRow = Capability & { profile: string | null; /** `no_cases`: nothing to measure with. `public_only`: cases exist, and they cannot qualify a model. */ state: 'no_cases' | 'public_only'; /** Nobody measured a model yet. */ measured: null };
const text = { type: 'string', minLength: 1, maxLength: 300 };
const list = (minItems: number): object => ({ type: 'array', minItems, uniqueItems: true, items: text });
const properties = { id: { enum: [...SPECIALTIES] }, measures: list(1), cases: list(0), grader: { anyOf: [text, { type: 'null' }] }, metrics: list(1), gap: text };
const issues = compileSchema({
  type: 'object', additionalProperties: false, required: ['schemaVersion', 'note', 'specialties'],
  properties: { schemaVersion: { const: 'axal.specialty-capabilities/1' }, note: text, specialties: { type: 'array', items: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } } },
});
const root = new URL('../../', import.meta.url);

/** One row for each kind of work, in the order of the gateway. A named path that does not exist is an error, not a gap. */
export function capabilityRows(value: unknown): CapabilityRow[] {
  const bad = (why: string): never => { throw new AxalError('CAPABILITIES_INVALID', why); };
  const found = issues(value);
  if (found.length) bad(`${found[0]!.path} ${found[0]!.message}`);
  const all = (value as { specialties: Capability[] }).specialties;
  if (all.length !== SPECIALTIES.length || SPECIALTIES.some((s, i) => all[i]!.id !== s)) bad('each specialty needs exactly one row, in the order of the gateway');
  return all.map((c) => {
    for (const p of [...c.cases, ...(c.grader ? [c.grader] : [])]) if (!existsSync(new URL(p, root))) bad(`${c.id}: ${p} does not exist`);
    if ((c.cases.length > 0) !== (c.grader !== null)) bad(`${c.id}: cases need a grader, and a grader needs cases`);
    return { ...c, profile: SPECIALTY_RULES[c.id].profile, state: c.cases.length ? 'public_only' : 'no_cases', measured: null };
  });
}
export const loadCapabilities = (): CapabilityRow[] => capabilityRows(JSON.parse(readFileSync(new URL('./capabilities.json', import.meta.url), 'utf8')));
