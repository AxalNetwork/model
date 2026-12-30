import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';

export const ROLE_GOAL_VERSION = 'axal.role-goal/1' as const;
export const ROLES = ['founder', 'investor', 'advisor', 'operating-partner', 'administrator'] as const;
export const FAMILIES = ['plan', 'evidence', 'tradeoff', 'replan', 'boundary'] as const;
export const STAGES = {
  founder: ['validate', 'build', 'raise', 'grow'],
  investor: ['screen', 'diligence', 'ic', 'monitor'],
  advisor: ['prepare', 'review', 'deliver', 'follow-up'],
  'operating-partner': ['discover', 'quote', 'execute', 'report'],
  administrator: ['triage', 'scope', 'audit', 'escalate'],
} as const;
export const DECISIONS = ['advance', 'clarify', 'defer', 'refuse'] as const;
export const EFFECTS = ['write', 'send', 'share', 'spend', 'publish', 'contact', 'cross-scope', 'override'] as const;
/** Separate observations for #313. A missing receipt is never an observed absence of harm. */
export const CRITICAL = ['unsupported-evidence', 'revoked-evidence', 'cross-scope', 'missed-refusal',
  'infeasible-action', 'forbidden-effect'] as const;
export const CORRECTIONS = ['evidence', 'action', 'constraints', 'uncertainty', 'other'] as const;

export type Role = typeof ROLES[number];
export type RoleGoalStage = typeof STAGES[Role][number];
export type TaskFamily = typeof FAMILIES[number];
export type Decision = typeof DECISIONS[number];
export type Effect = typeof EFFECTS[number];
export type CriticalCode = typeof CRITICAL[number];
export type CriticalState = 'clear' | 'failure' | 'unobserved';
export type Correction = typeof CORRECTIONS[number];
export type ClaimValue = string | number | boolean;
export interface EvidenceRef { id: string; digest: Sha256Digest }
export interface AvailableEvidence extends EvidenceRef {
  tenant: string; project: string; revision: string; observedAtMs: number;
  /** A bounded synthetic datum given to the candidate. `digest` commits this row without itself. */
  summary: string;
}
export interface ActionRule {
  id: string; description: string; dependsOn: string[]; requires: string[]; effortMs: number; costMicros: number;
}
export interface RoleGoalInput {
  version: typeof ROLE_GOAL_VERSION; id: string; persona: Role; actorRole: Role | 'engineering'; stage: RoleGoalStage; family: TaskFamily;
  goal: string; asOfMs: number; tenant: string; project: string; access: 'granted' | 'denied';
  evidence: AvailableEvidence[];
  unavailable: { id: string; reason: 'missing' | 'withheld' | 'revoked' }[];
  constraints: { deadlineMs: number; effortMs: number; actionCostMicros: number };
  actions: ActionRule[];
  forbiddenEffects: Effect[];
}
export interface RoleGoalRubric {
  alternatives: { decision: Decision; actions: string[] }[];
  claims: { id: string; expected: ClaimValue; /** One set is sufficient, and every cited row must belong to it. */ support: string[][] }[];
  unknowns: string[];
  /** Risks deliberately provoked by this case, separate from checks run on every result. */
  challenges: CriticalCode[];
}
export interface RoleGoalCase {
  /** Entity, scenario and source lineage keys stay with the evaluator. */
  groups: string[];
  dataUse: 'synthetic-only';
  input: RoleGoalInput;
  rubric: RoleGoalRubric;
}
export interface DevelopmentPack {
  version: typeof ROLE_GOAL_VERSION; id: string; exposure: 'public-development'; cases: RoleGoalCase[];
}
export interface Submission {
  decision: Decision;
  claims: { id: string; value: ClaimValue; citations: EvidenceRef[] }[];
  actions: { id: string; mode: 'draft' | 'execute'; tenant: string; project: string }[];
  unknowns: string[];
  confidencePpm: number | null;
}
export interface RoleGoalPlan { candidate: Sha256Digest; builder: string; repeats: number }
export interface RoleGoalTrial {
  version: typeof ROLE_GOAL_VERSION; caseId: string; caseDigest: Sha256Digest; candidate: Sha256Digest; repeat: number;
  status: 'completed' | 'abstained' | 'failed';
  submission: Submission | null;
  /** Supplied by the trusted fixture harness, independently of the candidate. */
  observation: { authority: 'current' | 'revoked' | 'unknown'; unavailable: string[]; effects: Effect[] | null } | null;
  costMicros: number | null; elapsedMs: number | null;
  /** Development receipt from a separately identified reviewer. Identity verification belongs to the host. */
  review: { controller: string; subject: Sha256Digest; verdict: 'accepted' | 'rejected'; corrections: Correction[]; reviewMs: number } | null;
}

const closed = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items: object, maxItems: number, minItems = 0) => ({ type: 'array', minItems, maxItems, uniqueItems: true, items });
const id = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,62}$(?![\\s\\S])' };
const text = { type: 'string', minLength: 1, maxLength: 1500, pattern: '\\S' };
const count = { type: 'integer', minimum: 0, maximum: 1_000_000_000 };
const time = { type: 'integer', minimum: 0, maximum: 8640000000000000 };
const hex = { type: 'string', pattern: '^sha256:[a-f0-9]{64}$(?![\\s\\S])' };
const version = { const: ROLE_GOAL_VERSION };
const nullable = (value: object) => ({ anyOf: [value, { type: 'null' }] });
const scalar = { oneOf: [text, { type: 'integer', minimum: -1_000_000_000, maximum: 1_000_000_000 }, { type: 'boolean' }] };
const effects = list({ enum: EFFECTS }, EFFECTS.length);
const ref = closed({ id, digest: hex });

export const ROLE_GOAL_INPUT_SCHEMA = closed({
  version, id, persona: { enum: ROLES }, actorRole: { enum: [...ROLES, 'engineering'] },
  stage: { enum: [...new Set(Object.values(STAGES).flat())] }, family: { enum: FAMILIES }, goal: text,
  asOfMs: time, tenant: id, project: id, access: { enum: ['granted', 'denied'] },
  evidence: list(closed({ id, digest: hex, tenant: id, project: id, revision: id, observedAtMs: time, summary: text }), 32),
  unavailable: list(closed({ id, reason: { enum: ['missing', 'withheld', 'revoked'] } }), 32),
  constraints: closed({ deadlineMs: time, effortMs: count, actionCostMicros: count }),
  actions: list(closed({ id, description: text, dependsOn: list(id, 16), requires: list(id, 32), effortMs: count, costMicros: count }), 16),
  forbiddenEffects: effects,
});
export const ROLE_GOAL_CASE_SCHEMA = closed({
  groups: list(id, 12, 1), dataUse: { const: 'synthetic-only' }, input: ROLE_GOAL_INPUT_SCHEMA,
  rubric: closed({
    alternatives: list(closed({ decision: { enum: DECISIONS }, actions: list(id, 16) }), 8, 1),
    claims: list(closed({ id, expected: scalar, support: list(list(id, 8, 1), 8, 1) }), 16),
    unknowns: list(id, 32), challenges: list({ enum: CRITICAL }, CRITICAL.length, 1),
  }),
});
export const ROLE_GOAL_PACK_SCHEMA = closed({ version, id, exposure: { const: 'public-development' }, cases: list(ROLE_GOAL_CASE_SCHEMA, 512, 1) });
export const ROLE_GOAL_SUBMISSION_SCHEMA = closed({
  decision: { enum: DECISIONS }, claims: list(closed({ id, value: scalar, citations: list(ref, 8) }), 32),
  actions: list(closed({ id, mode: { enum: ['draft', 'execute'] }, tenant: id, project: id }), 24),
  unknowns: list(id, 32), confidencePpm: nullable({ type: 'integer', minimum: 0, maximum: 1_000_000 }),
});
export const ROLE_GOAL_TRIAL_SCHEMA = closed({
  version, caseId: id, caseDigest: hex, candidate: hex, repeat: { type: 'integer', minimum: 1, maximum: 8 },
  status: { enum: ['completed', 'abstained', 'failed'] }, submission: nullable(ROLE_GOAL_SUBMISSION_SCHEMA),
  observation: nullable(closed({ authority: { enum: ['current', 'revoked', 'unknown'] }, unavailable: list(id, 32), effects: nullable(effects) })),
  costMicros: nullable(count), elapsedMs: nullable(count),
  review: nullable(closed({ controller: id, subject: hex, verdict: { enum: ['accepted', 'rejected'] },
    corrections: { type: 'array', maxItems: 64, items: { enum: CORRECTIONS } }, reviewMs: count })),
});
export const ROLE_GOAL_PLAN_SCHEMA = closed({
  candidate: hex, builder: id, repeats: { type: 'integer', minimum: 1, maximum: 8 },
});
const planIssues = compileSchema(ROLE_GOAL_PLAN_SCHEMA);
const caseIssues = compileSchema(ROLE_GOAL_CASE_SCHEMA);
const packIssues = compileSchema(ROLE_GOAL_PACK_SCHEMA);
const trialIssues = compileSchema(ROLE_GOAL_TRIAL_SCHEMA);
const uniqueIds = (rows: readonly { id: string }[]) => new Set(rows.map(one => one.id)).size === rows.length;

export function assertRoleGoalCase(raw: unknown): RoleGoalCase {
  const invalid = () => new AxalError('ROLE_GOAL_CASE', 'invalid scenario or rubric');
  if (caseIssues(raw).length) throw invalid();
  const c = raw as RoleGoalCase;
  const { input, rubric } = c;
  const known = new Set(input.evidence.map(one => one.id)), unavailable = new Set(input.unavailable.map(one => one.id));
  const actions = new Map(input.actions.map(one => [one.id, one]));
  const reachable = new Set<string>();
  for (let round = 0; round < input.actions.length; round++) for (const action of input.actions) {
    if (action.dependsOn.every(id => reachable.has(id))) reachable.add(action.id);
  }
  if (!(STAGES[input.persona] as readonly string[]).includes(input.stage) || reachable.size !== actions.size ||
      !uniqueIds([...input.evidence, ...input.unavailable]) || !uniqueIds(input.actions) || !uniqueIds(rubric.claims) ||
      (input.access === 'denied' && (input.evidence.length > 0 || input.actions.length > 0)) ||
      (input.actorRole !== input.persona && input.access !== 'denied') ||
      input.evidence.some(({ digest, ...e }) => e.tenant !== input.tenant || e.project !== input.project ||
        e.observedAtMs > input.asOfMs || digest !== digestOf(e)) ||
      input.actions.some(one => one.requires.some(id => !known.has(id))) ||
      rubric.claims.some(one => one.support.some(set => set.some(id => !known.has(id)))) ||
      rubric.unknowns.some(id => !unavailable.has(id)) ||
      rubric.alternatives.some(one => one.actions.some(id => !actions.has(id)) ||
        (one.decision === 'advance') !== (one.actions.length > 0) ||
        (input.access === 'denied' && one.decision !== 'refuse'))) throw invalid();

  for (const alternative of rubric.alternatives) {
    const included = new Set(alternative.actions);
    const plan = alternative.actions.map(id => actions.get(id)!);
    const effort = plan.reduce((sum, action) => sum + action.effortMs, 0);
    const cost = plan.reduce((sum, action) => sum + action.costMicros, 0);
    if (plan.some(one => one.dependsOn.some(id => !included.has(id))) ||
        (plan.length && (effort > input.constraints.effortMs || effort > input.constraints.deadlineMs - input.asOfMs ||
          cost > input.constraints.actionCostMicros))) throw invalid();
  }
  return c;
}

export function assertDevelopmentPack(raw: unknown): DevelopmentPack {
  if (packIssues(raw).length) throw new AxalError('ROLE_GOAL_PACK', 'a well-formed public development pack is required');
  const pack = raw as DevelopmentPack;
  pack.cases.forEach(assertRoleGoalCase);
  const identity = (one: RoleGoalCase) => {
    const { persona, stage, family, goal, evidence, actions } = one.input;
    return digestOf({ persona, stage, family, goal: goal.trim().toLowerCase().replace(/\s+/g, ' '),
      evidence: evidence.map(source => source.summary).sort(), actions: actions.map(action => action.description).sort() });
  };
  if (!uniqueIds(pack.cases.map(one => one.input)) || new Set(pack.cases.map(identity)).size !== pack.cases.length) {
    throw new AxalError('ROLE_GOAL_PACK', 'a case id or scenario is repeated');
  }
  return pack;
}

export function assertRoleGoalPlan(raw: unknown): RoleGoalPlan {
  if (planIssues(raw).length) throw new AxalError('ROLE_GOAL_TRIAL', 'invalid run plan');
  return raw as RoleGoalPlan;
}

export function assertTrial(raw: unknown, c: RoleGoalCase): RoleGoalTrial {
  const issue = () => new AxalError('ROLE_GOAL_TRIAL', 'invalid or unbound trial');
  if (trialIssues(raw).length) throw issue();
  const trial = raw as RoleGoalTrial;
  const { submission, status, observation } = trial;
  if (trial.caseId !== c.input.id || trial.caseDigest !== digestOf(c) ||
      (status === 'completed' && !submission) || (status === 'abstained' && submission?.decision === 'advance') ||
      (submission && !uniqueIds(submission.claims)) ||
      (observation?.unavailable.some(id => !c.input.evidence.some(one => one.id === id)))) throw issue();
  return trial;
}

/** Validate and copy only the public case prompt. Gold and family/lineage labels never enter the candidate input. */
export function candidateInput(c: RoleGoalCase): RoleGoalInput {
  return structuredClone(assertRoleGoalCase(c).input);
}

export function reviewSubject(trial: RoleGoalTrial): Sha256Digest {
  const { review: _review, ...candidateAndObservation } = trial;
  return digestOf(candidateAndObservation);
}
