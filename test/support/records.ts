/** Deterministic valid records for tests in any module. Import from '#test-support/records'. */
import { deriveId, digestOf, linkTo, seal, type Actor, type Claim, type Decision, type Draft, type OperationReceipt, type Review, type SourceRef, type Task } from '#shared';

export const PROJECT = 'studioos-engineering';
export const SOURCE_SHA = '3623f3b15ad60125d276023c5792a72af5f82527';
export const POLICY = 'policy-2026.12.2';
export const T0 = '2026-12-24T12:00:00.000Z';
export const T1 = '2026-12-24T13:00:00.000Z';
export const T2 = '2026-12-31T12:00:00.000Z';
export const actor = (type: Actor['type'], name: string, profile: string | null = null): Actor => ({ type, id: `${type}:${name}`, profile });

export const TASK_ID = deriveId('task', 'fixture');
const base = (createdAt = T0, who = actor('agent', 'coordinator-1', 'coordinator')) => ({ project: PROJECT, taskId: TASK_ID, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt, actor: who, links: [] });

export const task = (over: Partial<Draft<'Task'>> = {}): Task => seal<'Task'>({
  ...base(), kind: 'Task', id: over.taskId ?? TASK_ID, taskType: 'change', title: 'Repair a synthetic handler', objective: 'Make the synthetic handler return 404 for an unknown id.', parentTaskId: null, dependsOn: [],
  profile: 'worker-developer', readPaths: ['cloudflare-worker/src/'], writePaths: ['cloudflare-worker/src/routes/example.ts'], preconditions: ['The baseline test fails first.'], exclusions: ['No migration.'], acceptance: ['The example route test passes.'],
  budget: { currency: 'USD', maxCostMicros: 0, maxInputTokens: 20000, maxOutputTokens: 4000, maxWallMs: 600000, maxAttempts: 2 }, deadline: T2, riskTier: 'low', idempotencyKey: 'fixture:task:0001', ...over,
});
export const sourceRef = (over: Partial<Draft<'SourceRef'>> = {}): SourceRef => seal<'SourceRef'>({
  ...base(), kind: 'SourceRef', id: deriveId('src', 'fixture'), sourceType: 'git_blob', locator: 'github:AxalNetwork/StudioOS', revision: SOURCE_SHA, path: 'wrangler.toml', startLine: 1, endLine: 2, contentDigest: digestOf('synthetic content'),
  rights: 'permitted', sensitivity: 'public', observedAt: T0, evidenceState: 'observed', ...over,
});
export const claim = (over: Partial<Draft<'Claim'>> = {}): Claim => seal<'Claim'>({
  ...base(), kind: 'Claim', id: deriveId('clm', 'fixture'), statement: 'The synthetic configuration names one Worker.', basis: 'configuration', evidenceState: 'observed', uncertainty: null, links: [linkTo('supports', sourceRef())], ...over,
});
export const decision = (over: Partial<Draft<'Decision'>> = {}): Decision => seal<'Decision'>({
  ...base(T0, actor('human', 'approver-1')), kind: 'Decision', id: deriveId('dec', 'fixture'), decisionType: 'task_authorization', subject: linkTo('subject', task()), requestedBy: 'agent:coordinator-1', outcome: 'approved',
  reasons: [{ code: 'WITHIN_SCOPE', message: 'Bounded synthetic change.' }], actions: ['task.run'], expiresAt: T2, ...over,
});
export const receipt = (over: Partial<Draft<'OperationReceipt'>> = {}): OperationReceipt => seal<'OperationReceipt'>({
  ...base(T1, actor('tool', 'test-runner')), kind: 'OperationReceipt', id: deriveId('rcp', 'fixture'), operation: 'test.run', idempotencyKey: 'fixture:receipt:0001', attempt: 1, status: 'succeeded', effect: 'none', startedAt: T0, finishedAt: T1,
  authorization: linkTo('authorized_by', decision()), fence: 1, inputDigest: digestOf('input'), outputDigest: digestOf('output'), exitCode: 0, cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null }, error: null, evidenceState: 'observed', ...over,
});
export const review = (over: Partial<Draft<'Review'>> = {}): Review => seal<'Review'>({
  ...base(T1, actor('agent', 'reviewer-1', 'independent-reviewer')), kind: 'Review', id: deriveId('rev', 'fixture'), subject: linkTo('subject', task()), authorId: 'agent:writer-1', verdict: 'accepted',
  checks: [{ name: 'example route test', status: 'passed', receipt: linkTo('receipt', receipt()) }], findings: [], limitations: ['Synthetic fixture.'], ...over,
});
export const valid = { Task: task, SourceRef: sourceRef, Claim: claim, Decision: decision, OperationReceipt: receipt, Review: review };
