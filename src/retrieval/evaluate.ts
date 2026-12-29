import { digestOf } from '../intake/index.ts';
import { ask, filterOf, type Answer, type AskOptions } from './ask.ts';
import { RetrievalError } from './error.ts';
import { find } from './find.ts';
import type { Hit } from './store.ts';
import { tokens } from './text.ts';

/** Lines of one file that answer on their own. */
export type Place = { path: string; start: number; end: number };
/** One thing the answer needs. Any of its passages will do, if what is quoted holds one of the `contains` texts. */
export type Need = { contains: string[]; passages: Place[] };
/**
 * `expect` lists acceptable source ids. An empty list means the only right response is to abstain.
 * With `groups`, being in the right file is not enough: a passage or quote must be at a listed place and hold the fact.
 */
export type Case = { id: string; question: string; expect: string[]; contains?: string; reason?: string; kind?: string; groups?: Need[] };
export type CaseSet = { name: string; corpus: 'synthetic' | 'real'; author: string; independentReviewer: string | null; cases: Case[] };
export type Ratio = { passed: number; of: number; rate: number | null; lower95: number | null };

/** Rate with the lower end of its 95% Wilson interval, so a small sample cannot look certain. */
export function ratio(passed: number, of: number): Ratio {
  if (!of) return { passed, of, rate: null, lower95: null };
  const z = 1.96, p = passed / of, r = (x: number) => Math.round(x * 1e4) / 1e4;
  return { passed, of, rate: r(p), lower95: r((p + (z * z) / (2 * of) - z * Math.sqrt((p * (1 - p)) / of + (z * z) / (4 * of * of))) / (1 + (z * z) / of)) };
}

export const THRESHOLD = 0.98;
/** The fewest cases a result may rest on. This is our own floor. Issue #9 does not set one. */
export const MIN_ANSWERABLE = 100, MIN_UNANSWERABLE = 20;
/** Refusals that say something was broken, not that the system knew it could not answer. */
const FAULTS = new Set(['revocation_state_unavailable', 'evidence_withdrawn']);

export type Spot = { sourceId: string; locator: Hit['locator'] };
const plain = (t: string) => t.toLowerCase().split(/\s+/).join(' ');
const inFile = (n: Need, at: Spot) => n.passages.some((p) => p.path === at.sourceId);
export const holds = (n: Need, at: Spot, text: string) => {
  const l = at.locator;
  return n.passages.some((p) => p.path === at.sourceId && (l.kind !== 'lines' || (l.start <= p.end && l.end >= p.start))) && (!n.contains.length || n.contains.some((x) => plain(text).includes(plain(x))));
};
/** Whether one quote, standing where it does, gives one of the things an answer needs. */
export const gives = holds;
/** What a case needs, in one form. A set that names files only is satisfied by any passage of such a file that holds the text. */
export const needsOf = (c: Case): Need[] => c.groups ?? (c.expect.length ? [{ contains: c.contains ? [c.contains] : [], passages: c.expect.map((path) => ({ path, start: 1, end: Number.MAX_SAFE_INTEGER })) }] : []);

export async function evaluate(set: CaseSet, o: AskOptions, clock: () => number = () => 0) {
  const keys = set.cases.map((c) => tokens(c.question).join(' '));
  if (new Set(keys).size !== keys.length || new Set(set.cases.map((c) => c.id)).size !== keys.length) throw new RetrievalError('the case set repeats a question or an id');
  const failures: { id: string; got: string }[] = [], times: number[] = [], kinds = new Map<string, { right: number; of: number }>();
  let covered = 0, files = 0, passages = 0, answerable = 0, answeredRight = 0, supported = 0, claims = 0, abstained = 0, unanswerable = 0, unauthorized = 0, mrr = 0, led = 0, refused = 0;
  const f = () => filterOf(o);
  for (const c of set.cases) {
    const start = clock();
    const a: Answer = await ask(c.question, { ...o, useCache: false });
    times.push(clock() - start);
    const needs = needsOf(c), good = (cl: Answer['claims'][number], n: Need) => cl.citations.some((x) => holds(n, x, cl.text));
    for (const cl of a.claims) {
      claims++;
      // Supported here means the quote is real and stands at a place that the case says answers it.
      if (cl.support.verdict === 'supported' && needs.some((n) => good(cl, n))) supported++;
      for (const x of cl.citations) if (!o.store.recheck(x.chunkId, f())) unauthorized++;
    }
    const kind = kinds.get(c.kind ?? 'all') ?? { right: 0, of: 0 };
    kinds.set(c.kind ?? 'all', kind); kind.of++;
    if (!needs.length) {
      unanswerable++;
      if (a.status === 'abstained' && (c.reason ? c.reason === a.reason : !FAULTS.has(a.reason!))) { abstained++; kind.right++; } else failures.push({ id: c.id, got: a.status === 'answered' ? 'answered_instead_of_abstaining' : `abstained_${a.reason}` });
      continue;
    }
    answerable++;
    if (needs.every((n) => a.claims.some((cl) => cl.support.verdict === 'supported' && good(cl, n)))) covered++;
    const top = (await find(c.question, f(), o)).candidates.slice(0, 5).map((x) => x.hit), rank = top.findIndex((h) => inFile(needs[0]!, h));
    const seen = needs.every((n) => top.some((h) => holds(n, h, h.text)));
    if (needs.every((n) => top.some((h) => inFile(n, h)))) files++;
    if (seen) passages++;
    if (rank >= 0) mrr += 1 / (rank + 1);
    if (a.status === 'abstained') { refused++; if (seen && a.leads.length) led++; }
    if (a.status === 'answered' && needs.every((n) => a.claims.some((cl) => good(cl, n)))) { answeredRight++; kind.right++; } else failures.push({ id: c.id, got: a.status === 'abstained' ? `abstained_${a.reason}` : 'answered_from_the_wrong_place' });
  }
  times.sort((a, b) => a - b);
  const at = (p: number) => Math.round(times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0);
  const citationCoverage = ratio(covered, answerable);
  const recallAt5 = ratio(files, answerable), passageRecallAt5 = ratio(passages, answerable), citationSupport = ratio(supported, claims), correctAnswers = ratio(answeredRight, answerable), correctAbstentions = ratio(abstained, unanswerable);
  const meets = (r: Ratio) => r.rate !== null && r.rate >= THRESHOLD;
  const blockers = [
    ...(set.corpus === 'real' ? [] : ['corpus_is_synthetic']), ...(set.independentReviewer && set.independentReviewer !== set.author ? [] : ['no_independent_reviewer']),
    ...(meets(recallAt5) ? [] : ['recall_below_threshold']), ...(meets(passageRecallAt5) ? [] : ['passage_recall_below_threshold']), ...(meets(citationSupport) ? [] : ['citation_support_below_threshold']), ...(meets(citationCoverage) ? [] : ['citation_coverage_below_threshold']), ...(unauthorized ? ['unauthorized_retrieval'] : []),
    // Without these, a system that refuses nearly everything would look perfect on the few answers it gives.
    ...(meets(correctAnswers) ? [] : ['answers_below_threshold']), ...(meets(correctAbstentions) ? [] : ['abstentions_below_threshold']),
    ...(answerable >= MIN_ANSWERABLE && unanswerable >= MIN_UNANSWERABLE ? [] : ['too_few_cases']),
  ];
  return {
    set: set.name, corpus: set.corpus, caseDigest: digestOf(set.cases), cases: set.cases.length,
    /** The right file among the first five passages, and the right passage itself. */
    recallAt5, passageRecallAt5, meanReciprocalRank: answerable ? Math.round((mrr / answerable) * 1e4) / 1e4 : null,
    /** Claims with a right citation, among the claims made. It says nothing about questions that were refused. */ citationSupport,
    /** Answerable questions, refused ones included, whose whole answer is given by right citations. */ citationCoverage,
    correctAnswers, correctAbstentions, /** Refusals of an answerable question whose leads still show the place. */ refusalsWithTheRightLead: ratio(led, refused),
    byKind: Object.fromEntries([...kinds].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, ratio(v.right, v.of)])),
    latencyMs: { p50: at(0.5), p95: at(0.95) }, unauthorizedRetrievals: unauthorized, thresholdsMet: meets(recallAt5) && meets(citationSupport) && meets(citationCoverage) && !unauthorized,
    qualified: blockers.length === 0, blockers, failures,
  };
}
