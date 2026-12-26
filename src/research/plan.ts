import { AxalError, assertRecord, decisionRefusal, digestOf, type Budget, type Decision, type Task } from '#shared';
import { terms } from '../retrieval/index.ts';
import { refuse } from './error.ts';

export const FACETS = ['architecture', 'evidence', 'tests'] as const;
export type Facet = (typeof FACETS)[number];
export const READ = 'research.read';
/** A reader may search and report. There is no write, no tool and no way to start another reader. */
export const READER_PROFILES: Record<Facet, { profile: string; lanes: readonly ('research' | 'code')[]; looksFor: string }> = {
  architecture: { profile: 'reader-architecture', lanes: ['code', 'research'], looksFor: 'How the parts fit together and which decision says so.' },
  evidence: { profile: 'reader-evidence', lanes: ['research', 'code'], looksFor: 'What is stated, where, and at which revision.' },
  tests: { profile: 'reader-tests', lanes: ['code'], looksFor: 'Which tests cover the behaviour and what they assert.' },
};
export type Question = { id: string; facet: Facet; text: string; highRisk: boolean };
export type Assignment = { reader: string; questions: Question[]; paths: string[]; slice: Budget };
export type Plan = {
  id: string; taskId: string; commit: string; writer: string; assignments: Assignment[];
  /** Kept back for merging, so the readers cannot spend what the answer needs. */
  reserve: Budget; total: Budget; deadline: string; /** When the decision that allows the reading ends. */ authorizedUntil: string; downgraded: string | null;
};

const SPLIT = ['maxCostMicros', 'maxInputTokens', 'maxOutputTokens'] as const;
/** Equal whole parts. What does not divide stays unspent, so the parts never add up to more than the whole. */
function share(b: Budget, numerator: number, denominator: number): Budget {
  const out = { ...b };
  for (const k of SPLIT) out[k] = Math.floor((b[k] * numerator) / denominator);
  return out;
}
/** Two questions are separable when neither mostly repeats the other. */
export function separable(a: string, b: string): boolean {
  const x = new Set(terms(a)), y = new Set(terms(b)), shared = [...x].filter((t) => y.has(t)).length;
  return shared / Math.max(1, Math.min(x.size, y.size)) < 0.6;
}
export function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); Object.values(v).forEach(deepFreeze); }
  return v;
}

export type PlanInput = { task: Task; decision: Decision; questions: Question[]; readers: 1 | 2 | 3; policyVersion: string; now: string; isAuthentic: (d: Decision) => boolean };

/** Splits the questions of one authorized, read-only task. Several readers cost the same in total as one. */
export function planResearch(i: PlanInput): Plan {
  const task = assertRecord(i.task, { project: i.task.project, kind: 'Task' }), decision = assertRecord(i.decision, { project: task.project, kind: 'Decision' });
  if (task.taskType !== 'research' && task.taskType !== 'question') refuse('PLAN_INVALID', 'only a research task or a question can be split between readers');
  // The contract already refuses write paths on these two types.
  if (task.profile?.startsWith('reader-') || task.actor.profile?.startsWith('reader-')) refuse('NO_DELEGATION', 'a reader cannot start readers');
  let genuine = false;
  try { genuine = i.isAuthentic(decision) === true; } catch { /* refused below */ }
  const no = decisionRefusal(decision, { subject: task, action: READ, policyVersion: i.policyVersion, now: i.now });
  if (no || !genuine || decision.decisionType !== 'task_authorization') refuse('NOT_AUTHORIZED', 'no standing decision authorizes this reading');
  if (i.now >= task.deadline) refuse('NOT_AUTHORIZED', 'the task is past its deadline');
  if (![1, 2, 3].includes(i.readers)) refuse('PLAN_INVALID', 'one, two or three readers');
  const q = i.questions;
  if (!q.length || q.length > 12 || new Set(q.map((x) => x.id)).size !== q.length || q.some((x) => !x.id || !x.text.trim() || !FACETS.includes(x.facet))) refuse('PLAN_INVALID', 'give one to twelve questions with different ids');

  // Questions on one facet stay with one reader. The facets go to whichever reader has fewer questions.
  const groups = FACETS.map((f) => q.filter((x) => x.facet === f)).filter((g) => g.length);
  let downgraded: string | null = null, piles: Question[][] = [q.slice()];
  if (i.readers > 1) {
    if (groups.length < 2) downgraded = 'one_facet';
    else {
      const several: Question[][] = Array.from({ length: Math.min(i.readers, groups.length) }, () => []);
      for (const g of [...groups].sort((a, b) => b.length - a.length)) several.reduce((least, p) => (p.length < least.length ? p : least)).push(...g);
      if (several.some((p, n) => several.slice(n + 1).some((r) => p.some((a) => r.some((b) => !separable(a.text, b.text)))))) downgraded = 'questions_overlap';
      else { piles = several; if (piles.length < i.readers) downgraded = 'two_facets'; }
    }
  }
  const reserve = share(task.budget, 1, 10);
  const body = {
    taskId: task.id, commit: task.sourceSha, writer: task.actor.id, reserve, total: task.budget, deadline: task.deadline, authorizedUntil: decision.expiresAt!, downgraded,
    assignments: piles.map((questions, n) => ({ reader: `reader-${n + 1}`, questions, paths: task.readPaths, slice: share(task.budget, 9, 10 * piles.length) })),
  };
  if (body.assignments.some((a) => a.slice.maxInputTokens < 1 || a.slice.maxWallMs < 1)) throw new AxalError('BUDGET_EXHAUSTED', 'the budget is too small to divide');
  return deepFreeze({ id: digestOf(body), ...structuredClone(body) });
}
