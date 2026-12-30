import { compileSchema } from '#shared';

export const version = 'expert-discovery-dev-v1';
export const methods = ['tags', 'evidence', 'semantic'] as const;
export type Method = typeof methods[number];
export const roles = ['advisor', 'operating-partner', 'technical-specialist', 'cofounder'] as const;
export type Role = typeof roles[number];
export const skills = ['delivery', 'reliability', 'accessibility', 'research', 'procurement', 'governance', 'architecture'] as const;
export type Skill = typeof skills[number];
type Language = 'en' | 'fr' | 'es';
type Mode = 'remote' | 'onsite';
export type Scope = { tenant: string; company: string; engagement: string };
export type Source = { id: string; revision: string; locator: string };
export type Money = { currency: string; minorUnits: number };
export type Request = Scope & { actor: string; revision: string; asOf: string; action: 'discover' | 'choose' | 'invite' | 'hire'; limit: number };
export type Goal = {
  roles: Role[]; required: { skill: Skill; minLevel: number }[]; desired: Skill[]; objective: string;
  mode: Mode; languages: Language[]; from: string; through: string; hours: number; budget: Money | null;
};
export type Proof = { skill: Skill; review: 'verified' | 'reviewed' | 'claimed'; level: number; observedOn: string; source: Source };
export type Availability = { state: 'confirmed' | 'unavailable' | 'unknown'; from: string; through: string;
  hours: number | null; observedOn: string; source: Source };
export type Candidate = { id: string; role: Role; tags: Skill[]; proofs: Proof[];
  service: { modes: Mode[]; languages: Language[]; rate: Money | null; observedOn: string; source: Source }; availability: Availability[] };
export type Consent = Scope & { candidateId: string; role: Role; purpose: 'discover'; state: 'granted' | 'revoked'; from: string; until: string };
export type Grant = Scope & { candidateId: string; role: Role; kind: 'service' | 'proof' | 'availability'; source: Source };
export type Snapshot = { status: 'served'; version: typeof version; request: Request; epoch: string;
  access: { actor: string; goalRead: boolean; discover: boolean }; goal: Goal;
  consents: Consent[]; candidates: (Scope & { candidate: Candidate })[]; grants: Grant[] }
  | { status: 'denied' | 'unknown' | 'absent' | 'error' };
export interface Port {
  read(request: Readonly<Request>): Promise<Snapshot>;
  /** Confirms current project authorization, consent and evidence grants for the entire snapshot. */
  confirm(request: Readonly<Request>, epoch: string): Promise<boolean>;
}

const closed = (properties: Record<string, object>) => ({ type: 'object', properties,
  additionalProperties: false, required: Object.keys(properties) });
const oneOf = (...choices: string[]) => ({ enum: choices });
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const list = (items: object, maxItems: number, minItems = 0, uniqueItems = false) => ({ type: 'array', items, maxItems, minItems, uniqueItems });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const id = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' };
const day = { type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' };
const scope = { tenant: id, company: id, engagement: id };
const source = closed({ id, revision: id, locator: id });
const role = oneOf(...roles);
const skill = oneOf(...skills);
const mode = oneOf('remote', 'onsite');
const language = oneOf('en', 'fr', 'es');
const bool = { type: 'boolean' };
const request = closed({ ...scope, actor: id, revision: id, asOf: day, action: oneOf('discover', 'choose', 'invite', 'hire'), limit: integer(1, 20) });
const money = closed({ currency: { type: 'string', pattern: '^[A-Z]{3}$' }, minorUnits: integer(0, Number.MAX_SAFE_INTEGER) });
const goal = closed({
  roles: list(role, roles.length, 1, true), required: list(closed({ skill, minLevel: integer(1, 3) }), skills.length, 1, true),
  desired: list(skill, skills.length, 0, true), objective: { type: 'string', minLength: 1, maxLength: 500 },
  mode, languages: list(language, 3, 0, true), from: day, through: day, hours: integer(1, 160), budget: nullable(money),
});
const proof = closed({ skill, review: oneOf('verified', 'reviewed', 'claimed'), level: integer(1, 3), observedOn: day, source });
const availability = closed({ state: oneOf('confirmed', 'unavailable', 'unknown'), from: day, through: day,
  hours: nullable(integer(0, 160)), observedOn: day, source });
const service = closed({ modes: list(mode, 2, 1, true), languages: list(language, 3, 0, true), rate: nullable(money), observedOn: day, source });
const envelope = { type: 'object' };
const candidate = closed({ id, role, tags: list(skill, skills.length, 0, true), proofs: list(envelope, 30),
  service, availability: list(envelope, 20) });
export const requestIssues = compileSchema(request);
export const snapshotIssues = compileSchema({ oneOf: [closed({ status: oneOf('served'), version: oneOf(version),
  request, epoch: id, access: closed({ actor: id, goalRead: bool, discover: bool }), goal,
  consents: list(envelope, 240), candidates: list(envelope, 240), grants: list(envelope, 6000),
}), closed({ status: oneOf('denied', 'unknown', 'absent', 'error') })] });
export const candidateIssues = compileSchema(candidate);
export const proofIssues = compileSchema(proof);
export const availabilityIssues = compileSchema(availability);
export const consentIssues = compileSchema(closed({ ...scope, candidateId: id, role, purpose: oneOf('discover'),
  state: oneOf('granted', 'revoked'), from: day, until: day }));
export const grantIssues = compileSchema(closed({ ...scope, candidateId: id, role, kind: oneOf('service', 'proof', 'availability'), source }));

const next = oneOf('review-service-brief');
export const resultIssues = compileSchema({ oneOf: [
  closed({ status: oneOf('options-for-review'), method: oneOf(...methods), nextStep: next,
    options: list(closed({ id, role, rank: integer(1, 240),
      evidence: list(closed({ skill, source, level: integer(1, 3), basis: oneOf('required', 'desired', 'objective') }), skills.length, 1),
      serviceBasis: source, availabilityBasis: source, unverifiedDesired: list(skill, skills.length),
      cost: nullable(money),
    }), 240, 1) }),
  closed({ status: oneOf('alternative-for-review'), method: oneOf(...methods), nextStep: next }),
  closed({ status: oneOf('refused', 'unavailable', 'invalid') }),
] });
