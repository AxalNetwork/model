import { filterOf, needsLive, type Lead } from './ask.ts';
import { conflictBetween, environments, judge, verifyClaim, type Citation, type Claim, type Conflict, type Support } from './claims.ts';
import { evidenceFor } from './evidence.ts';
import { related } from './expand.ts';
import { find, type FindOptions } from './find.ts';
import { fitsKind, kindOf, type Kind } from './kind.ts';
import { givesAmount } from './rank.ts';
import { isCode } from './source-text.ts';
import { withoutTwins } from './twins.ts';
import type { LedgerEntry } from '../intake/index.ts';
import type { Filter, Hit, Reader } from './store.ts';
import { identifiers, properNames, sentences, terms } from './text.ts';

export type CheckOptions = FindOptions & { reader: Reader; now: () => string; ledger: () => LedgerEntry[]; liveMaxAgeMs?: number };
export type Checked = {
  /** `verified`: every claim holds. `partial`: some do, and only those are kept. `refused`: nothing may be said. */
  status: 'verified' | 'partial' | 'refused';
  kept: (Claim & { support: Support })[];
  dropped: { text: string; reason: string }[];
  conflicts: Conflict[];
  reason: string | null;
  /** Where to look instead. Nobody claims that these answer. */
  leads: Lead[];
};
/** Share of the question that a quote, with its title and headings, must be about. Set on development questions. */
export const MIN_ABOUT = 0.2;

/** The same for a document, where words with the same meaning count too. Set on the invented studios A and B. */
export const MIN_SPOKEN = 0.2;
const ROLE = /\b(?:partners?|founders?|owners?|leads?|managers?|heads? of|teams?|officers?|directors?|engineers?|committee|board|counsel|bookkeepers?|accountants?|chief|ceo|cto|cfo|coo|chair|secretary|assistants?|analysts?|associates?|admins?|administrators?|operators?|reviewers?|members?|investors?|clients?|customers?|auditors?|lawyers?|workers?|services?|staff|users?)\b/gi;
/** Whether a claim names somebody that the question did not already name. */
function somebody(question: string, claim: string): boolean {
  const known = new Set(terms(`${question} Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April June July August September October November December`));
  claim = claim.replaceAll('|', ',');
  const first = /^\W*(\p{Lu}[\p{L}]+)\s+(?:\p{Lu}|(?:has|is|was|will|and|must|may|can)\b|\p{Ll}+s\b)/u.exec(claim)?.[1];
  return [...properNames(claim), ...(claim.match(ROLE) ?? []), ...(first ? [first] : [])].some((n) => terms(n).some((t) => !known.has(t)));
}
const NUMBER = /\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half|both|none|all)\b/i;
/** What also answers, although it is not the usual kind: "after 90 days" to when, 13% to how much something fell, "17 of the 23" to how many, and a budget in tokens. */
const ALSO: Partial<Record<Kind, (question: string, claim: string) => boolean>> = {
  date: (_, c) => /\b(?:after|within|before|until|every|once|as soon as|when|at noon|at midnight)\b/i.test(c),
  money: (q, c) => /\d/.test(c) && (/%|per ?cent/i.test(c) ? /\b(?:drop|fall|fell|rise|rose|grow|grew|push|increase|decrease|cut|save|change|fee)\w*\b/i.test(q) : !/\b(?:how much|costs?|price|salary|pays?|paid|valuation|valued|worth|raised?|invoice|loan|grant|cheque|earn|spen[dt])\b/i.test(q)),
  time: (q, c) => /\bhow often\b/i.test(q) && /\b(?:every|each|daily|weekly|monthly|once|twice)\b/i.test(c),
  count: (_, c) => /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten) (?:(?:out )?of|and) (?:the )?(?:\d+|\w+)\b|\bup to\b/i.test(c) || /\d,\d{3}\b/.test(c),
  multiple: (_, c) => NUMBER.test(c) && /\btimes\b/i.test(c),
};
/** Why the claim is no answer to this question, although it is about the same thing. */
export function otherAnswer(question: string, claim: string, hit: Pick<Hit, 'title' | 'heading'>, quote: string): string | null {
  const kind = kindOf(question);
  if (kind === 'person' ? !somebody(question, claim) : fitsKind(question, claim, `${hit.title} ${quote.split('\n')[0]}`) === false && !(kind && ALSO[kind]?.(question, claim))) return 'claim_is_another_kind_of_answer';
  return null;
}

/** Whether a true quotation is about this question at all. Related words count half. */
export function about(question: string, claim: string, hit: Pick<Hit, 'title' | 'heading' | 'sourceId'> & { text?: string; lane?: Hit['lane'] }, quote: string, weights: Map<string, number>): { ok: boolean; share: number; reason: string } {
  const q = [...new Set(terms(question))], have = new Set(terms([quote, hit.title, ...hit.heading].join(' '))), total = q.reduce((s, t) => s + (weights.get(t) ?? 0), 0) || 1;
  const share = q.reduce((s, t) => s + (weights.get(t) ?? 0) * (have.has(t) ? 1 : related(t).some((r) => have.has(r)) ? 0.5 : 0), 0) / total;
  const names = identifiers(question), where = `${quote} ${hit.title} ${hit.heading.join(' ')} ${hit.sourceId}`.toLowerCase();
  // A path says where to look. What the question is about is the other name, if there is one.
  const inner = names.filter((n) => !/\/|\.\w{1,5}$/.test(n)), subject = inner.length ? inner : names;
  // "It retries 5 times" may lean on the sentence before it, unless the quotation names something of its own.
  const nearby = !identifiers(quote).length && subject.some((n) => (hit.text ?? '').toLowerCase().includes(n));
  // `relayQueue` and "relay queue" are one name.
  const plain = (t: string) => t.replace(/[\s_-]+/g, ''), all = plain(where);
  if (subject.length && !nearby && !subject.some((n) => all.includes(plain(n).replace(/s$/, '')))) return { ok: false, share, reason: 'quote_does_not_name_the_subject' };
  // A document says things in other words than the question, so meanings count there. Among code they turned away as many right passages as wrong ones.
  const code = hit.lane !== 'research' || isCode(quote), spoken = code ? 1 : evidenceFor(question, new Map(q.map((t) => [t, weights.get(t) ?? 1])))({ title: hit.title, heading: hit.heading, text: quote }).cover;
  if (code ? share < MIN_ABOUT : spoken < MIN_SPOKEN) return { ok: false, share, reason: 'quote_is_about_something_else' };
  if (!givesAmount(question, claim)) return { ok: false, share, reason: 'claim_gives_no_amount' };
  const other = code ? null : otherAnswer(question, claim, hit, quote);
  if (other) return { ok: false, share, reason: other };
  return { ok: true, share, reason: 'quote_is_about_the_question' };
}

/** Looks at the sentences that carry the claim. What they say about an environment has to be asked for or passed on. */
function sameEnvironment(question: string, claim: string, quote: string): boolean {
  const asked = environments(question), said = environments(claim), all = sentences(quote).map((s) => s.text), carry = all.filter((s) => judge(claim, s, question).verdict === 'supported');
  return (carry.length ? carry : [quote]).some((s) => { const e = environments(s); return !e.length || (asked.length ? e.some((x) => asked.includes(x)) : e.some((x) => said.includes(x))); });
}

/**
 * Checks an answer that somebody else wrote, such as a model, before anyone reads it. A citation has to be real, current,
 * readable by this reader, about the question, and enough for its claim. The index is also searched for passages that
 * say the opposite, because a true quotation can come from the side that lost.
 */
export async function checkAnswer(question: string, claims: Claim[], o: CheckOptions): Promise<Checked> {
  const refused = (reason: string, x: Partial<Checked> = {}): Checked => ({ status: 'refused', kept: [], dropped: [], conflicts: [], leads: [], ...x, reason });
  const filter = () => filterOf(o);
  let f: Filter;
  try { f = filter(); o.store.assertCurrent(f.ledger); } catch { return refused('revocation_state_unavailable'); }
  const { candidates, weights } = await find(question, f, { ...o, fresh: filter }), live = needsLive(question);
  const rivals = withoutTwins(question, candidates).slice(0, 12).filter((c) => o.store.standing(c.hit) === 'current').flatMap(({ hit }) => sentences(hit.text).map((s): Citation => ({ chunkId: hit.chunkId, sourceId: hit.sourceId, lane: hit.lane, revision: hit.revision, locator: hit.locator, quote: s.text, chunkDigest: hit.digest, rightsKey: hit.rightsKey, fileDigest: hit.fileDigest })));
  const kept: Checked['kept'] = [], dropped: Checked['dropped'] = [], conflicts = new Map<string, Conflict>();
  let open = false;
  for (const claim of claims) {
    const read = (id: string) => o.store.recheck(id, f), drop = (reason: string) => { dropped.push({ text: claim.text, reason }); };
    const support = verifyClaim(claim, read, question);
    if (support.verdict !== 'supported') {
      // A source that moved on is told apart from one that is closed to this reader or was never there.
      const moved = support.reason === 'citation_not_available' && claim.citations.some((c) => { const r = o.store.usableRevision(c.sourceId, f); return r !== null && r !== c.revision; });
      drop(moved ? 'citation_is_stale' : support.reason); continue;
    }
    const supporting = claim.citations.filter((c) => verifyClaim({ text: claim.text, citations: [c] }, read, question).verdict === 'supported');
    const current = supporting.filter((c) => o.store.standing(c) === 'current');
    if (!current.length) { drop(o.store.standing(supporting[0]!) === 'draft' ? 'source_is_a_draft' : 'source_is_outdated'); continue; }
    const appropriate = live ? current.filter((c) => c.lane === 'live') : current;
    if (!appropriate.length) { drop('needs_live_observation'); continue; }
    const verdicts = appropriate.map((c) => ({ citation: c, ...about(question, claim.text, read(c.chunkId)!, c.quote, weights) }));
    const onTopic = verdicts.filter((v) => v.ok);
    if (!onTopic.length) { drop(verdicts[0]!.reason); continue; }
    // A fact about one environment is not one about all of them, and not one about another.
    const good = onTopic.map((v) => v.citation).filter((c) => sameEnvironment(question, claim.text, c.quote));
    if (!good.length) { drop('quote_is_about_another_environment'); continue; }
    const against = good.flatMap((c) => sentences(c.quote).flatMap((s) => rivals.flatMap((r) => conflictBetween({ ...c, quote: s.text }, r, question) ?? [])));
    const lost = against.find((x) => (x.resolution === 'live_over_config' && x.b.lane === 'live' && x.a.lane !== 'live') || (x.resolution === 'code_over_research' && x.b.lane === 'code' && x.a.lane !== 'code'));
    for (const conflict of against) {
      const pair = [conflict.a, conflict.b].map((c) => JSON.stringify([c.chunkId, c.quote])).sort();
      const key = JSON.stringify(pair);
      if (!conflicts.has(key)) conflicts.set(key, conflict);
    }
    if (lost) { drop(lost.resolution === 'live_over_config' ? 'an_observation_says_otherwise' : 'the_code_says_otherwise'); continue; }
    if (against.some((x) => x.resolution === 'unresolved')) { open = true; drop('sources_disagree'); continue; }
    kept.push({ ...claim, citations: good, support });
  }
  // Read once more: rights can end while a model reranks.
  try {
    const end = filter(), ok = (id: string) => o.store.recheck(id, end);
    const leads = candidates.slice(0, 5).map((c) => c.hit).filter((h) => ok(h.chunkId)).map((h): Lead => ({ chunkId: h.chunkId, sourceId: h.sourceId, lane: h.lane, revision: h.revision, locator: h.locator }));
    const both = [...conflicts.values()].filter((c) => ok(c.a.chunkId) && ok(c.b.chunkId)), still = kept.flatMap((k) => {
      const citations = k.citations.filter((c) => verifyClaim({ text: k.text, citations: [c] }, ok, question).verdict === 'supported');
      if (citations.length) return [{ ...k, citations }];
      dropped.push({ text: k.text, reason: 'evidence_withdrawn' });
      return [];
    });
    if (open) return refused('conflicting_evidence', { dropped, conflicts: both, leads });
    if (!still.length) return refused(dropped[0]?.reason ?? 'no_claim', { dropped, conflicts: both, leads });
    return { status: dropped.length ? 'partial' : 'verified', kept: still, dropped, conflicts: both, reason: null, leads: [] };
  } catch { return refused('revocation_state_unavailable'); }
}
