import { AxalError, digestOf, type Clock, type Sha256Digest } from '#shared';
import { TASK_CLASSES, type TaskClass } from './contract.ts';
import { ModelRegistry } from './registry.ts';
import { SPECIALTY_RULES, type Specialty } from './specialty.ts';
import { verifiedVentureMapping, type VentureMappingAuthority } from './venture-mapping.ts';

export type { VentureMappingAuthority, VentureMappingDecision } from './venture-mapping.ts';

/** The parts of a planner profile (`profiles/profiles.json`) that matter here. The planner's own type fits. */
export type PlannerProfile = { id: string; role: string; taskTypes: readonly string[]; context: readonly string[]; tools: readonly string[]; models: readonly string[]; writeScopes: readonly string[] };
/** Mapping diagnostic for engineering preflights other than the venture workflow rehearsal. */
export type TaskMapping = { profileId: string; taskType: string; taskClass: TaskClass; decisionId: string };
export type PreflightInput = {
  specialty: Specialty;
  /** The profile that would ask. Null when the planner has none with that name. */
  profile: PlannerProfile | null;
  /** What the planner calls the task. */
  taskType: string;
  mapping: TaskMapping | null;
  /** The answer of the policy engine, and the revision that was in force then. Null: nobody asked. */
  policy: { decision: 'permit' | 'deny'; code: string | null; revision: string } | null;
  policyRevision: string;
  /** The project that asks, and the commit that is current now. */
  project: string; commit: string;
  /** What the model would read. `permitted` is the current answer of the rights check, null when nobody asked. */
  sources: readonly { id: string; permitted: boolean | null; project: string; commit: string }[];
  /** The model that would answer, by its exact digest. Null while none was chosen. */
  model: { id: string; digest: Sha256Digest } | null;
  registry: ModelRegistry; hardwareProfile: string;
};
export type GateId = 'profile' | 'profile_scope' | 'task' | 'policy' | 'sources' | 'model' | 'qualification' | 'route';
export type Gate = { gate: GateId; met: boolean; /** Null when the gate is met. */ code: string | null; detail: string };
export type Preflight = {
  schemaVersion: 'axal.specialty-preflight/1'; specialty: Specialty; gates: Gate[]; open: GateId[];
  /** True means that nothing here is in the way. It is no permission: the gateway asks everything again for each request. */
  clear: boolean; grants: 'nothing'; at: string; digest: Sha256Digest;
};

/**
 * Which planner tasks have a class of their own in the gateway. `planning` has none: no planner task has that name, so
 * somebody has to decide which one stands for it. It is never taken for a task that happens to be allowed.
 */
const PLANNER_TASKS: Partial<Record<TaskClass, readonly string[]>> = { triage: ['diagnosis'], code_change: ['change'], code_review: ['review'] };

/**
 * Says for one kind of work what stands between a request and a real model. It is a pure function of its inputs: it starts
 * no runtime, sends nothing, books nothing and changes no registry. Every gate is reported, not only the first.
 */
export function specialtyPreflight(i: PreflightInput, clock: Clock, authority?: VentureMappingAuthority): Preflight { return look(i, false, clock, authority); }
function look(i: PreflightInput, assumed: boolean, clock: Clock, authority?: VentureMappingAuthority): Preflight {
  const rule = Object.hasOwn(SPECIALTY_RULES, i.specialty) ? SPECIALTY_RULES[i.specialty] : undefined;
  const gates: Gate[] = [];
  const add = (gate: GateId, problem: readonly [string, string] | null, ok: string): void => { gates.push({ gate, met: problem === null, code: problem?.[0] ?? null, detail: problem?.[1] ?? ok }); };
  const p = i.profile, now = clock.nowMs();

  add('profile', p ? null : ['PROFILE_MISSING', 'the planner has no such profile'], `${p?.id} exists`);
  add('profile_scope', !p ? ['PROFILE_MISSING', 'there is no profile to look at'] : scopeProblem(p, rule?.capability, i.specialty), 'it reads, and it may use a local model');
  add('task', assumed && i.profile?.taskTypes.includes(i.taskType) ? null : taskProblem(i, rule?.taskClass, now, authority), `${i.taskType} stands for ${rule?.taskClass}`);
  add('policy', !i.policy ? ['POLICY_NOT_ASKED', 'the policy engine was not asked'] : i.policy.revision !== i.policyRevision ? ['POLICY_CHANGED', 'the answer belongs to another revision of the policy'] : i.policy.decision !== 'permit' ? ['POLICY_DENIED', i.policy.code ?? 'denied'] : null, 'permitted by the revision in force');
  const denied = i.sources.filter((s) => s.permitted !== true);
  add('sources', !i.sources.length ? ['SOURCES_MISSING', 'no source was named'] : denied.some((s) => s.permitted === false) ? ['SOURCE_DENIED', `${denied.filter((s) => s.permitted === false).length} of ${i.sources.length} sources may not be used`] : denied.length ? ['SOURCE_UNKNOWN', `nobody checked ${denied.length} of ${i.sources.length} sources`]
    : i.sources.some((s) => s.project !== i.project) ? ['SOURCE_OF_ANOTHER_PROJECT', 'a source belongs to another project'] : i.sources.some((s) => s.commit !== i.commit) ? ['SOURCE_STALE', 'a source was read at another commit'] : null, `${i.sources.length} sources are permitted`);
  add('model', modelProblem(i, now), 'the registered model with current rights');
  add('qualification', qualificationProblem(i, rule?.taskClass, now), 'measured, reviewed and current for this work on this machine');
  add('route', !rule ? ['SPECIALTY_UNKNOWN', 'the gateway does not know this work'] : rule.profile === null ? ['ROUTE_DISABLED', 'the gateway refuses this work on purpose, whatever the other gates say'] : p && rule.profile !== p.id ? ['ROUTE_OF_ANOTHER_PROFILE', `the gateway expects ${rule.profile}`] : null, 'the gateway accepts this work');

  const open = gates.filter((g) => !g.met).map((g) => g.gate);
  const body = { schemaVersion: 'axal.specialty-preflight/1' as const, specialty: i.specialty, gates, open, clear: open.length === 0, grants: 'nothing' as const, at: new Date(now).toISOString() };
  return { ...body, digest: digestOf(body) };
}

export type Rehearsal = {
  schemaVersion: 'axal.preflight-rehearsal/1'; origin: 'synthetic'; /** The real report. The assumption changes nothing in it. */ today: Preflight;
  assumed: { profileId: string; taskType: string; taskClass: TaskClass; decided: false };
  /** The gates as they would look if somebody decided this. */ gates: Gate[]; open: GateId[];
  /** Never true: an assumption is no decision. */ clear: false; grants: 'nothing'; digest: Sha256Digest;
};
/**
 * Shows what would remain if somebody decided that `taskType` stands for the class of this work. It works with scripted models only
 * and gives no mapping back, so nobody can take the assumption for a decision.
 */
export function rehearseMapping(i: PreflightInput, taskType: string, clock: Clock): Rehearsal {
  if (i.registry.models().some((m) => m.entry.locality !== 'synthetic')) throw new AxalError('REHEARSAL_REFUSED', 'a registry with a real model is not for an assumption');
  const taskClass = Object.hasOwn(SPECIALTY_RULES, i.specialty) ? SPECIALTY_RULES[i.specialty].taskClass : undefined;
  if (!i.profile || !taskClass) throw new AxalError('REHEARSAL_REFUSED', 'there is no profile or no such work');
  const assumed = { profileId: i.profile.id, taskType, taskClass };
  const { gates, open } = look({ ...i, taskType, mapping: null }, true, clock);
  const body = { schemaVersion: 'axal.preflight-rehearsal/1' as const, origin: 'synthetic' as const, today: specialtyPreflight(i, clock), assumed: { ...assumed, decided: false as const }, gates, open, clear: false as const, grants: 'nothing' as const };
  return { ...body, digest: digestOf(body) };
}

function scopeProblem(p: PlannerProfile, capability: string | undefined, specialty: Specialty): readonly [string, string] | null {
  if (capability === 'reason' && !p.models.includes('local_reasoner')) return ['PROFILE_INCOMPATIBLE', 'the profile may not use a local model that reasons'];
  if (capability === 'generate' && !p.models.includes('local_coder')) return ['PROFILE_INCOMPATIBLE', 'the profile may not use a local model that writes code'];
  // Work that only reasons needs no way to change anything. A profile that has one is the wrong profile.
  if (capability === 'reason' && (p.role === 'write' || p.writeScopes.length)) return ['PROFILE_INCOMPATIBLE', 'the profile can do more than read'];
  if (specialty === 'venture_workflow' && (p.role !== 'read' || p.tools.some(tool => tool !== 'graph.query' && tool !== 'source.read'))) {
    return ['PROFILE_INCOMPATIBLE', 'venture workflow analysis uses an engineering reader with graph and source reads only'];
  }
  return null;
}
function taskProblem(i: PreflightInput, taskClass: TaskClass | undefined, now: number, authority?: VentureMappingAuthority): readonly [string, string] | null {
  if (!taskClass || !TASK_CLASSES.includes(taskClass)) return ['SPECIALTY_UNKNOWN', 'the gateway does not know this work'];
  if (!i.profile) return ['PROFILE_MISSING', 'there is no profile to look at'];
  if (!i.profile.taskTypes.includes(i.taskType)) return ['TASK_NOT_ALLOWED', `the profile allows ${i.profile.taskTypes.join(', ')} and not ${i.taskType}`];
  if (i.specialty === 'venture_workflow') {
    return verifiedVentureMapping(i, now, authority) ? null : ['TASK_UNMAPPED', `planning has no current, independently verified mapping for ${i.taskType} in this profile`];
  }
  if (PLANNER_TASKS[taskClass]?.includes(i.taskType)) return null;
  const m = i.mapping;
  if (!m) return ['TASK_UNMAPPED', `the gateway asks for ${taskClass}, and nobody decided that ${i.taskType} stands for it`];
  return m.profileId === i.profile.id && m.taskType === i.taskType && m.taskClass === taskClass && /^dec_[A-Za-z0-9_-]+$/.test(m.decisionId) ? null : ['TASK_UNMAPPED', 'the decision is about another profile, task or class'];
}
function modelProblem(i: PreflightInput, now: number): readonly [string, string] | null {
  if (!i.model) return ['MODEL_MISSING', 'no model was chosen'];
  const found = i.registry.get(i.model.id);
  if (!found) return ['MODEL_MISSING', 'the model is not registered'];
  if (found.digest !== i.model.digest) return ['MODEL_CHANGED', 'the registered model is another one'];
  if (found.entry.locality === 'hosted') return ['MODEL_HOSTED', 'only a local model may do this work'];
  const l = found.entry.license;
  return l.commercialUse === 'permitted' && l.decisionId !== null && l.evidenceDigest !== null && (l.expiresAt === null || Date.parse(l.expiresAt) > now) ? null : ['RIGHTS_MISSING', 'nobody decided the rights for this model, or the decision ended'];
}
function qualificationProblem(i: PreflightInput, taskClass: TaskClass | undefined, now: number): readonly [string, string] | null {
  if (!taskClass || !i.model) return ['QUALIFICATION_MISSING', 'there is no model that could have been measured'];
  const q = i.registry.latest(i.model.id, taskClass, i.hardwareProfile, i.specialty);
  if (!q) return ['QUALIFICATION_MISSING', 'nobody measured this model on this work and this machine'];
  if (q.modelDigest !== i.model.digest) return ['QUALIFICATION_OF_ANOTHER_MODEL', 'the measured model had other weights or settings'];
  if (q.verdict !== 'qualified') return ['QUALIFICATION_REJECTED', 'the newest result is a rejection'];
  if (Date.parse(q.measuredAt) > now || Date.parse(q.expiresAt) <= now) return ['QUALIFICATION_EXPIRED', 'the result is not current'];
  if (q.reviewId === null) return ['QUALIFICATION_NOT_REVIEWED', 'nobody reviewed the result'];
  return null;
}
