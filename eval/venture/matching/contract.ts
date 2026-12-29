import { compileSchema } from '#shared';

export const adapterVersion = 'synthetic-matching-v1';
export const purpose = 'founder-matching';
export const freshnessDays = 90;

export type Scope = { kind: 'page'; id: string; revision: string }
  | { kind: 'shortlist'; id: string; revision: string; ids: string[] };
export type Binding = { tenantId: string; ventureId: string; scope: Scope };
export type Request = Binding & {
  asOf: string;
  stage: string;
  industry: string;
  geography: string;
  cheque: { amount: number; currency: string };
  requiredConditions: string[];
  sourceIds: string[];
  preferences: string[];
  k: number;
};

export type Source = { id: string; revision: string };
export type Observation<T> = {
  source: Source;
  kind: 'mandate' | 'announcement';
  status: 'actual' | 'estimate' | 'plan' | 'conflicted';
  purpose: typeof purpose | 'other';
  rights: 'allowed' | 'denied';
  observedAt: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  value: T;
};
export type Terms = { allow: string[]; exclude: string[]; exhaustive: boolean };
export type Cheque = { basis: 'initial'; currency: string; min: number; max: number }
  | { basis: 'lifetime' | 'worded' };
export type Fields = {
  mandate: 'in-scope' | 'excluded';
  stage: Terms;
  industry: Terms;
  geography: Terms;
  cheque: Cheque;
  conditions: Terms;
  focus: string[];
};
export type Candidate = {
  tenantId: string;
  routeId: string;
  vehicleId: string;
  managerId: string;
  access: 'allowed' | 'denied';
  consent: 'granted' | 'missing' | 'withdrawn';
  facts: { [K in keyof Fields]: Observation<Fields[K]>[] };
};
export type Snapshot = { status: 'served'; contract: typeof adapterVersion; binding: Binding;
  epoch: string; servedIds: string[]; rows: Candidate[] }
  | { status: 'denied' | 'absent' | 'unknown' | 'error' };
/** The two reads belong to the capability adapter. The final check covers access, scope and evidence rights. */
export interface MatchingPort {
  read(request: Readonly<Request>): Promise<Snapshot>;
  confirm(request: Readonly<Request>, epoch: string): Promise<boolean>;
}

const string = (pattern: string, maxLength = 64) => ({ type: 'string', pattern, maxLength });
const id = string('^[A-Za-z0-9][A-Za-z0-9._-]*$');
const term = string('^[a-z0-9][a-z0-9-]*$');
const geography = string('^(country:[A-Z]{2}|region:[a-z0-9][a-z0-9-]*)$');
const currency = string('^[A-Z]{3}$', 3);
const timestamp = string('^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$', 24);
const oneOf = (...values: string[]) => ({ enum: values });
const list = (items: object, maxItems: number, uniqueItems = false) => ({ type: 'array', items, maxItems, uniqueItems });
const record = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const scopeFields = { id, revision: id };
const scope = { oneOf: [record({ kind: oneOf('page'), ...scopeFields }), record({ kind: oneOf('shortlist'), ...scopeFields,
  ids: { ...list(id, 25, true), minItems: 1 } })] };
const binding = { tenantId: id, ventureId: id, scope };
const amount = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const terms = (item: object) => record({ allow: list(item, 32, true), exclude: list(item, 32, true), exhaustive: { type: 'boolean' } });
const cheque = { oneOf: [record({ basis: oneOf('initial'), currency, min: amount, max: amount }), record({ basis: oneOf('lifetime', 'worded') })] };
const observation = (value: object) => list(record({ source: record({ id, revision: id }), kind: oneOf('mandate', 'announcement'),
  status: oneOf('actual', 'estimate', 'plan', 'conflicted'), purpose: oneOf(purpose, 'other'), rights: oneOf('allowed', 'denied'),
  observedAt: timestamp, effectiveFrom: timestamp, effectiveTo: { anyOf: [timestamp, { type: 'null' }] }, value }), 32);

export const requestIssues = compileSchema(record({ ...binding, asOf: timestamp, stage: term, industry: term, geography,
  cheque: record({ amount, currency }), requiredConditions: list(term, 16, true), sourceIds: list(id, 64, true),
  preferences: list(term, 16, true), k: { type: 'integer', minimum: 1, maximum: 10 } }));
export const snapshotIssues = compileSchema({ oneOf: [record({ status: oneOf('served'), contract: oneOf(adapterVersion),
  binding: record(binding), epoch: id, servedIds: list(id, 100, true), rows: list({ type: 'object' }, 100) }),
  record({ status: oneOf('denied', 'absent', 'unknown', 'error') })] });
export const candidateIssues = compileSchema(record({ tenantId: id, routeId: id, vehicleId: id, managerId: id,
  access: oneOf('allowed', 'denied'), consent: oneOf('granted', 'missing', 'withdrawn'), facts: record({
    mandate: observation(oneOf('in-scope', 'excluded')), stage: observation(terms(term)), industry: observation(terms(term)),
    geography: observation(terms(geography)), cheque: observation(cheque), conditions: observation(terms(term)), focus: observation(list(term, 32, true)),
  }) }));

export function instant(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
}
