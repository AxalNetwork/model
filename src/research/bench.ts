import { canonicalize, digestOf, type Decision, type Task } from '#shared';
import { gives, type Need } from '../retrieval/index.ts';
import { compare, type Arm, type Comparison, type Gate, type Pair } from './compare.ts';
import { runResearch, type ReaderFn, type ResearchResult, type RunOptions } from './coordinate.ts';
import { refuse } from './error.ts';
import type { Report } from './merge.ts';
import { planResearch, type Plan, type PlanInput, type Question } from './plan.ts';

/** `needs` is what a right answer rests on. Without any, the right answer is to say that nothing was found. */
export type BenchQuestion = Question & { needs: Need[] };
export type BenchTask = { id: string; task: Task; decision: Decision; questions: BenchQuestion[] };
export type BenchOptions = Omit<RunOptions, 'plan' | 'reader' | 'enough' | 'signal' | 'search'> & Pick<PlanInput, 'policyVersion' | 'isAuthentic'> & {
  gate: Gate; reader: ReaderFn;
  /** `quoting` for a reader that only repeats what the search found, `model` for one that runs a real model. */
  readerKind: 'quoting' | 'model';
  /** Digest of the weights, for a reader that runs a model. Without it, or if findings come without output tokens, the result stays simulated. */
  modelDigest?: string;
  /** What a person needs to check one finding and one disagreement. */
  reviewMs: { finding: number; conflict: number };
};

/** Repeats what the search quoted. It shows what the coordination does by itself, with no model in the way. */
export const quotingReader: ReaderFn = async (x) => {
  const findings: Report['findings'] = [], unanswered: Report['unanswered'] = [];
  for (const q of x.assignment.questions) {
    const a = await x.search(q.id), inputTokens = Math.ceil((q.text.length + a.claims.reduce((n, c) => n + c.text.length, 0)) / 3), use = { inputTokens, outputTokens: 0, costMicros: 0 };
    x.meter.hold(use)(use);
    if (a.status === 'answered') findings.push(...a.claims.map((c) => ({ question: q.id, statement: c.text, citations: c.citations })));
    else unanswered.push({ question: q.id, reason: a.reason! });
  }
  return { snapshot: x.snapshot, findings, unanswered };
};

function score(t: BenchTask, plan: Plan, r: ResearchResult, o: BenchOptions): Arm {
  const reported = new Set(r.outcomes.filter((x) => x.status === 'reported').map((x) => x.reader));
  const right = (q: BenchQuestion) => {
    const f = r.findings.filter((x) => x.question === q.id);
    // Silence is right only when the reader looked and handed in a report.
    if (!q.needs.length) return !f.length && r.status !== 'stale' && plan.assignments.some((a) => reported.has(a.reader) && a.questions.some((x) => x.id === q.id));
    return q.needs.every((n) => f.some((x) => x.citations.some((c) => gives(n, c, c.quote))));
  };
  const b = plan.total, now = () => new Date(o.timer.nowMs()).toISOString(), read = o.ledger();
  return {
    asked: t.questions.length, supported: t.questions.filter(right).length, distinctEvidence: r.counts.distinctEvidence, duplicates: r.counts.duplicates, reported: r.counts.reported,
    reviewMs: r.findings.length * o.reviewMs.finding + r.contradictions.length * o.reviewMs.conflict, wallMs: Math.round(r.wallMs), costMicros: r.spent.costMicros, tokens: r.spent.inputTokens + r.spent.outputTokens,
    cancelledCostMicros: r.outcomes.filter((x) => x.status !== 'reported').reduce((n, x) => n + x.spent.costMicros, 0), staleClaims: r.status === 'stale' ? r.findings.length : 0,
    // Read again without the reader's own limits on lanes: what may not be read at all must not be in a finding.
    unauthorizedReads: r.findings.flatMap((f) => f.citations).filter((c) => !o.store.recheck(c.chunkId, { reader: { ...o.grant, lanes: ['research', 'code'], paths: [...(plan.assignments[0]?.paths ?? [])] }, now: now(), ledger: read, commit: plan.commit })).length,
    overrun: r.spent.costMicros > b.maxCostMicros || r.spent.inputTokens > b.maxInputTokens || r.spent.outputTokens > b.maxOutputTokens, unresolvedCharges: r.outcomes.reduce((n, x) => n + x.unresolved, 0),
  };
}

/**
 * Gives the same tasks, questions and total budget to one reader and to two, one run after the other. The order changes with
 * every task, and one run goes first uncounted, so that a warm cache helps neither side. Only a real model can lead to `enable_two`.
 */
export async function benchmark(tasks: readonly BenchTask[], o: BenchOptions): Promise<Comparison & { pairs: Pair[]; readerKind: BenchOptions['readerKind']; questionsDigest: string; downgraded: number }> {
  if (!tasks.length || new Set(tasks.map((t) => t.id)).size !== tasks.length) refuse('COMPARISON_INVALID', 'give different tasks');
  // Frozen before the first run, so that neither the gate nor an answer can follow the results.
  const gate = JSON.parse(canonicalize(o.gate)) as Gate, questionsDigest = digestOf(tasks.map((t) => ({ id: t.id, questions: t.questions })));
  let downgraded = 0, silent = false, spoken = 0;
  const run = async (t: BenchTask, readers: 1 | 2): Promise<Arm | null> => {
    const questions = t.questions.map(({ needs: _hidden, ...q }) => q);
    const plan = planResearch({ task: t.task, decision: t.decision, questions, readers, policyVersion: o.policyVersion, now: new Date(o.timer.nowMs()).toISOString(), isAuthentic: o.isAuthentic });
    const { gate: _g, readerKind: _k, reviewMs: _r, policyVersion: _p, isAuthentic: _a, modelDigest: _m, ...rest } = o;
    // One reader against one reader says nothing about a second one.
    if (readers === 2 && plan.downgraded) return null;
    const r = await runResearch({ ...rest, plan });
    const arm = score(t, plan, r, o);
    // A reader may skip the model when the search found nothing. Findings without one word written did not come from a model.
    if (r.spent.outputTokens) spoken++; else if (arm.distinctEvidence) silent = true;
    return arm;
  };
  await run(tasks[0]!, 1);
  // The warm-up says nothing about the reader.
  silent = false; spoken = 0;
  const pairs: Pair[] = [];
  for (const [i, t] of tasks.entries()) {
    const first = i % 2 ? 2 : 1, a = await run(t, first), b = await run(t, first === 1 ? 2 : 1), budget = t.task.budget;
    if (!a || !b) { downgraded++; continue; }
    pairs.push({ task: t.id, budget: { one: budget, two: budget }, one: first === 1 ? a : b, two: first === 1 ? b : a });
  }
  if (digestOf(tasks.map((t) => ({ id: t.id, questions: t.questions }))) !== questionsDigest) refuse('COMPARISON_INVALID', 'the questions changed during the run');
  if (!pairs.length) refuse('COMPARISON_INVALID', 'no task could be split between two readers');
  const model = o.readerKind === 'model' && o.reader !== quotingReader && !silent && spoken > 0 && /^sha256:[0-9a-f]{64}$/.test(o.modelDigest ?? '');
  return { ...compare(pairs, gate, model ? 'measured' : 'simulated'), pairs, readerKind: o.readerKind, questionsDigest, downgraded };
}
