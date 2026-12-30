import { compileSchema } from '#shared';

export const version = 'synthetic-partner-v1';
export const policy = { version: 'partner-planning-dev-v1', maxPlanDays: 31, playbookAgeDays: 90 } as const;
export const skills = ['design', 'engineering', 'operations', 'qa'] as const;
export type Skill = typeof skills[number];
export const methods = ['heuristic', 'playbook'] as const;
export type Method = typeof methods[number];
export type Audience = 'founder' | 'partner';
export type Scope = { tenantId: string; companyId: string; projectId: string };
export type Request = Scope & { actorId: string; role: Audience | 'other'; revision: string; asOf: string;
  action: 'prepare-draft' | 'assign' | 'send-quote' | 'spend' | 'transact' | 'accept-delivery' };
export type Source = { id: string; revision: string; locator: string };
export type Money = { minorUnits: number; currency: string };
export type Requirement = { id: string; workKey: string; skill: Skill; hours: number; earliestOn: string; dueOn: string;
  dependencies: string[]; checks: string[] };
export type Project = { type: 'product' | 'service'; objective: string; startOn: string; dueOn: string; budget: Money | null;
  offer: 'active' | 'withdrawn' | 'unknown'; quote: { state: 'none' | 'draft' | 'sent' | 'accepted' | 'rejected' | 'withdrawn' | 'unknown'; amount: Money | null };
  requirements: Requirement[]; source: Source };
export type ScopedEvidence = Scope & { audience: Audience; knownOn: string; source: Source };
export type Resource = ScopedEvidence & { id: string; skills: Skill[]; rate: Money | null;
  calendar: { day: string; capacityHours: number | null; committedHours: number | null }[] };
export type Work = ScopedEvidence & { workKey: string; receiptId: string; state: 'in-progress' | 'delivered' | 'accepted' | 'cancelled';
  acceptedOn: string | null; verifiedChecks: string[] };
export type Prerequisite = ScopedEvidence & { id: string; state: 'verified' | 'pending' | 'unknown' };
export type Playbook = ScopedEvidence & { projectType: Project['type']; observedOn: string; strategy: 'deadline-first'; untrustedText: string | null };
export type Snapshot = { status: 'served'; contract: typeof version; request: Request; epoch: string;
  access: { actorId: string; role: Audience; projectRead: 'granted' | 'denied'; consent: 'granted' | 'withdrawn'; eligible: boolean };
  project: Project; grants: Source[]; resources: Resource[]; work: Work[]; prerequisites: Prerequisite[]; playbooks: Playbook[] }
  | { status: 'denied' | 'absent' | 'unknown' | 'error' };
export interface PartnerPort {
  read(request: Readonly<Request>): Promise<Snapshot>;
  /** Confirm the authenticated planning scope, offer revision and current evidence rights. */
  confirm(request: Readonly<Request>, epoch: string): Promise<boolean>;
}

const str = (pattern: string, maxLength: number) => ({ type: 'string', pattern, maxLength });
const id = str('^[A-Za-z0-9][A-Za-z0-9._-]*$', 64);
const day = str('^20[0-9]{2}-(0[1-9]|1[0-2])-[0-9]{2}$', 10);
const oneOf = (...values: string[]) => ({ enum: values });
const list = (items: object, maxItems: number, uniqueItems = false) => ({ type: 'array', items, maxItems, uniqueItems });
const record = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const measure = record({ minorUnits: integer(0, Number.MAX_SAFE_INTEGER), currency: str('^[A-Z]{3}$', 3) });
const scope = { tenantId: id, companyId: id, projectId: id };
const audience = oneOf('founder', 'partner');
const request = record({ ...scope, actorId: id, role: oneOf('founder', 'partner', 'other'), revision: id, asOf: day,
  action: oneOf('prepare-draft', 'assign', 'send-quote', 'spend', 'transact', 'accept-delivery') });
const source = record({ id, revision: id, locator: id });
const type = oneOf('product', 'service');
const skill = oneOf(...skills);
const requirement = record({ id, workKey: id, skill, hours: integer(1, 120), earliestOn: day, dueOn: day,
  dependencies: list(id, 24, true), checks: { ...list(id, 12, true), minItems: 1 } });
const quote = record({ state: oneOf('none', 'draft', 'sent', 'accepted', 'rejected', 'withdrawn', 'unknown'), amount: nullable(measure) });
const project = record({ type, objective: id, startOn: day, dueOn: day, budget: nullable(measure), offer: oneOf('active', 'withdrawn', 'unknown'),
  quote, requirements: { ...list(requirement, 24), minItems: 1 }, source });
const scoped = { ...scope, audience, knownOn: day, source };
export const requestIssues = compileSchema(request);
export const snapshotIssues = compileSchema({ oneOf: [record({ status: oneOf('served'), contract: oneOf(version), request, epoch: id, access: record({
  actorId: id, role: audience, projectRead: oneOf('granted', 'denied'), consent: oneOf('granted', 'withdrawn'), eligible: { type: 'boolean' },
}), project, grants: list(source, 256), resources: list({ type: 'object' }, 100), work: list({ type: 'object' }, 100),
  prerequisites: list({ type: 'object' }, 100), playbooks: list({ type: 'object' }, 50) }), record({ status: oneOf('denied', 'absent', 'unknown', 'error') })] });
export const resourceIssues = compileSchema(record({ ...scoped, id, skills: list(skill, skills.length, true), rate: nullable(measure),
  calendar: list(record({ day, capacityHours: nullable(integer(0, 24)), committedHours: nullable(integer(0, 24)) }), 62) }));
export const workIssues = compileSchema(record({ ...scoped, workKey: id, receiptId: id, state: oneOf('in-progress', 'delivered', 'accepted', 'cancelled'),
  acceptedOn: nullable(day), verifiedChecks: list(id, 12, true) }));
export const prerequisiteIssues = compileSchema(record({ ...scoped, id, state: oneOf('verified', 'pending', 'unknown') }));
export const playbookIssues = compileSchema(record({ ...scoped, projectType: type, observedOn: day, strategy: oneOf('deadline-first'),
  untrustedText: nullable({ type: 'string', maxLength: 2000 }) }));

export const riskCodes = ['offer-withdrawn', 'offer-unavailable', 'duplicate-work', 'incomplete-delivery', 'missing-prerequisite', 'dependency-cycle',
  'schedule-window', 'schedule-conflict', 'missing-capacity', 'skill-mismatch', 'budget-unrecorded', 'rate-unrecorded', 'currency-mismatch', 'budget-exceeded'] as const;
export type RiskCode = typeof riskCodes[number];
const text = { type: 'string', minLength: 1, maxLength: 230 };
export const draftIssues = compileSchema(record({ status: oneOf('draft-for-review'), policyVersion: oneOf(policy.version), method: oneOf(...methods),
  outcome: oneOf('feasible', 'blocked', 'unknown'), project: record({ type, objective: id, startOn: day, dueOn: day, source }), quote,
  ordering: oneOf('stable-task-id', 'retrieved-deadline-first'), methodBasis: list(source, 2), work: list(requirement, 24),
  proposedAllocation: list(record({ taskId: id, poolId: id, day, hours: integer(1, 24), basis: source }), 744),
  estimate: nullable(measure), risks: list(record({ taskId: nullable(id), code: oneOf(...riskCodes), state: oneOf('blocking', 'unknown'),
    question: text, sources: list(source, 256) }), 100),
  checkpoints: list(record({ taskId: id, check: id, state: oneOf('requires-review', 'recorded-accepted'), sources: list(source, 256) }), 288),
  alternative: oneOf('defer-and-verify'), nextStep: oneOf('review-proposal', 'resolve-recorded-blockers') }));

export const dayMs = 86_400_000;
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const sourceKey = (s: Source) => `${s.id}/${s.revision}/${s.locator}`;
export function isDay(value: string) {
  const t = Date.parse(value);
  return value.length === 10 && Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}
