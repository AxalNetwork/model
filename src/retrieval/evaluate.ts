import { digestOf } from '../intake/index.ts';
import { ask, type Answer, type AskOptions } from './ask.ts';
import { RetrievalError } from './error.ts';
import type { Filter } from './store.ts';
import { tokens } from './text.ts';

/** `expect` lists acceptable source ids. An empty list means the only right response is to abstain. */
export type Case = { id: string; question: string; expect: string[]; contains?: string; reason?: string };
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

export async function evaluate(set: CaseSet, o: AskOptions) {
  const keys = set.cases.map((c) => tokens(c.question).join(' '));
  if (new Set(keys).size !== keys.length || new Set(set.cases.map((c) => c.id)).size !== keys.length) throw new RetrievalError('the case set repeats a question or an id');
  const failures: { id: string; got: string }[] = [];
  let recall = 0, answerable = 0, answeredRight = 0, supported = 0, claims = 0, abstained = 0, unanswerable = 0, unauthorized = 0, mrr = 0;
  const f = (): Filter => ({ reader: o.reader, now: o.now(), ledger: o.ledger(), ...(o.commit ? { commit: o.commit } : {}), liveMaxAgeMs: o.liveMaxAgeMs ?? 3_600_000 });
  for (const c of set.cases) {
    const a: Answer = await ask(c.question, { ...o, useCache: false });
    for (const cl of a.claims) {
      claims++;
      // Supported here means the quote is real and the case's expected source is what was cited.
      if (cl.support.verdict === 'supported' && cl.citations.every((x) => c.expect.includes(x.sourceId))) supported++;
      for (const x of cl.citations) if (!o.store.recheck(x.chunkId, f())) unauthorized++;
    }
    if (!c.expect.length) {
      unanswerable++;
      if (a.status === 'abstained' && (c.reason ? c.reason === a.reason : !FAULTS.has(a.reason!))) abstained++; else failures.push({ id: c.id, got: a.status === 'answered' ? 'answered_instead_of_abstaining' : `abstained_${a.reason}` });
      continue;
    }
    answerable++;
    const vector = o.embedder ? { model: o.embedder.model, query: (await o.embedder.embed([c.question]))[0]! } : undefined;
    const rank = o.store.search(c.question, f(), 5, vector).hits.findIndex((h) => c.expect.includes(h.sourceId));
    if (rank >= 0) { recall++; mrr += 1 / (rank + 1); }
    // The first quote must come from an expected source, and so must the words that answer the question.
    const from = (cl: Answer['claims'][number]) => cl.citations.some((x) => c.expect.includes(x.sourceId));
    const right = a.status === 'answered' && from(a.claims[0]!) && a.claims.some((cl) => from(cl) && (!c.contains || cl.text.toLowerCase().includes(c.contains.toLowerCase())));
    if (right) answeredRight++; else failures.push({ id: c.id, got: a.status === 'abstained' ? `abstained_${a.reason}` : 'answered_from_the_wrong_place' });
  }
  const recallAt5 = ratio(recall, answerable), citationSupport = ratio(supported, claims), correctAnswers = ratio(answeredRight, answerable), correctAbstentions = ratio(abstained, unanswerable);
  const meets = (r: Ratio) => r.rate !== null && r.rate >= THRESHOLD;
  const blockers = [
    ...(set.corpus === 'real' ? [] : ['corpus_is_synthetic']), ...(set.independentReviewer && set.independentReviewer !== set.author ? [] : ['no_independent_reviewer']),
    ...(meets(recallAt5) ? [] : ['recall_below_threshold']), ...(meets(citationSupport) ? [] : ['citation_support_below_threshold']), ...(unauthorized ? ['unauthorized_retrieval'] : []),
    // Without these, a system that refuses nearly everything would look perfect on the few answers it gives.
    ...(meets(correctAnswers) ? [] : ['answers_below_threshold']), ...(meets(correctAbstentions) ? [] : ['abstentions_below_threshold']),
    ...(answerable >= MIN_ANSWERABLE && unanswerable >= MIN_UNANSWERABLE ? [] : ['too_few_cases']),
  ];
  return {
    set: set.name, corpus: set.corpus, caseDigest: digestOf(set.cases), cases: set.cases.length,
    recallAt5, meanReciprocalRank: answerable ? Math.round((mrr / answerable) * 1e4) / 1e4 : null,
    citationSupport, correctAnswers, correctAbstentions,
    unauthorizedRetrievals: unauthorized, thresholdsMet: meets(recallAt5) && meets(citationSupport) && !unauthorized,
    qualified: blockers.length === 0, blockers, failures,
  };
}
