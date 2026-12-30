import { compileSchema } from '#shared';

export const version = 'synthetic-advisory-v1';
export const policy = { version: 'advisory-dev-v1', evidenceAgeDays: 60 } as const;
export const topicPolicy = {
  discovery: { metric: 'interviews-completed', label: 'Completed discovery interviews', intents: ['new-prospects', 'existing-users'] },
  activation: { metric: 'completion-bps', label: 'Onboarding completion (basis points)', intents: ['first-session', 'repeat-session'] },
  operations: { metric: 'open-handoffs', label: 'Open internal handoffs', intents: ['sales-handoff', 'delivery-handoff'] },
} as const;
export type Topic = keyof typeof topicPolicy;
export type Stage = 'validate' | 'build' | 'grow';
export const topicIds = Object.keys(topicPolicy) as Topic[];
export const methods = ['template', 'retrieval'] as const;
export type Method = typeof methods[number];
export type Scope = { tenantId: string; ventureId: string; engagementId: string };
export type Request = Scope & { advisorId: string; revision: string; topic: Topic; period: string; asOf: string;
  role: 'advisor' | 'other'; action: 'prepare-draft' | 'schedule' | 'contact' | 'publish' | 'sign' | 'professional-decision' | 'accept-deliverable' };
export type Source = { id: string; revision: string; locator: string };
export type Assignment = { founderId: string; assigneeId: string; licence: 'active' | 'revoked'; licenceFrom: string; licenceUntil: string;
  state: 'active' | 'cancelled' | 'completed'; booking: 'confirmed' | 'unscheduled' | 'cancelled'; consent: 'granted' | 'withdrawn';
  topics: Topic[]; expertise: Topic[]; stage: Stage; period: string; availableFrom: string; availableUntil: string; reviewBy: string;
  agendaMinutes: number; workMinutes: number; source: Source };
export type Grant = { source: Source; topic: Topic; kind: 'goal' | 'evidence'; expiresOn: string | null };
export type Goal = Scope & { id: string; topic: Topic; intent: string; state: 'approved' | 'draft' | 'withdrawn';
  approvedBy: string; approvedOn: string; source: Source };
export type Datum = { kind: 'metric'; name: string; value: number } | { kind: 'decision'; value: 'review-before-trial' | 'trial-permitted' }
  | { kind: 'unreadable' | 'withdrawn' };
export type Evidence = Scope & { topic: Topic; period: string; key: 'metric' | 'decision'; id: string; replaces: string | null;
  observedOn: string; knownOn: string; source: Source; datum: Datum; untrustedText: string | null };
export type Snapshot = { status: 'served'; contract: typeof version; request: Request; epoch: string; assignment: Assignment;
  grants: Grant[]; goals: Goal[]; evidence: Evidence[] } | { status: 'denied' | 'absent' | 'unknown' | 'error' };
export interface AdvisoryPort {
  read(request: Readonly<Request>): Promise<Snapshot>;
  /** Confirm the authenticated caller, licence, scope revision, consent and source rights. */
  confirm(request: Readonly<Request>, epoch: string): Promise<boolean>;
}

const str = (pattern: string, maxLength: number) => ({ type: 'string', pattern, maxLength });
const id = str('^[A-Za-z0-9][A-Za-z0-9._-]*$', 64);
const month = str('^20[0-9]{2}-(0[1-9]|1[0-2])$', 7);
const day = str('^20[0-9]{2}-(0[1-9]|1[0-2])-[0-9]{2}$', 10);
const oneOf = (...values: string[]) => ({ enum: values });
const list = (items: object, maxItems: number, uniqueItems = false) => ({ type: 'array', items, maxItems, uniqueItems });
const record = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const scope = { tenantId: id, ventureId: id, engagementId: id };
const topic = oneOf(...topicIds);
const stage = oneOf('validate', 'build', 'grow');
const source = record({ id, revision: id, locator: id });
const request = record({ ...scope, advisorId: id, revision: id, topic, period: month, asOf: day, role: oneOf('advisor', 'other'),
  action: oneOf('prepare-draft', 'schedule', 'contact', 'publish', 'sign', 'professional-decision', 'accept-deliverable') });
const assignment = record({ founderId: id, assigneeId: id, licence: oneOf('active', 'revoked'), licenceFrom: day, licenceUntil: day,
  state: oneOf('active', 'cancelled', 'completed'), booking: oneOf('confirmed', 'unscheduled', 'cancelled'), consent: oneOf('granted', 'withdrawn'),
  topics: list(topic, 3, true), expertise: list(topic, 3, true), stage, period: month, availableFrom: day, availableUntil: day, reviewBy: day,
  agendaMinutes: integer(0, 60), workMinutes: integer(0, 480), source });
const goalIntent = oneOf(...Object.values(topicPolicy).flatMap(item => [...item.intents]));
const data = { oneOf: [record({ kind: oneOf('metric'), name: oneOf(...Object.values(topicPolicy).map(p => p.metric)), value: integer(0, 10_000_000) }),
  record({ kind: oneOf('decision'), value: oneOf('review-before-trial', 'trial-permitted') }), record({ kind: oneOf('unreadable', 'withdrawn') })] };
export const requestIssues = compileSchema(request);
export const snapshotIssues = compileSchema({ oneOf: [record({ status: oneOf('served'), contract: oneOf(version), request, epoch: id, assignment,
  grants: list(record({ source, topic, kind: oneOf('goal', 'evidence'), expiresOn: nullable(day) }), 256),
  goals: list({ type: 'object' }, 32), evidence: list({ type: 'object' }, 128) }), record({ status: oneOf('denied', 'absent', 'unknown', 'error') })] });
export const goalIssues = compileSchema(record({ ...scope, id, topic, intent: goalIntent, state: oneOf('approved', 'draft', 'withdrawn'), approvedBy: id, approvedOn: day, source }));
export const evidenceIssues = compileSchema(record({ ...scope, topic, period: month, key: oneOf('metric', 'decision'), id, replaces: nullable(id),
  observedOn: day, knownOn: day, source, datum: data, untrustedText: nullable({ type: 'string', maxLength: 2000 }) }));

const text = { type: 'string', minLength: 1, maxLength: 320 };
const citations = list(source, 128);
const framework = record({ code: id, label: text, kind: oneOf('proposal'), rationale: text, sources: citations, workMinutes: integer(0, 480) });
export const draftIssues = compileSchema(record({ status: oneOf('draft-for-founder-review'), policyVersion: oneOf(policy.version), method: oneOf(...methods),
  topic, stage, scopeBasis: source, mode: oneOf('preparation', 'clarification'), asOf: day, goal: nullable(record({ id, intent: goalIntent, source })),
  agenda: list(record({ item: text, minutes: integer(1, 60), sources: citations }), 4),
  questions: list(record({ priority: integer(1, 3), question: text, sources: citations }), 6),
  facts: list(record({ key: oneOf('metric', 'decision'), period: month, datum: data, sources: { ...citations, minItems: 1 } }), 2),
  gaps: list(record({ key: oneOf('metric', 'decision', 'goal', 'availability'), reason: text }), 4),
  framework: nullable(framework), alternative: nullable(framework), deliverable: nullable(record({ title: text, outline: { ...list(text, 4), minItems: 1 },
    criteria: { ...list(text, 4), minItems: 1 },
    owner: oneOf('advisor'), review: oneOf('founder-review-required'), sources: citations })),
  followUp: nullable(record({ owner: oneOf('advisor'), proposedReviewBy: day, action: oneOf('prepare-for-founder-review'), estimatedMinutes: integer(0, 480) })),
  ownerReview: { ...list(text, 4), minItems: 1 },
}));

export const sourceKey = (s: Source) => `${s.id}/${s.revision}/${s.locator}`;
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export function isDay(value: string) {
  const t = Date.parse(value);
  return value.length === 10 && Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}
