import type { Locator } from '../intake/index.ts';
import { amounts, identifiers, looksLikeInstruction, negated, numbers, sentences, terms } from './text.ts';
import { entails, verbatim } from './relation.ts';
import { compareStatements, readStatement, statementsOf, type Statement } from './quantity.ts';
import { sourceText, type SourceText } from './source-text.ts';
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
 * condition: see `entails`. That holds for documents and for comments. A line that runs has no such grammar, so there the words, names,
 * numbers and units have to agree. A message or a name is not what a program does. A true paraphrase can be rejected.
 */
export function judge(claim: string, quote: string, question = ''): Support {
  if (verbatim(claim, quote)) return { verdict: 'supported', reason: 'quote_entails_claim' };
  const text = sourceText(quote), r = entails(claim, text.statements, question);
  if (r.holds) return { verdict: 'supported', reason: r.reason };
  const code = inCode(claim, text);
  if (code) return code;
  if (text.messages.some((m) => entails(claim, m, question).holds)) return { verdict: 'unsupported', reason: 'only_in_a_message' };
  if (text.disabled.length && byWords(claim, text.disabled.join('\n')).verdict === 'supported') return { verdict: 'unsupported', reason: 'only_in_disabled_code' };
  const why = byWords(claim, quote);
  if (why.verdict !== 'supported') return why;
  return { verdict: r.contradicts ? 'contradicted' : 'unsupported', reason: r.reason };
}
const SWITCH = /(?:^|[\s{(,.])["']?([A-Za-z_$][\w$]*)["']?\s*[:=]\s*(true|false)\b/g, STATE = /^(?:enabl|disabl|on|off|activ|inactiv|is|has|use|should|allow|not|no)$/;
const DECLARED = /\b(?:function|class|def|interface|type)\s+([\w$]+)|\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/g;
const UNIT_WORD = /^(?:m?s|sec|second|minut|hour|day|week|month|quarter|year|byte|percent)$/;
const LIMIT = /\b(?:only|unless|except|if|until|when|once|not|never|no|at most|at least|up to|before|after)\b/gi;
/** What the lines that run show about the claim, or `null` if they do not settle it. */
function inCode(claim: string, { code }: SourceText): Support | null {
  if (!code.length) return null;
  const text = code.map((l) => l.text).join('\n'), words = [...new Set(terms(claim))];
  // `exporterEnabled: false` holds the words of "the exporter is enabled" and says the opposite.
  const matter = words.filter((w) => !STATE.test(w));
  for (const [, name, value] of text.matchAll(SWITCH)) {
    const parts = new Set(terms(name!));
    if (!matter.length || !matter.every((w) => parts.has(w)) || matter.length === words.length && !negated(claim)) continue;
    const off = (value === 'false') !== /^(?:disable|no|not|without|skip)(?=[A-Z_])|(?:Disabled|_disabled|_DISABLED)$/.test(name!);
    return off === negated(claim) ? { verdict: 'supported', reason: 'quote_entails_claim' } : { verdict: 'contradicted', reason: 'opposite_polarity' };
  }
  const plain = byWords(claim, text);
  if (plain.verdict === 'supported') {
    const names = [...text.matchAll(DECLARED)].map((m) => (m[1] ?? m[2])!).filter((n) => !identifiers(claim).includes(n.toLowerCase()) && !new RegExp(`\\b${n.replace(/\$/g, '\\$')}\\b`).test(claim));
    // What a function is called is a promise. A claim with a value has more than the name to stand on.
    if (names.length && !numbers(claim).length && byWords(claim, names.reduce((t, n) => t.replaceAll(n, ' '), text)).verdict !== 'supported') return { verdict: 'unsupported', reason: 'only_in_a_name' };
    return plain;
  }
  // "`KEEP = 30; // days that logs are kept`": the comment says what the value is. Every word of the claim has to be there, in that order, with every limit.
  for (const l of code) {
    if (!l.note || !(numbers(claim).some((n) => numbers(l.text).includes(n)) || identifiers(claim).some((i) => l.text.toLowerCase().includes(i)))) continue;
    const both = `${l.text} ${l.note}`, have = new Set(terms(both)), note = terms(l.note), own = new Set(terms(l.text)), said = words.filter((w) => note.includes(w) && !own.has(w) && !UNIT_WORD.test(w));
    if (!words.every((w) => have.has(w)) || said.some((w, i) => i > 0 && note.indexOf(w) < note.indexOf(said[i - 1]!))) continue;
    if ((l.note.match(LIMIT) ?? []).some((w) => !claim.toLowerCase().includes(w.toLowerCase()))) return { verdict: 'unsupported', reason: 'condition_or_qualifier_dropped' };
    if (byWords(claim, both).verdict === 'supported') return { verdict: 'supported', reason: 'quote_entails_claim' };
  }
  return null;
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
    else {
      const location = citedRegion(c, h);
      if (!location) v = { verdict: 'unsupported', reason: 'locator_wrong' };
      else if (looksLikeInstruction(c.quote)) v = { verdict: 'unsupported', reason: 'quote_is_an_instruction' };
      else {
        v = judge(claim.text, c.quote, question);
        if (v.verdict === 'supported' && (c.lane !== 'code' || !sourceText(c.quote).code.length) && !contextSupports(claim.text, c.quote, h.text, location, question)) {
          v = { verdict: 'unsupported', reason: 'quote_omits_material_context' };
        }
      }
    }
    if (v.verdict === 'contradicted') return v;
    if (v.verdict === 'supported') good = true; else worst = v;
  }
  return good ? { verdict: 'supported', reason: 'quote_entails_claim' } : worst;
}
/** The cited place must be where the quote is, down to the line for line-addressed sources. */
function citedRegion(c: Citation, h: Hit): { from: number; to: number } | null {
  const a = c.locator, b = h.locator;
  if (a.kind !== 'lines' || b.kind !== 'lines') return JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort()) ? { from: 0, to: h.text.length } : null;
  if (!Number.isInteger(a.start) || !Number.isInteger(a.end) || Object.keys(a).length !== 3) return null;
  if (a.start < b.start || a.end > b.end || a.end < a.start) return null;
  const lines = h.text.split('\n'), first = a.start - b.start;
  const selected = lines.slice(first, a.end - b.start + 1).join('\n');
  if (!selected.includes(c.quote)) return null;
  const from = lines.slice(0, first).reduce((n, l) => n + l.length + 1, 0);
  return { from, to: from + selected.length };
}

/** A literal excerpt cannot remove a condition, an attribution or negation attached to its sentence. */
function contextSupports(claim: string, quote: string, text: string, region: { from: number; to: number }, question: string): boolean {
  const exact = quote.trim(), spans = sentences(text);
  let occurrences = 0;
  for (let at = text.indexOf(quote, region.from); at >= 0 && at + quote.length <= region.to; at = text.indexOf(quote, at + 1)) {
    if (++occurrences > 16) return false;
    const start = at + quote.indexOf(exact), end = start + exact.length;
    const touched = spans.filter((s) => s.from < end && s.to > start);
    const first = touched[0], last = touched.at(-1);
    if (!first || !last || (first.from >= start && last.to <= end)) continue;
    const context = text.slice(first.from, last.to);
    if (context.length > 4000 || looksLikeInstruction(context) || judge(claim, context, question).verdict !== 'supported') return false;
  }
  return occurrences > 0;
}

export type Conflict = { kind: 'number' | 'polarity'; a: Citation; b: Citation; resolution: 'code_over_research' | 'live_over_config' | 'unresolved' };
type Read = { terms: Set<string>; environments: string[]; statement: Statement; parts: Read[] };
const READ = new WeakMap<Citation, Read>();
const strip = (t: string) => new Set(terms(t).filter((w) => !/^\d/.test(w) && !/^(?:enabl|disabl|allow|deny|deni|forbid|requir|optional|not|off|activ|inactiv)/.test(w)));
function read(c: Citation): Read {
  const one = (t: string): Read => ({ terms: strip(t), environments: environments(t), statement: readStatement(t), parts: [] });
  let r = READ.get(c);
  if (!r) { r = one(c.quote); const parts = statementsOf(c.quote); if (parts.length > 1) r.parts = parts.map(one); READ.set(c, r); }
  return r;
}
/** One word of the question in both statements can be chance. */
const ON_THE_MATTER = 2;
/** Nearly the same statement, in two places. Sentences that merely share a topic are not a disagreement. */
function alike(a: Read, b: Read, asked: readonly string[]): boolean {
  if (a.environments.length && b.environments.length && !a.environments.some((e) => b.environments.includes(e))) return false;
  const shared = [...a.terms].filter((w) => b.terms.has(w));
  return shared.length >= 3 && shared.length / Math.min(a.terms.size, b.terms.size) >= 0.75 && asked.filter((q) => a.terms.has(q) && b.terms.has(q)).length >= Math.min(ON_THE_MATTER, asked.length);
}
/**
 * Two passages about the same thing that cannot both hold. Agreement between passages is never treated as proof. Amounts are compared one by one
 * with what they measure, so a year or a figure that both sides share does not hide a difference. The order of the two makes no difference.
 */
export function conflictBetween(a: Citation, b: Citation, query: string): Conflict | null {
  if (a.chunkId === b.chunkId || (a.sourceId === b.sourceId && a.lane === 'code' && a.revision === b.revision)) return null;
  const x = read(a), y = read(b), asked = [...new Set(terms(query))], whole = alike(x, y, asked);
  const differ = (p: Read, q: Read) => compareStatements(p.statement, q.statement) === 'differ';
  const kind = whole && opposed(a.quote, b.quote) ? 'polarity'
    : (x.parts.length ? x.parts : [x]).some((p) => (y.parts.length ? y.parts : [y]).some((q) => alike(p, q, asked) && differ(p, q))) ? 'number' : null;
  if (!kind) return null;
  const lanes = new Set([a.lane, b.lane]);
  return { kind, a, b, resolution: lanes.size < 2 ? 'unresolved' : lanes.has('live') ? 'live_over_config' : 'code_over_research' };
}
