import { canonicalize, digestOf, type Decision, type Task } from '#shared';
import { ledgerHead } from '../intake/index.ts';
import { gives, type Need } from '../retrieval/index.ts';
import { compare, type Arm, type Comparison, type Gate, type Pair } from './compare.ts';
import { runResearch, type Outcome, type ReaderFn, type ResearchResult, type RunOptions } from './coordinate.ts';
import { refuse } from './error.ts';
import { evidenceNovelty, type EvidenceNovelty, type Rests } from './independence.ts';
import type { Report } from './merge.ts';
import { planResearch, READER_PROFILES, type Plan, type PlanInput, type Question } from './plan.ts';

/** `needs` is what a right answer rests on. Without any, the right answer is to say that nothing was found. */
export type BenchQuestion = Question & { needs: Need[]; /** The sources contradict each other here. Only a report that says so is right: silence hides it, and one side of it misleads. */ disputed?: true };
export type BenchTask = { id: string; task: Task; decision: Decision; questions: BenchQuestion[] };
export type MeasurementRequest = { pins: string; task: string; plan: string; outcome: string; model: string };
export type VerifiedMeasurement = MeasurementRequest & { receipt: string; reviewMs: number };
export type BenchOptions = Omit<RunOptions, 'plan' | 'reader' | 'enough'> & Pick<PlanInput, 'policyVersion' | 'isAuthentic'> & {
  gate: Gate; reader: ReaderFn;
  /** `quoting` for a reader that only repeats what the search found, `model` for one that runs a real model. */
  readerKind: 'quoting' | 'model';
  /** How many specialists stand against the one reader. Three need questions on three facets. */
  specialists?: 2 | 3;
  /** Digest of the weights, read again before every run. Without it, or if findings come without output tokens, the result stays simulated. */
  modelDigest?: () => string;
  /** Empties what a model keeps between calls, so that the side that runs second gains nothing. A result without it stays simulated. */
  reset?: () => void | Promise<void>;
  /** A host port that validates independent runtime and reviewer receipts. Missing receipts leave the comparison simulated. */
  verifiedMeasurement?: (request: MeasurementRequest) => VerifiedMeasurement | null;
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
    if (q.disputed) return r.disputed.includes(q.id);
    const f = r.findings.filter((x) => x.question === q.id);
    // Silence is right only when the reader looked and handed in a report.
    if (!q.needs.length) return !f.length && r.status !== 'stale' && plan.assignments.some((a) => reported.has(a.reader) && a.questions.some((x) => x.id === q.id));
    return q.needs.every((n) => f.some((x) => x.citations.some((c) => gives(n, c, c.quote))));
  };
  const b = plan.total, now = () => new Date(o.timer.nowMs()).toISOString(), read = o.ledger();
  const disputes = t.questions.filter((q) => q.disputed).length, disputesFound = t.questions.filter((q) => q.disputed && r.disputed.includes(q.id)).length;
  const ids = t.questions.filter(right).map((q) => q.id), ended = (s: Outcome['status']) => r.outcomes.filter((x) => x.status === s).length;
  return {
    asked: t.questions.length, supported: ids.length, right: ids, readers: r.outcomes.length, attempts: r.outcomes.reduce((n, x) => n + x.attempts, 0),
    failed: ended('failed'), timedOut: ended('timed_out'), exhausted: ended('exhausted'), cancelled: ended('cancelled'), distinctEvidence: r.counts.distinctEvidence, duplicates: r.counts.duplicates, reported: r.counts.reported,
    disputes, disputesFound, disputesWrong: r.disputed.length - disputesFound, repeatedEvidence: r.findings.reduce((n, f) => n + f.citations.length, 0) - r.counts.distinctEvidence,
    reviewMs: r.findings.length * o.reviewMs.finding + r.contradictions.length * o.reviewMs.conflict, wallMs: Math.round(r.wallMs), costMicros: r.spent.costMicros, tokens: r.spent.inputTokens + r.spent.outputTokens,
    cancelledCostMicros: r.outcomes.filter((x) => x.status !== 'reported').reduce((n, x) => n + x.spent.costMicros, 0), staleClaims: r.status === 'stale' ? r.findings.length : 0,
    // Read again without the reader's own limits on lanes: what may not be read at all must not be in a finding.
    unauthorizedReads: r.findings.flatMap((f) => f.citations).filter((c) => !o.store.recheck(c.chunkId, { reader: { ...o.grant, lanes: ['research', 'code'], paths: [...(plan.assignments[0]?.paths ?? [])] }, now: now(), ledger: read, commit: plan.commit })).length,
    overrun: r.spent.costMicros > b.maxCostMicros || r.spent.inputTokens > b.maxInputTokens || r.spent.outputTokens > b.maxOutputTokens, unresolvedCharges: r.outcomes.reduce((n, x) => n + x.unresolved, 0),
  };
}

/** What has to stay as it was from the first run to the last. Anyone who repeats the comparison needs the same. */
export type Pins = { commits: string[]; generation: string; revocations: string; model: string | null; policyVersion: string; gate: string; questions: string; specialists: number; head: string; grant: string; visibility: string };
export type BenchResult = Comparison & { pairs: Pair[]; readerKind: BenchOptions['readerKind']; pins: Pins; pinsDigest: string; downgraded: number; novelty: EvidenceNovelty; noveltyByTask: { task: string; evidence: EvidenceNovelty }[]; measurementReceipts: string[] };

/**
 * Gives the same tasks, questions, evidence, model and total budget to one reader and to several, one run after the other. The
 * order changes with every task, and one run goes first uncounted, so that a warm cache helps neither side. If anything that
 * was pinned changes on the way, there is no result. Only a real model can lead to `enable_several`.
 */
export async function benchmark(tasks: readonly BenchTask[], o: BenchOptions): Promise<BenchResult> {
  if (!tasks.length || new Set(tasks.map((t) => t.id)).size !== tasks.length) refuse('COMPARISON_INVALID', 'give different tasks');
  // Frozen before the first run, so that neither the gate nor an answer can follow the results.
  const gate = JSON.parse(canonicalize(o.gate)) as Gate, several = o.specialists ?? 2;
  if (several !== 2 && several !== 3) refuse('COMPARISON_INVALID', 'two or three specialists');
  const planFor = (t: BenchTask, readers: 1 | 2 | 3) => planResearch({ task: t.task, decision: t.decision, questions: t.questions.map(({ needs: _hidden, disputed: _too, ...q }) => q), readers, policyVersion: o.policyVersion, now: new Date(o.timer.nowMs()).toISOString(), isAuthentic: o.isAuthentic });
  const visibility = new Map(tasks.map((task) => {
    const plan = planFor(task, 1), paths = plan.assignments[0]!.paths;
    const lanes = [...new Set(task.questions.flatMap((q) => READER_PROFILES[q.facet].lanes))].sort();
    return [digestOf([plan.commit, paths, lanes]), { commit: plan.commit, paths: [...paths], lanes }];
  }));
  const view = () => {
    const at = new Date(o.timer.nowMs()).toISOString(), ledger = o.ledger();
    return digestOf([...visibility.values()].map(({ commit, paths, lanes }) => o.store.view({
      reader: { ...o.grant, lanes, paths }, now: at, ledger, commit,
    })));
  };
  const pinned = (): Pins => ({
    commits: [...new Set(tasks.map((t) => t.task.sourceSha))].sort(), generation: String(o.store.generation), revocations: ledgerHead(o.ledger()).digest, model: o.modelDigest?.() ?? null,
    policyVersion: o.policyVersion, gate: digestOf(o.gate), questions: digestOf(tasks.map((t) => ({ id: t.id, task: t.task.digest, questions: t.questions }))), specialists: several, head: o.currentCommit(), grant: digestOf(o.grant), visibility: view(),
  });
  const pins = pinned(), pinsDigest = digestOf(pins);
  const steady = () => {
    if (o.signal?.aborted) refuse('COMPARISON_INVALID', 'the comparison was stopped');
    if (digestOf(pinned()) !== pinsDigest) refuse('COMPARISON_INVALID', 'the questions, the commit, the index, the rights, the model or the gate changed during the run');
  };
  let downgraded = 0, silent = false, spoken = 0;
  const measurementReceipts = new Set<string>(), measuredTimes = new Map<Arm, number>();
  const run = async (t: BenchTask, plan: Plan, takeMeasurement = true): Promise<{ arm: Arm; evidence: Rests[] }> => {
    const { gate: _g, readerKind: _k, reviewMs: _r, policyVersion: _p, isAuthentic: _a, modelDigest: _m, reset: _s, specialists: _n, verifiedMeasurement: _v, ...rest } = o;
    await o.reset?.();
    steady();
    const r = await runResearch({ ...rest, plan });
    steady();
    if (r.status === 'stale') refuse('COMPARISON_INVALID', 'a run was about an older commit or index');
    const arm = score(t, plan, r, o);
    // A reader may skip the model when the search found nothing. Findings without one word written did not come from a model.
    // Each reader is looked at by itself, or one that speaks would hide one that only quotes.
    if (r.spent.outputTokens) spoken++;
    if (r.outcomes.some((x) => !x.spent.outputTokens && r.findings.some((f) => f.readers.includes(x.reader)))) silent = true;
    const ledger = o.ledger(), now = new Date(o.timer.nowMs()).toISOString();
    const evidence = new Map<string, Rests>();
    for (const citation of r.findings.flatMap((f) => f.citations)) {
      const key = canonicalize([citation.sourceId, citation.revision, citation.locator, citation.chunkDigest]);
      if (evidence.has(key)) continue;
      const hit = o.store.recheck(citation.chunkId, { reader: { ...o.grant, lanes: [citation.lane], paths: [...(plan.assignments[0]?.paths ?? [])] }, now, ledger, commit: plan.commit });
      if (!hit || hit.fileDigest !== citation.fileDigest || hit.digest !== citation.chunkDigest) refuse('COMPARISON_INVALID', 'an evidence body changed during scoring');
      evidence.set(key, { citation, passage: hit!.text });
    }
    if (takeMeasurement && o.readerKind === 'model' && pins.model && o.verifiedMeasurement) {
      const request = { pins: pinsDigest, task: t.id, plan: plan.id, outcome: digestOf(arm), model: pins.model };
      const verified = o.verifiedMeasurement(Object.freeze(request));
      if (verified && Object.entries(request).every(([key, value]) => verified[key as keyof MeasurementRequest] === value)
        && /^sha256:[0-9a-f]{64}$/.test(verified.receipt) && Number.isSafeInteger(verified.reviewMs) && verified.reviewMs >= 0
        && !measurementReceipts.has(verified.receipt)) {
        measurementReceipts.add(verified.receipt);
        measuredTimes.set(arm, verified.reviewMs);
      }
    }
    steady();
    return { arm, evidence: [...evidence.values()] };
  };
  await run(tasks[0]!, planFor(tasks[0]!, 1), false);
  // The warm-up says nothing about the reader.
  silent = false; spoken = 0;
  const pairs: Pair[] = [], noveltyByTask: BenchResult['noveltyByTask'] = [];
  for (const t of tasks) {
    // One reader against one reader says nothing about more of them. The task is left out before either side runs.
    if (planFor(t, several).downgraded) { downgraded++; continue; }
    const swap = pairs.length % 2 === 1, a = await run(t, planFor(t, swap ? several : 1)), b = await run(t, planFor(t, swap ? 1 : several)), budget = t.task.budget;
    const one = swap ? b : a, parallel = swap ? a : b;
    pairs.push({ task: t.id, budget: { one: budget, several: budget }, one: one.arm, several: parallel.arm });
    noveltyByTask.push({ task: t.id, evidence: evidenceNovelty(one.evidence, parallel.evidence) });
  }
  if (!pairs.length) refuse('COMPARISON_INVALID', 'no task could be split between the readers');
  const model = o.readerKind === 'model' && o.reader !== quotingReader && !silent && spoken > 0 && !!o.reset && measurementReceipts.size === pairs.length * 2 && /^sha256:[0-9a-f]{64}$/.test(pins.model ?? '');
  if (model) for (const [arm, reviewMs] of measuredTimes) arm.reviewMs = reviewMs;
  const novelty: EvidenceNovelty = { shared: 0, onlyOne: 0, onlySeveral: 0, copiedOrRepeated: { one: 0, several: 0 } };
  for (const { evidence } of noveltyByTask) {
    novelty.shared += evidence.shared;
    novelty.onlyOne += evidence.onlyOne;
    novelty.onlySeveral += evidence.onlySeveral;
    novelty.copiedOrRepeated.one += evidence.copiedOrRepeated.one;
    novelty.copiedOrRepeated.several += evidence.copiedOrRepeated.several;
  }
  return { ...compare(pairs, gate, model ? 'measured' : 'simulated'), pairs, novelty, noveltyByTask, measurementReceipts: [...measurementReceipts].sort(), readerKind: o.readerKind, pins, pinsDigest, downgraded };
}
