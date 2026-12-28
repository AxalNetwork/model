import { AxalError, deriveId, digestOf, seal, toUtc, type Clock, type Task } from '#shared';
import type { Diagnosis } from '../../../src/diagnosis/index.ts';
import type { Change } from '../operations/index.ts';
import type { Incident, IncidentClass } from './classify.ts';

/**
 * Every kind of action. Only `local` and `reversible` ones could ever be considered for running alone,
 * and even those do not today. Nothing that touches Cloudflare is local.
 */
export const ACTIONS = {
  'evidence.reread': { local: true, reversible: true, says: 'Read more observations within the budget.' },
  'incident.merge': { local: true, reversible: true, says: 'Attach a repeated alarm to its open incident.' },
  'task.draft': { local: true, reversible: true, says: 'Draft a repair task for the planner.' },
  'worker.rollback': { local: false, reversible: true, says: 'Give all traffic back to the previous version.' },
} as const;
export type ActionId = keyof typeof ACTIONS;

export type Proposal = {
  id: string; digest: string; incident: string; action: ActionId;
  summary: string; why: string[];
  /** Only for a change in a development account. Production never gets one. */
  change: Change | null;
  /** What has to be true afterwards, and how it is checked. */
  postconditions: string[];
  owner: 'platform-operator' | 'release-operator' | 'data-operator' | 'change-author';
  expiresAt: string;
};
export type ProposalContext = {
  clock: Clock; diagnosis: Diagnosis | null;
  /** Digest of the version that ran before, if it is known to have been healthy. */
  previousArtifact: string | null;
};
const REPAIR: Record<Exclude<IncidentClass, 'release-regression'>, { summary: string; owner: Proposal['owner']; check: string }> = {
  'resource-exhaustion': { summary: 'Find the request that uses too much CPU or memory, and add a test with a limit.', owner: 'change-author', check: 'worker.exceeded_resources and worker.cpu are normal in a later window.' },
  'worker-errors': { summary: 'Reproduce the failing request offline and repair the handler.', owner: 'change-author', check: 'worker.error_share is normal in a later window.' },
  'edge-errors': { summary: 'Compare edge status codes with Worker results. The Worker itself looks healthy or is not known.', owner: 'platform-operator', check: 'http.server_errors is normal in a later window.' },
  'traffic-loss': { summary: 'Find out whether requests still arrive: routes, DNS, the edge and the callers. Fewer visitors are a possible reason as well.', owner: 'platform-operator', check: 'traffic.lost is normal in a later window.' },
  'queue-delivery': { summary: 'Read the dead letter queue settings and repair the consumer. Replay needs its own approval.', owner: 'change-author', check: 'queue.dead_letters is normal in a later window.' },
  'queue-backlog': { summary: 'Find out why the consumer is slower than the producer before changing its settings.', owner: 'platform-operator', check: 'queue.backlog_age and queue.backlog_size are normal in a later window.' },
  'database-slow': { summary: 'Find the slow statement and test an index offline. A migration needs its own approval.', owner: 'data-operator', check: 'd1.slow is normal in a later window.' },
  'build-failure': { summary: 'Read the failed build and repair it in a pull request.', owner: 'change-author', check: 'build.failed is normal for a later commit.' },
  'workflow-failure': { summary: 'Find the step that fails and repair it offline. A restart of an instance needs its own approval.', owner: 'change-author', check: 'workflow.failed is normal in a later window.' },
  'storage-growth': { summary: 'Find out what writes more than before. Nothing is deleted without the owner of the data.', owner: 'data-operator', check: 'storage.growth is normal in a later window.' },
  'cost': { summary: 'Find the product and the day, then the change that caused it. Shared cost has no single cause.', owner: 'platform-operator', check: 'The cost rule is normal in a later window.' },
};

/** One proposal for each incident. Weak evidence leads to more reading, never to a change. */
export function propose(incident: Incident, at: ProposalContext): Proposal {
  const why: string[] = [`class ${incident.class}, ${incident.basis}`];
  const make = (action: ActionId, over: Pick<Proposal, 'summary' | 'owner' | 'postconditions'> & { change?: Change }): Proposal => {
    const body = { incident: incident.id, action, summary: over.summary, why, change: over.change ?? null, postconditions: over.postconditions, owner: over.owner, expiresAt: toUtc(at.clock.nowMs() + 4 * 3_600_000) };
    const digest = digestOf(body);
    return { id: deriveId('art', 'cloudflare-proposal', digest), digest, ...body };
  };
  if (incident.version.state === 'unbound' && ['worker-errors', 'resource-exhaustion'].includes(incident.class)) why.push(`no version is established: ${incident.version.reason}`);
  if (at.diagnosis?.verdict === 'inconclusive') why.push('the release diagnosis is inconclusive');
  if (incident.class === 'release-regression') {
    const target = at.previousArtifact;
    const checks = ['worker.error_share is normal in a window that lies after the change.', 'The previous version has all traffic in that window.'];
    if (incident.environment === 'development' && target !== null && at.diagnosis?.verdict !== 'inconclusive') return make('worker.rollback', { summary: 'Give all traffic back to the previous version, then repair the new one offline.', owner: 'release-operator', change: { kind: 'worker.rollback', artifactDigest: target }, postconditions: checks });
    why.push(target === null ? 'no earlier healthy version is known' : incident.environment !== 'development' ? 'only the StudioOS release can change this environment' : 'the evidence is not enough for a change');
    return make('task.draft', { summary: 'Hand the evidence to the release operator, who decides about a rollback in the StudioOS release.', owner: 'release-operator', postconditions: checks });
  }
  const worker = incident.class === 'worker-errors' || incident.class === 'resource-exhaustion';
  if (incident.basis === 'single-signal' && (worker && incident.version.state === 'unbound' || incident.missing.length > 0)) {
    why.push(...incident.missing.slice(0, 10));
    return make('evidence.reread', { summary: 'Read the missing evidence first.', owner: 'platform-operator', postconditions: ['The missing entries are answered.'] });
  }
  const repair = REPAIR[incident.class];
  return make('task.draft', { summary: repair.summary, owner: repair.owner, postconditions: [repair.check] });
}

/** The proposal as a task for the planner (#14). It holds no change and grants nothing. */
export function toTask(p: Proposal, incident: Incident, base: Pick<Task, 'project' | 'sourceSha' | 'policyVersion' | 'actor' | 'readPaths'> & { clock: Clock }): Task {
  if (p.incident !== incident.id) throw new AxalError('PROPOSAL_MISMATCH', 'the proposal belongs to another incident');
  const id = deriveId('task', p.id); const { clock, ...shared } = base; const now = clock.nowMs();
  return seal<'Task'>({
    ...shared, kind: 'Task', id, taskId: id, createdAt: toUtc(now), links: [], taskType: 'diagnosis', title: `Cloudflare ${incident.class} of ${incident.resource}`, objective: p.summary, parentTaskId: null, dependsOn: [], profile: 'worker-developer',
    writePaths: [], preconditions: ['The incident is still open.'], exclusions: ['No deployment, migration, secret, DNS, WAF or Access change.'], acceptance: p.postconditions,
    budget: { currency: 'USD', maxCostMicros: 0, maxInputTokens: 40_000, maxOutputTokens: 8_000, maxWallMs: 1_800_000, maxAttempts: 2 }, deadline: toUtc(now + 86_400_000), riskTier: 'low', idempotencyKey: `cloudflare:${p.id}`,
  });
}
