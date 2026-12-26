import { deriveId, digestOf, type Decision, type Task } from '#shared';
import { actor, decision, POLICY, task } from '#test-support/records';
import type { LedgerEntry } from '../../intake/index.ts';
import { build, corpus, PURPOSE } from '../../retrieval/test/corpus.ts';
import { planResearch, READ, runResearch, type Question, type ReaderFn, type Report, type RunOptions } from '../index.ts';
import type { PlanInput } from '../plan.ts';
import { VirtualTimer } from './virtual.ts';

export const START = '2026-01-15T12:00:00.000Z', DEADLINE = '2026-01-15T14:00:00.000Z';
export const BUDGET = { currency: 'USD', maxCostMicros: 60_000, maxInputTokens: 40_000, maxOutputTokens: 4_000, maxWallMs: 120_000, maxAttempts: 2 };
export const researchTask = (over: Partial<Task> = {}): Task => {
  const id = over.taskId ?? deriveId('task', 'research');
  return task({ id, taskId: id, taskType: 'research', title: 'Read about a synthetic relay', objective: 'Answer the questions with citations.', profile: 'research-lead', sourceSha: corpus.commit, createdAt: START, deadline: DEADLINE, readPaths: ['src/', 'docs/', 'wrangler.toml'], writePaths: [], budget: BUDGET, idempotencyKey: `fixture:research:${id.slice(-8)}`, ...over } as never);
};
export const allowRead = (t: Task, over: Partial<Decision> = {}): Decision => decision({ id: deriveId('dec', t.id, over), taskId: t.taskId, sourceSha: t.sourceSha, subject: { rel: 'subject', kind: 'Task', id: t.id, digest: t.digest }, actions: [READ], createdAt: START, expiresAt: DEADLINE, actor: actor('human', 'approver-1'), ...over } as never);
export const Q: Question[] = [
  { id: 'q1', facet: 'evidence', text: 'How many times does the relay queue retry a failed delivery?', highRisk: false },
  { id: 'q2', facet: 'architecture', text: 'Which main entry does wrangler.toml name?', highRisk: false },
];
export const input = (over: Partial<PlanInput> = {}): PlanInput => { const t = over.task ?? researchTask(); return { task: t, decision: allowRead(t), questions: Q, readers: 2, policyVersion: POLICY, now: START, isAuthentic: () => true, ...over }; };

/** Reports exactly what the search quoted. */
export const honest: ReaderFn = async (x) => {
  const findings: Report['findings'] = [], unanswered: Report['unanswered'] = [];
  for (const q of x.assignment.questions) {
    const a = await x.search(q.id);
    if (a.status === 'answered') for (const c of a.claims) findings.push({ question: q.id, statement: c.text, citations: c.citations });
    else unanswered.push({ question: q.id, reason: a.reason! });
  }
  return { snapshot: x.snapshot, findings, unanswered };
};
export function world(plan: Partial<PlanInput> = {}) {
  const b = build(), timer = new VirtualTimer(START), p = planResearch(input(plan));
  const options: RunOptions = { plan: p, store: b.store, timer, reader: honest, grant: { principal: 'reader-1', purpose: PURPOSE, scopes: ['engineering'] }, ledger: () => b.state.ledger as LedgerEntry[], currentCommit: () => corpus.commit };
  return { ...b, timer, plan: p, run: (over: Partial<RunOptions> = {}) => timer.run(runResearch({ ...options, ...over })) };
}
export const chance = (...parts: unknown[]): number => parseInt(digestOf(parts).slice(7, 15), 16) / 2 ** 32;
