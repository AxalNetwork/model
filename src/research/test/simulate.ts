/**
 * One reader against two on 36 paired synthetic tasks. Search, citations, budget and merging are the real code.
 * Reading speed, prices, faults and review time are invented, so this shows how the comparison behaves and
 * nothing about a real model. Run it with: node src/research/test/simulate.ts
 */
import { fileURLToPath } from 'node:url';
import { AxalError, deriveId } from '#shared';
import { build, cases, corpus, PURPOSE } from '../../retrieval/test/corpus.ts';
import { compare, planResearch, runResearch, type Arm, type Gate, type Pair, type Question, type ReaderFn, type Report } from '../index.ts';
import { BUDGET, chance, input, researchTask, START } from './support.ts';
import { VirtualTimer } from './virtual.ts';

/** Declared before the first run and pinned by digest in the test. */
export const GATE: Gate = { minTasks: 30, qualityMargin: 0.05, target: { metric: 'latency', improvement: 0.2 } };
export const TASKS = 36;
/** Invented: tokens a reader needs before its first question, and tokens, prices and speeds for each step. */
export const MODEL = { setup: 1500, answer: 250, inPrice: 1, outPrice: 5, inMs: 0.5, outMs: 25, slowShare: 1 / 12, slowFactor: 6, faultShare: 1 / 25, reviewMsPerFinding: 45_000, reviewMsPerConflict: 120_000 };

type Case = (typeof cases.cases)[number];
const isCode = (c: Case) => c.expect.some((e) => e.includes('/') || e.endsWith('.toml'));
const usable = cases.cases.filter((c) => !c.expect.some((e) => e.startsWith('live-')) && !['needs_live_observation', 'question_too_vague'].includes(c.reason ?? ''));
const documents = usable.filter((c) => c.expect.length && !isCode(c)), code = usable.filter(isCode), none = usable.filter((c) => !c.expect.length);

/** Two document questions, one code question and one that the sources cannot answer. */
export const taskCases = (n: number): Case[] => [documents[n % documents.length]!, documents[(n + 7) % documents.length]!, code[n % code.length]!, none[n % none.length]!];

async function arm(n: number, readers: 1 | 2): Promise<Arm> {
  const picked = taskCases(n), id = deriveId('task', 'simulated', n), task = researchTask({ taskId: id });
  const questions: Question[] = picked.map((c, i) => ({ id: c.id, facet: i === 2 ? 'architecture' : i === 3 ? 'tests' : 'evidence', text: c.question, highRisk: false }));
  const plan = planResearch(input({ task, questions, readers })), b = build(), timer = new VirtualTimer(START);
  const reader: ReaderFn = async (x) => {
    const findings: Report['findings'] = [], unanswered: Report['unanswered'] = [];
    let carried = MODEL.setup;
    for (const q of x.assignment.questions) {
      const a = await x.search(q.id), read = a.claims.reduce((t, c) => t + Math.ceil(c.text.length / 3), 0) + Math.ceil(q.text.length / 3);
      // Everything read so far is sent again with every step, as a chat model needs.
      const use = { inputTokens: carried + read, outputTokens: MODEL.answer, costMicros: (carried + read) * MODEL.inPrice + MODEL.answer * MODEL.outPrice };
      const settle = x.meter.hold(use), slow = chance('slow', n, q.id) < MODEL.slowShare ? MODEL.slowFactor : 1;
      await timer.sleep(Math.round((use.inputTokens * MODEL.inMs + use.outputTokens * MODEL.outMs) * slow), x.signal);
      settle(use);
      if (chance('fault', n, q.id, x.attempt) < MODEL.faultShare) throw new AxalError('ADAPTER_UNAVAILABLE', 'a simulated fault', { retryable: true });
      carried += read + MODEL.answer;
      if (a.status === 'answered') findings.push(...a.claims.map((c) => ({ question: q.id, statement: c.text, citations: c.citations })));
      else unanswered.push({ question: q.id, reason: a.reason! });
    }
    return { snapshot: x.snapshot, findings, unanswered };
  };
  const r = await timer.run(runResearch({ plan, store: b.store, timer, reader, grant: { principal: 'reader-1', purpose: PURPOSE, scopes: ['engineering'] }, ledger: () => b.state.ledger, currentCommit: () => corpus.commit }));
  b.store.close();
  const reported = r.outcomes.filter((o) => o.status === 'reported').map((o) => o.reader);
  const right = (c: Case) => {
    const f = r.findings.filter((x) => x.question === c.id);
    // Silence counts as right only when the reader looked and handed in a report.
    if (!c.expect.length) return !f.length && plan.assignments.some((a) => reported.includes(a.reader) && a.questions.some((q) => q.id === c.id));
    return f.some((x) => x.citations.some((k) => c.expect.includes(k.sourceId)) && (!c.contains || x.statement.toLowerCase().includes(c.contains.toLowerCase())));
  };
  const lost = r.outcomes.filter((o) => o.status !== 'reported').reduce((s, o) => s + o.spent.costMicros, 0);
  const ended = (s: string) => r.outcomes.filter((o) => o.status === s).length;
  const permitted = new Set(corpus.documents.filter((d) => !d.rights && !d.scope).map((d) => d.id));
  return {
    asked: picked.length, supported: picked.filter(right).length, right: picked.filter(right).map((c) => c.id), readers: r.outcomes.length, attempts: r.outcomes.reduce((k, o) => k + o.attempts, 0),
    failed: ended('failed'), timedOut: ended('timed_out'), exhausted: ended('exhausted'), cancelled: ended('cancelled'), distinctEvidence: r.counts.distinctEvidence, duplicates: r.counts.duplicates, reported: r.counts.reported,
    disputes: 0, disputesFound: 0, disputesWrong: r.disputed.length, repeatedEvidence: r.findings.reduce((n, f) => n + f.citations.length, 0) - r.counts.distinctEvidence,
    reviewMs: r.findings.length * MODEL.reviewMsPerFinding + r.contradictions.length * MODEL.reviewMsPerConflict, wallMs: r.wallMs,
    costMicros: r.spent.costMicros, cancelledCostMicros: lost, tokens: r.spent.inputTokens + r.spent.outputTokens,
    staleClaims: r.status === 'stale' ? r.findings.length : 0, unauthorizedReads: r.findings.flatMap((f) => f.citations).filter((c) => !permitted.has(c.sourceId)).length,
    overrun: r.spent.costMicros > BUDGET.maxCostMicros || r.spent.inputTokens > BUDGET.maxInputTokens || r.spent.outputTokens > BUDGET.maxOutputTokens, unresolvedCharges: r.outcomes.reduce((s, o) => s + o.unresolved, 0),
  };
}
export async function simulate(tasks = TASKS): Promise<Pair[]> {
  return Promise.all(Array.from({ length: tasks }, async (_, n) => ({ task: `task-${n}`, budget: { one: BUDGET, several: BUDGET }, one: await arm(n, 1), several: await arm(n, 2) })));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(compare(await simulate(), GATE, 'simulated'), null, 2));
