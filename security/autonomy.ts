import { readFileSync } from 'node:fs';
import { decisionRefusal, deriveId, isUtc, nowUtc, parseUtc, type Clock } from '#shared';
import type { PolicyEngine } from './engine.ts';
import { isSafePath } from './engine.ts';
import { AxalError, compileSchema, deepFreeze, digestOf } from './support.ts';

export type AutonomyAction = 'autonomy.activate' | 'autonomy.run';
/** A contract of its own, so that work without a person can never arrive as one more line in the main policy. */
export type AutonomyPolicy = {
  schemaVersion: 'axal.autonomy-policy/1'; version: string;
  /** Version 1 cannot say anything else. Switching it on needs a new schema version, a review and a decision of the owner. */
  execution: false;
  environments: string[]; resources: string[];
  actions: { action: AutonomyAction; roles: 'approve'[]; maxMs: number; maxUses: number }[];
};
/** What a person approves: this action, on this resource, here, for this long. The decision names the binding's digest. */
export type AutonomyBinding = {
  schemaVersion: 'axal.autonomy-binding/1'; project: string; taskId: string; sourceSha: string; policyVersion: string; autonomyVersion: string;
  action: AutonomyAction; resource: string; environment: string;
  /** The exact activation or operation in the register of #30. */
  subjectDigest: string;
  actorId: string; maxUses: number; notBefore: string; expiresAt: string;
};
/** What is about to happen, from the engine that would do it. */
export type AutonomyUse = Pick<AutonomyBinding, 'action' | 'resource' | 'environment' | 'subjectDigest' | 'actorId' | 'taskId' | 'sourceSha'> & { uses: number };
export type AutonomyProblem =
  | 'AUTONOMY_DISABLED' | 'BINDING_INVALID' | 'POLICY_CHANGED' | 'ACTION_UNKNOWN' | 'ACTION_MISMATCH' | 'RESOURCE_NOT_PERMITTED' | 'RESOURCE_MISMATCH' | 'ENVIRONMENT_NOT_PERMITTED' | 'ENVIRONMENT_MISMATCH'
  | 'SUBJECT_CHANGED' | 'ACTOR_MISMATCH' | 'TASK_MISMATCH' | 'NOT_YET_VALID' | 'EXPIRED' | 'TOO_LONG' | 'TOO_MANY_USES' | 'EXHAUSTED' | 'APPROVAL_UNKNOWN' | 'APPROVAL_REVOKED' | 'APPROVAL_INVALID' | 'DECIDER_NOT_ALLOWED' | 'PRINCIPAL_REVOKED';

const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const word = { type: 'string', pattern: '^[a-z0-9][a-z0-9._:/-]{0,199}$' };
const ACTION = { enum: ['autonomy.activate', 'autonomy.run'] };
const count = (maximum: number) => ({ type: 'integer', minimum: 1, maximum });
const many = (items: object) => ({ type: 'array', minItems: 1, uniqueItems: true, items });
const policyIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.autonomy-policy/1' }, version: word, execution: { const: false }, environments: many({ enum: ['synthetic', 'local'] }), resources: many({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]*/$' }),
  actions: many(closed({ action: ACTION, roles: { const: ['approve'] }, maxMs: count(7 * 86_400_000), maxUses: count(1000) })),
}));
const D = 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs';
const bindingIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.autonomy-binding/1' }, project: { $ref: `${D}/Project` }, taskId: { $ref: `${D}/TaskId` }, sourceSha: { $ref: `${D}/SourceSha` }, policyVersion: { $ref: `${D}/PolicyVersion` }, autonomyVersion: word,
  action: ACTION, resource: word, environment: word, subjectDigest: { $ref: `${D}/Digest` }, actorId: { $ref: `${D}/ActorId` }, maxUses: count(1000), notBefore: { $ref: `${D}/Timestamp` }, expiresAt: { $ref: `${D}/Timestamp` },
}));

export function parseAutonomyPolicy(value: unknown): AutonomyPolicy {
  const issues = policyIssues(value);
  if (issues.length) throw new AxalError('POLICY_INVALID', issues.map((i) => `${i.path} ${i.message}`).join('; '), { issues });
  const policy = structuredClone(value) as AutonomyPolicy;
  if (new Set(policy.actions.map((a) => a.action)).size !== policy.actions.length) throw new AxalError('POLICY_INVALID', 'an action is listed twice');
  return deepFreeze(policy);
}
export const loadAutonomyPolicy = (): AutonomyPolicy => parseAutonomyPolicy(JSON.parse(readFileSync(new URL('./autonomy.v1.json', import.meta.url), 'utf8')));

/** What the signed decision has to name. */
export const autonomySubject = (binding: AutonomyBinding): { kind: 'Artifact'; id: string; digest: string } => { const digest = digestOf(binding); return { kind: 'Artifact', id: deriveId('art', 'autonomy', digest), digest }; };

/**
 * Every reason why this use may not happen now. An empty list would be a permission, and version 1 never returns one,
 * because `execution` is false. Call it again before each effect: revoking the decision, its signer, the actor or the
 * whole project, which anybody may do, shows up at once.
 */
export function autonomyProblems(o: { engine: PolicyEngine; policy: AutonomyPolicy; clock: Clock }, use: AutonomyUse, binding: unknown, decisionId: string): AutonomyProblem[] {
  const { engine, policy, clock } = o;
  const found = new Set<AutonomyProblem>();
  const must = (ok: boolean, code: AutonomyProblem): void => { if (!ok) found.add(code); };
  // Read as a value, so that a later schema version cannot switch this on by accident.
  must((policy.execution as unknown) === true && policy.schemaVersion !== 'axal.autonomy-policy/1', 'AUTONOMY_DISABLED');
  let invalid = true;
  try { invalid = bindingIssues(binding).length > 0; } catch { /* a value that no schema can read */ }
  if (invalid) return [...found, 'BINDING_INVALID'];
  const b = binding as AutonomyBinding, now = nowUtc(clock);
  if (![b.notBefore, b.expiresAt].every(isUtc) || b.expiresAt <= b.notBefore || !isSafePath(b.resource)) return [...found, 'BINDING_INVALID'];

  must(b.policyVersion === engine.policy.version && b.autonomyVersion === policy.version, 'POLICY_CHANGED');
  must(b.action === use.action, 'ACTION_MISMATCH');
  must(b.resource === use.resource, 'RESOURCE_MISMATCH');
  must(b.environment === use.environment, 'ENVIRONMENT_MISMATCH');
  must(b.subjectDigest === use.subjectDigest, 'SUBJECT_CHANGED');
  must(b.actorId === use.actorId, 'ACTOR_MISMATCH');
  must(b.project === engine.project && b.taskId === use.taskId && b.sourceSha === use.sourceSha, 'TASK_MISMATCH');
  must(policy.environments.includes(use.environment), 'ENVIRONMENT_NOT_PERMITTED');
  must(policy.resources.some((r) => use.resource.startsWith(r) && use.resource.length > r.length), 'RESOURCE_NOT_PERMITTED');
  must(now >= b.notBefore, 'NOT_YET_VALID');
  must(now < b.expiresAt, 'EXPIRED');
  must(Number.isSafeInteger(use.uses) && use.uses >= 0 && use.uses < b.maxUses, 'EXHAUSTED');
  const actor = engine.directory.get(use.actorId);
  must(actor?.active === true && !engine.isRevoked('principal', use.actorId), 'PRINCIPAL_REVOKED');

  const rule = policy.actions.find((a) => a.action === use.action);
  if (!rule) return [...found, 'ACTION_UNKNOWN'];
  must(b.maxUses <= rule.maxUses, 'TOO_MANY_USES');

  const known = engine.usableDecision(decisionId);
  if (!known.ok) return [...found, known.code === 'APPROVAL_UNKNOWN' ? 'APPROVAL_UNKNOWN' : known.code === 'APPROVAL_REVOKED' ? 'APPROVAL_REVOKED' : 'APPROVAL_INVALID'];
  const { decision } = known, { id, digest } = autonomySubject(b);
  const refusal = decisionRefusal(decision, { subject: { id, digest, project: b.project } as Parameters<typeof decisionRefusal>[1]['subject'], action: use.action, policyVersion: engine.policy.version, now });
  must(refusal !== 'EXPIRED', 'EXPIRED');
  must(refusal === null || refusal === 'EXPIRED', 'APPROVAL_INVALID');
  must(decision.taskId === b.taskId && decision.sourceSha === b.sourceSha, 'TASK_MISMATCH');
  // Counted from the decision, whose time is tied to its signature. The binding's own times are only claims.
  must(parseUtc(b.expiresAt) - parseUtc(decision.createdAt) <= rule.maxMs, 'TOO_LONG');
  const decider = engine.directory.get(decision.actor.id);
  must(!!decider?.active && decision.actor.type === 'human' && rule.roles.some((r) => decider.roles.includes(r)) && decision.actor.id !== use.actorId && decision.requestedBy !== decision.actor.id && decider.controller !== actor?.controller, 'DECIDER_NOT_ALLOWED');
  return [...found];
}
