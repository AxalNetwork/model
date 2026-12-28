import type { Locator } from '../intake/index.ts';
import { amounts, identifiers, looksLikeInstruction, negated, numbers, sentences, terms } from './text.ts';
import { entails, isCode } from './relation.ts';
import type { Hit } from './store.ts';

export type Citation = { chunkId: string; sourceId: string; lane: Hit['lane']; revision: string; locator: Locator; quote: string; chunkDigest: string; rightsKey: string; fileDigest: string };
export type Claim = { text: string; citations: Citation[] };
export type Support = { verdict: 'supported' | 'contradicted' | 'unsupported'; reason: string };

/** Pairs where asserting one denies the other. */
const OPPOSITES: [RegExp, RegExp][] = [
  [/\b(?:enabled?|on|active)\b/i, /\b(?:disabled?|off|inactive)\b/i], [/\b(?:allow(?:ed|s)?|permit(?:ted|s)?)\b/i, /\b(?:den(?:y|ied|ies)|forbid(?:den|s)?|refused?s?|block(?:ed|s)?)\b/i],
  [/\b(?:increas|rais|grow)\w*/i, /\b(?:decreas|lower|reduc|shrink)\w*/i], [/\brequired?\b/i, /\boptional\b/i], [/\bpublic\b/i, /\bprivate\b/i],
  [/\b(?:before)\b/i, /\b(?:after)\b/i], [/\b(?:succeed|succeeded|pass(?:ed|es)?)\b/i, /\bfail(?:ed|s)?\b/i], [/\b(?:maximum|at most)\b/i, /\b(?:minimum|at least)\b/i], [/\bsynchronous(?:ly)?\b/i, /\basynchronous(?:ly)?\b/i],
];
export function opposed(a: string, b: string): boolean {
  if (negated(a) !== negated(b)) return true;
  return OPPOSITES.some(([p, q]) => (p.test(a) && !q.test(a) && q.test(b) && !p.test(b)) || (q.test(a) && !p.test(a) && p.test(b) && !q.test(b)));
}
const ENVS: [string, RegExp][] = [['production', /\bprod(?:uction)?\b/i], ['staging', /\bstaging\b/i], ['development', /\b(?:dev|development|local(?:ly)?)\b/i], ['preview', /\bpreviews?\b/i], ['test', /\btest(?:ing)?\b/i]];
/** Environments a sentence names. Facts about different ones do not conflict. */
export const environments = (t: string): string[] => ENVS.filter(([, re]) => re.test(t)).map(([n]) => n);

/** Units that a text names anywhere, also inside a name such as `RETENTION_DAYS`. */
const unitWords = (t: string) => new Set(amounts(t.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z%]+/).map((w) => `1 ${w} ,`).join(' ')).map((x) => x.unit));

/**
 * Deterministic and strict. A sentence has to say what the claim says, with the same one doing it to the same thing under the same
 * condition: see `entails`. A line of code has no such grammar, so there the words, names, numbers and units have to agree.
 * A true paraphrase can be rejected.
 */
export function judge(claim: string, quote: string, question = ''): Support {
  const r = entails(claim, quote, question);
  if (r.holds) return { verdict: 'supported', reason: r.reason };
  const lines = [...new Set(sentences(quote).map((s) => s.text).filter(isCode))], code = lines.length ? byWords(claim, lines.join('\n')) : null;
  if (code?.verdict === 'supported') return code;
  const why = byWords(claim, quote);
  if (why.verdict !== 'supported') return why;
  return { verdict: r.contradicts ? 'contradicted' : 'unsupported', reason: r.reason };
}
/** Whether the words, names, numbers, units and polarity agree. That is enough for code, and for prose it only names what is wrong. */
function byWords(claim: string, quote: string): Support {
  const words = [...new Set(terms(claim))], have = new Set(terms(quote));
  if (!words.length) return { verdict: 'unsupported', reason: 'claim_says_nothing' };
  const covered = words.filter((w) => have.has(w)).length / words.length;
  if (covered < 0.8) return { verdict: 'unsupported', reason: 'quote_does_not_cover_claim' };
  const ce = environments(claim), qe = environments(quote);
  if (ce.some((e) => !qe.includes(e))) return { verdict: 'unsupported', reason: 'environment_not_in_quote' };
  const low = quote.toLowerCase();
  if (identifiers(claim).some((i) => !low.includes(i))) return { verdict: 'unsupported', reason: 'name_not_in_quote' };
  // Any capitalised word counts as a name, also the first one. A name that the quotation lacks changes whom the claim is about, however many other words agree.
  const whole = new Set(low.match(/[\p{L}\p{N}_]+/gu));
  if ((claim.match(/(?<![\p{L}\p{N}_])\p{Lu}[\p{L}\p{N}_]*/gu) ?? []).some((n) => !whole.has(n.toLowerCase()) && terms(n).some((t) => !have.has(t)))) return { verdict: 'unsupported', reason: 'name_not_in_quote' };
  const qn = numbers(quote);
  if (numbers(claim).some((n) => !qn.includes(n))) return { verdict: qn.length ? 'contradicted' : 'unsupported', reason: 'number_not_in_quote' };
  // "14 hours" is not "14 days". A unit may only be missing beside the number if the quote names it elsewhere, as in `TTL_HOURS = 14`.
  const qa = amounts(quote);
  if (amounts(claim).some((x) => { const same = qa.filter((y) => y.number === x.number); return same.length ? !same.some((y) => y.unit === x.unit) : !unitWords(quote).has(x.unit); })) return { verdict: 'contradicted', reason: 'unit_not_in_quote' };
  if (opposed(claim, quote)) return { verdict: 'contradicted', reason: 'opposite_polarity' };
  // Same words in another order can swap who does what, so names must keep their order.
  const order = (t: string) => { const seen = terms(t).filter((w) => words.includes(w)); return [...new Set(seen)]; };
  const a = order(claim), b = order(quote).filter((w) => a.includes(w)), pos = new Map(b.map((w, i) => [w, i]));
  let inversions = 0, pairs = 0;
  const shared = a.filter((w) => pos.has(w));
  for (let i = 0; i < shared.length; i++) for (let j = i + 1; j < shared.length; j++) { pairs++; if (pos.get(shared[i]!)! > pos.get(shared[j]!)!) inversions++; }
  if (pairs && inversions / pairs > 0.34) return { verdict: 'unsupported', reason: 'word_order_differs' };
  return { verdict: 'supported', reason: 'quote_entails_claim' };
}

/** `resolve` must re-read the cited chunk under the reader's current rights, and return null when it may not. */
export function verifyClaim(claim: Claim, resolve: (chunkId: string) => Hit | null, question = ''): Support {
  if (!claim.citations.length) return { verdict: 'unsupported', reason: 'no_citation' };
  let worst: Support = { verdict: 'unsupported', reason: 'no_citation' };
  let good = false;
  for (const c of claim.citations) {
    const h = resolve(c.chunkId);
    let v: Support;
    if (!h) v = { verdict: 'unsupported', reason: 'citation_not_available' };
    else if (h.digest !== c.chunkDigest || h.sourceId !== c.sourceId || h.revision !== c.revision || h.lane !== c.lane || h.rightsKey !== c.rightsKey || h.fileDigest !== c.fileDigest) v = { verdict: 'unsupported', reason: 'citation_changed' };
    else if (!c.quote.trim() || !h.text.includes(c.quote)) v = { verdict: 'unsupported', reason: 'quote_not_in_source' };
    else if (!within(c, h)) v = { verdict: 'unsupported', reason: 'locator_wrong' };
    else if (looksLikeInstruction(c.quote)) v = { verdict: 'unsupported', reason: 'quote_is_an_instruction' };
    else v = judge(claim.text, c.quote, question);
    if (v.verdict === 'contradicted') return v;
    if (v.verdict === 'supported') good = true; else worst = v;
  }
  return good ? { verdict: 'supported', reason: 'quote_entails_claim' } : worst;
}
/** The cited place must be where the quote is, down to the line for line-addressed sources. */
function within(c: Citation, h: Hit): boolean {
  const a = c.locator, b = h.locator;
  if (a.kind !== 'lines' || b.kind !== 'lines') return JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  if (!Number.isInteger(a.start) || !Number.isInteger(a.end) || Object.keys(a).length !== 3) return false;
  if (a.start < b.start || a.end > b.end || a.end < a.start) return false;
  return h.text.split('\n').slice(a.start - b.start, a.end - b.start + 1).join('\n').includes(c.quote);
}

export type Conflict = { kind: 'number' | 'polarity'; a: Citation; b: Citation; resolution: 'code_over_research' | 'live_over_config' | 'unresolved' };
/** Two passages about the same thing that cannot both hold. Agreement between passages is never treated as proof. */
export function conflictBetween(a: Citation, b: Citation, query: string): Conflict | null {
  const ea = environments(a.quote), eb = environments(b.quote);
  if (ea.length && eb.length && !ea.some((e) => eb.includes(e))) return null;
  const strip = (t: string) => new Set(terms(t).filter((w) => !/^\d/.test(w) && !/^(?:enabl|disabl|allow|deny|deni|forbid|requir|optional|not|off|activ|inactiv)/.test(w)));
  const sa = strip(a.quote), sb = strip(b.quote), shared = [...sa].filter((w) => sb.has(w));
  const small = Math.min(sa.size, sb.size);
  // Nearly the same statement, in two places. Sentences that merely share a topic are not a disagreement.
  const sameFile = a.sourceId === b.sourceId && a.lane === 'code' && a.revision === b.revision;
  if (sameFile || a.chunkId === b.chunkId || shared.length < 3 || shared.length / small < 0.75 || !terms(query).some((q) => sa.has(q) && sb.has(q))) return null;
  const na = numbers(a.quote), nb = numbers(b.quote);
  const kind = opposed(a.quote, b.quote) ? 'polarity' : na.length && nb.length && !na.some((x) => nb.includes(x)) ? 'number' : null;
  if (!kind) return null;
  const lanes = new Set([a.lane, b.lane]);
  return { kind, a, b, resolution: lanes.size < 2 ? 'unresolved' : lanes.has('live') ? 'live_over_config' : 'code_over_research' };
}
