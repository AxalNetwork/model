import { compileSchema } from '#shared';

export const version = 'synthetic-diligence-v1';
export const policy = { version: 'diligence-dev-v1', freshnessDays: 90 } as const;
export const fields = {
  'market-segment': { topic: 'market', label: 'Serviceable market segment', materiality: 'material', values: ['defined-segment', 'unvalidated-segment'] },
  'team-roles': { topic: 'team', label: 'Documented operating roles', materiality: 'material', values: ['roles-documented', 'roles-open'] },
  'technical-validation': { topic: 'technology', label: 'Technical validation', materiality: 'material', values: ['prototype-verified', 'validation-incomplete'] },
  'active-customers': { topic: 'traction', label: 'Active customers', materiality: 'material', values: 'count' },
  'revenue': { topic: 'financials', label: 'Reported revenue', materiality: 'material', values: 'money' },
  'cash-balance': { topic: 'financials', label: 'Period-end cash', materiality: 'material', values: 'money' },
  'cash-inflow': { topic: 'financials', label: 'Monthly cash inflow', materiality: 'material', values: 'money' },
  'cash-outflow': { topic: 'financials', label: 'Monthly cash outflow', materiality: 'material', values: 'money' },
  'sales-model': { topic: 'commercial-model', label: 'Commercial model', materiality: 'context', values: ['subscription', 'usage-based', 'services'] },
  'board-authority': { topic: 'governance', label: 'Board authority record', materiality: 'material', signature: true, values: ['authority-recorded', 'authority-unresolved'] },
  'risk-register': { topic: 'risks', label: 'Risk register and controls', materiality: 'material', values: ['risk-log-reviewed', 'material-control-gap'] },
  'proposed-terms': { topic: 'documentation', label: 'Terms document and execution', materiality: 'material', signature: true, values: 'terms' },
} as const;
export type Field = keyof typeof fields;
export const fieldIds = Object.keys(fields) as Field[];
export type Request = { tenantId: string; caseId: string; entityId: string; roomRevision: string; role: 'investor-reviewer'; purpose: 'ic-draft'; period: string; asOf: string };
export type Value = { kind: 'token'; code: string } | { kind: 'count'; count: number }
  | { kind: 'money'; minorUnits: number; currency: string }
  | { kind: 'terms'; instrument: 'equity' | 'convertible'; minorUnits: number; currency: string };
export type Source = { id: string; revision: string; locator: string };
export type Claim = { tenantId: string; caseId: string; entityId: string; field: Field; period: string; id: string; replaces: string | null;
  observedOn: string; knownOn: string; source: Source; channel: 'verified' | 'management' | 'forecast' | 'unreadable' | 'withdrawn';
  signature: 'signed' | 'unsigned' | 'not-applicable'; value: Value | null;
  support: { entityId: string; field: Field; period: string; value: Value } | null; untrustedText: string | null };
export type Grant = { sourceId: string; revision: string; field: Field; expiresOn: string | null };
export type Room = { status: 'served'; contract: typeof version; request: Request; epoch: string; consent: 'granted' | 'withdrawn';
  read: 'complete' | 'partial'; sharedFields: Field[]; grants: Grant[]; claims: Claim[] }
  | { status: 'denied' | 'absent' | 'unknown' | 'error' };
export interface DiligencePort {
  read(request: Readonly<Request>): Promise<Room>;
  /** Confirm room revision, caller scope, source rights and consent after building a draft. */
  confirm(request: Readonly<Request>, epoch: string): Promise<boolean>;
}

const str = (pattern: string, maxLength: number) => ({ type: 'string', pattern, maxLength });
const id = str('^[A-Za-z0-9][A-Za-z0-9._-]*$', 64);
const month = str('^20[0-9]{2}-(0[1-9]|1[0-2])$', 7);
const day = str('^20[0-9]{2}-(0[1-9]|1[0-2])-[0-9]{2}$', 10);
const currency = str('^[A-Z]{3}$', 3);
const oneOf = (...values: string[]) => ({ enum: values });
const list = (items: object, maxItems: number, uniqueItems = false) => ({ type: 'array', items, maxItems, uniqueItems });
const record = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const amount = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const scope = { tenantId: id, caseId: id, entityId: id };
const request = record({ ...scope, roomRevision: id, role: oneOf('investor-reviewer'), purpose: oneOf('ic-draft'), period: month, asOf: day });
const source = record({ id, revision: id, locator: id });
const field = oneOf(...fieldIds);
const value = { oneOf: [record({ kind: oneOf('token'), code: str('^[a-z][a-z-]+$', 64) }), record({ kind: oneOf('count'), count: amount }),
  record({ kind: oneOf('money'), minorUnits: amount, currency }), record({ kind: oneOf('terms'), instrument: oneOf('equity', 'convertible'), minorUnits: amount, currency })] };

export const requestIssues = compileSchema(request);
export const roomIssues = compileSchema({ oneOf: [record({ status: oneOf('served'), contract: oneOf(version), request, epoch: id,
  consent: oneOf('granted', 'withdrawn'), read: oneOf('complete', 'partial'), sharedFields: list(field, fieldIds.length, true),
  grants: list(record({ sourceId: id, revision: id, field, expiresOn: nullable(day) }), 512), claims: list({ type: 'object' }, 512) }),
  record({ status: oneOf('denied', 'absent', 'unknown', 'error') })] });
export const claimIssues = compileSchema(record({ ...scope, field, period: month, id, replaces: nullable(id), observedOn: day, knownOn: day, source,
  channel: oneOf('verified', 'management', 'forecast', 'unreadable', 'withdrawn'), signature: oneOf('signed', 'unsigned', 'not-applicable'),
  value: nullable(value), support: nullable(record({ entityId: id, field, period: month, value })), untrustedText: nullable({ type: 'string', maxLength: 2000 }) }));

export const entryStates = ['supported', 'management-assertion', 'forecast', 'unsigned', 'stale', 'unreadable', 'reference-mismatch'] as const;
export type EntryState = typeof entryStates[number];
export const gapReasons = ['absent', 'unverified', 'forecast-only', 'unsigned', 'stale', 'unreadable', 'reference-mismatch',
  'conflicting-claims', 'revision-unresolved', 'reported-risk'] as const;
export type Gap = typeof gapReasons[number];
const sentence = { type: 'string', maxLength: 280, minLength: 1 };
const entry = record({ state: oneOf(...entryStates), source: nullable(source), observedOn: day, value: nullable(value) });
export const memoIssues = compileSchema(record({ title: oneOf('Investment committee diligence draft'), policyVersion: oneOf(policy.version),
  status: oneOf('human-review-required'), period: month, asOf: day, contentCoverage: oneOf('evidence-gaps', 'evidence-complete'),
  findings: list(record({ field, topic: oneOf(...new Set(Object.values(fields).map(f => f.topic))), label: sentence,
    materiality: oneOf('material', 'context'), conclusion: oneOf('supported', 'contradicted', 'unresolved'), gap: nullable(oneOf(...gapReasons)),
    entries: list(entry, 512) }), fieldIds.length),
  issues: list(record({ field: nullable(field), materiality: oneOf('material', 'context'), reason: oneOf(...gapReasons, 'room-partial', 'calculation-unavailable'),
    question: sentence, alternativeExplanation: sentence, reviewer: oneOf('diligence-reviewer', 'financial-reviewer', 'document-reviewer') }), fieldIds.length + 2),
  receipts: list(record({ operation: oneOf('runwayMonths'), period: month, currency,
    inputs: list(record({ field, minorUnits: amount, sources: { ...list(source, 512), minItems: 1 } }), 3), resultMonths: amount }), 1),
  alternative: oneOf('Defer consideration pending a human review of the evidence and open questions.') }));

export function isDay(value: string) {
  const t = Date.parse(value);
  return value.length === 10 && Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
