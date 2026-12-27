import { AxalError, deriveId, digestOf, scanValue, toUtc, type Clock } from '#shared';
import type { Artifact, Binding, Change, Execution, Json, Plan, PlannedStep, QueueSettings, StateRead, Step, Target, WorkerState } from './contract.ts';
import { handoff, type ReleaseProfile } from './release.ts';
import { KIND_RULES } from './rules.ts';
import { applyStep, difference, live, stateDigest, version } from './state.ts';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;
const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };

export type PlanRequest = { project: string; change: Change; target: Target; from: StateRead; requestedBy: string };

/** Turns a wish and a read state into a plan. The same input always gives the same plan. */
export function makePlan(request: PlanRequest, at: { clock: Clock; profile: ReleaseProfile; maxStateAgeMs?: number }): Plan {
  const { project, change, target, from, requestedBy } = structuredClone(request);
  const rule = Object.hasOwn(KIND_RULES, change.kind) ? KIND_RULES[change.kind] : refuse('CHANGE_UNKNOWN', 'there is no rule for this kind of change');
  if (!['production', 'staging', 'preview', 'development'].includes(target.environment)) refuse('ENVIRONMENT_UNKNOWN', 'the target needs a known environment');
  if (scanValue(change).length > 0) refuse('SECRET_IN_PLAN', 'the change holds something that looks like a credential');
  const now = at.clock.nowMs();
  const age = now - Date.parse(from.observedAt);
  if (!(age >= 0) || age > (at.maxStateAgeMs ?? 15 * 60_000)) refuse('STATE_TOO_OLD', 'read the current state again before planning');

  const planned = deriveSteps(change, from.state); const steps = planned;
  const state = planned.reduce((s, step) => applyStep(s, step.do), from.state);
  const before = stateDigest(from.state);
  const after = steps.length > 0 ? stateDigest(state) : digestOf([before, change as unknown as Json]);
  if (steps.length > 0 && after === before) refuse('NOTHING_TO_CHANGE', 'the desired state already exists');

  const artifact = change.kind === 'worker.deploy' || change.kind === 'binding.set' ? change.artifact : change.kind === 'worker.promote' || change.kind === 'worker.rollback' ? version(from.state, change.artifactDigest)?.artifact ?? null : null;
  const reasons = [
    ...(rule.never ? [rule.never] : []),
    ...(change.kind === 'route.set' && change.customDomain ? ['CUSTOM_DOMAIN_CREATES_DNS'] : []),
    ...(target.environment === 'development' ? [] : [`${target.environment.toUpperCase()}_DISABLED`]),
  ];
  const execution: Execution = reasons.length ? { mode: 'disabled', reasons } : { mode: 'mock' };
  const irreversible = rule.impact === 'irreversible';
  const body: Omit<Plan, 'id' | 'digest'> = {
    schemaVersion: 'axal.cloudflare.plan/1', kind: 'Artifact', project, change, target, owner: rule.owner, createdAt: toUtc(now), requestedBy,
    impact: target.environment === 'production' && !irreversible ? 'high' : rule.impact,
    previous: { digest: before, observedAt: from.observedAt }, desired: { digest: after },
    difference: steps.length ? difference(live(from.state), live(state)) : [], artifact,
    preconditions: ['The state equals the one this plan was made from.', 'A person who did not ask for the plan approved this exact digest.', 'Nobody stopped operations after the approval.', ...(change.kind === 'database.migrate' ? ['A Time Travel bookmark from before the migration is recorded.', 'The running code works with the new schema.'] : [])],
    steps: planned, postconditions: steps.some((s) => s.do.action === 'deploy_version') ? ['live_state_matches', 'artifact_serves', 'health_ok'] : ['live_state_matches', 'health_ok'],
    recovery: rule.recovery, approval: { action: `cloudflare.${change.kind}`, maxAgeMs: rule.maxAgeMs }, execution,
    handoff: target.environment === 'production' ? handoff(change, artifact, at.profile) : null,
  };
  const digest = digestOf(body);
  return { ...body, id: deriveId('art', 'cloudflare-plan', digest), digest };
}
/** Refuses a plan that was edited after it was made. */
export function assertPlan(plan: Plan): Plan {
  const { id, digest, ...body } = plan;
  if (digestOf(body) !== digest || id !== deriveId('art', 'cloudflare-plan', digest)) refuse('PLAN_CHANGED', 'the plan does not match its digest');
  return plan;
}

const checkArtifact = (a: Artifact): void => { if (!DIGEST.test(a.digest) || !/^[0-9a-f]{40}$/.test(a.commitSha)) refuse('ARTIFACT_INVALID', 'an artifact needs a digest and a full commit'); };
const checkBindings = (bindings: Record<string, Binding>): void => { for (const [name, b] of Object.entries(bindings)) if (!NAME.test(name) || (b.type !== 'text' && !/^[a-z][a-z0-9-]{0,62}$/.test(b.value))) refuse('BINDING_INVALID', 'a binding needs a name and a resource alias'); };

/** The steps that a change needs from this state. The engine derives them again before it sends the first one. */
export function deriveSteps(change: Change, from: WorkerState): PlannedStep[] {
  let state = from;
  return stepsFor(change, from).map(({ do: step, undo }): PlannedStep => { state = applyStep(state, step); return { do: step, undo, after: stateDigest(state) }; });
}
/** Every version that is not live, with the reason why a rollback to it would be refused, or null. */
export function rollbackOptions(state: WorkerState): { artifactDigest: string; commitSha: string; refusal: string | null }[] {
  const live = new Set(state.live.filter((l) => l.percentage > 0).map((l) => l.artifact.digest));
  return state.versions.filter((v) => !live.has(v.artifact.digest)).map((v) => {
    let refusal: string | null = null;
    try { deriveSteps({ kind: 'worker.rollback', artifactDigest: v.artifact.digest }, state); } catch (error) { if (!(error instanceof AxalError)) throw error; refusal = error.code; }
    return { artifactDigest: v.artifact.digest, commitSha: v.artifact.commitSha, refusal };
  });
}

/** Order matters: the new version exists before it gets traffic, and triggers follow the code that handles them. */
function stepsFor(change: Change, state: WorkerState): { do: Step; undo: Step | null }[] {
  const serving = state.live.filter((l) => l.percentage > 0);
  const [current] = serving;
  const single = (): string => (serving.length === 1 && current?.percentage === 100 ? current.artifact.digest : refuse('SPLIT_DEPLOYMENT', 'traffic is split, so there is no single version to return to'));
  const deploy = (digest: string): { do: Step; undo: Step | null } => ({ do: { action: 'deploy_version', artifactDigest: digest }, undo: { action: 'deploy_version', artifactDigest: single() } });
  switch (change.kind) {
    case 'worker.deploy': {
      checkArtifact(change.artifact);
      const now = version(state, single());
      const bindings = change.bindings ?? now?.bindings ?? {};
      checkBindings(bindings);
      const tag = change.durableObjectTag === undefined ? now?.durableObjectTag ?? null : change.durableObjectTag;
      if (tag !== (now?.durableObjectTag ?? null)) refuse('DURABLE_OBJECT_MIGRATION', 'a Durable Object migration cannot be rolled back, so it is not planned here');
      const existing = version(state, change.artifact.digest);
      if (existing && digestOf(existing.bindings) !== digestOf(bindings)) refuse('ARTIFACT_REUSED', 'this artifact was uploaded with other bindings');
      return [
        { do: { action: 'upload_version', artifact: change.artifact, bindings, durableObjectTag: tag }, undo: null }, deploy(change.artifact.digest),
        ...(change.routes ? [{ do: { action: 'set_routes' as const, routes: change.routes }, undo: { action: 'set_routes' as const, routes: state.routes } }] : []),
        ...Object.entries(change.queues ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([queue, settings]) => setQueue(state, queue, settings)),
      ];
    }
    case 'binding.set': {
      checkArtifact(change.artifact); checkBindings({ [change.name]: change.binding });
      const now = version(state, single());
      // A changed binding is a new version of the same code, so it needs an artifact digest of its own.
      if (version(state, change.artifact.digest)) refuse('ARTIFACT_REUSED', 'this artifact was uploaded with other bindings');
      return [{ do: { action: 'upload_version', artifact: change.artifact, bindings: { ...now?.bindings, [change.name]: change.binding }, durableObjectTag: now?.durableObjectTag ?? null }, undo: null }, deploy(change.artifact.digest)];
    }
    case 'worker.promote': case 'worker.rollback': {
      const target = version(state, change.artifactDigest); const now = version(state, single());
      if (!target) return refuse('VERSION_NOT_AVAILABLE', 'this version is not among the deployable ones');
      if (target.durableObjectTag !== (now?.durableObjectTag ?? null)) refuse('DURABLE_OBJECT_MIGRATION', 'Cloudflare refuses a rollback across a Durable Object migration');
      const gone = Object.values(target.bindings).filter((b) => (b.type === 'r2' || b.type === 'kv' || b.type === 'queue') && !state.storage.includes(b.value) && !Object.hasOwn(state.queues, b.value));
      if (gone.length) refuse('BOUND_RESOURCE_GONE', 'the version is bound to something that no longer exists');
      return [deploy(change.artifactDigest)];
    }
    case 'route.set':
      if (change.customDomain) return [];
      return [{ do: { action: 'set_routes', routes: change.routes }, undo: { action: 'set_routes', routes: state.routes } }];
    case 'queue.set': return [setQueue(state, change.queue, change.settings)];
    case 'storage.create': if (!/^[a-z][a-z0-9-]{0,62}$/.test(change.name)) refuse('NAME_INVALID', 'the name is malformed'); return [{ do: { action: 'create_storage', name: change.name }, undo: null }];
    default: return [];
  }
}
function setQueue(state: WorkerState, queue: string, settings: QueueSettings): { do: Step; undo: Step } {
  if (settings.maxRetries > 0 && settings.deadLetterQueue === null) refuse('NO_DEAD_LETTER_QUEUE', 'without a dead letter queue a failed message is deleted for good');
  return { do: { action: 'set_queue', queue, settings }, undo: { action: 'set_queue', queue, settings: state.queues[queue] ?? null } };
}
