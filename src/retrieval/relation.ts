import { identifiers, sentences, tokens } from './text.ts';

/**
 * Whether one statement of a passage says what a claim says: the same one does the same thing to the same thing, with the same amount, at the
 * same time and under the same condition. Sharing the words is not enough, because "A bought B" and "B bought A" share them all.
 * Both sides become a row of tokens in which paraphrases that mean the same look the same. The claim has to be an unbroken part of
 * the statement, and what it leaves out must not limit it. What cannot be shown is not supported.
 */
export type Relation = { holds: boolean; reason: string; contradicts: boolean };

/** `t` is what is compared. `w` is the word as written, which tells how something that was left out was attached. */
type Token = { t: string; w: string };
const NUMBER_WORDS: Record<string, string> = Object.fromEntries('zero one two three four five six seven eight nine ten eleven twelve'.split(' ').map((w, i) => [w, String(i)]));
const SCALE: Record<string, number> = { k: 3, thousand: 3, m: 6, mn: 6, million: 6, bn: 9, b: 9, billion: 9 };
const MONEY: Record<string, string> = { $: 'usd', '€': 'eur', '£': 'gbp', dollar: 'usd', dollars: 'usd', usd: 'usd', euro: 'eur', euros: 'eur', eur: 'eur', pound: 'gbp', pounds: 'gbp', gbp: 'gbp', crown: 'crown', crowns: 'crown' };
const UNITS: [string, RegExp][] = [['ms', /^(?:ms|milliseconds?)$/], ['second', /^(?:s|secs?|seconds?)$/], ['minute', /^(?:mins?|minutes?)$/], ['hour', /^(?:h|hrs?|hours?)$/], ['day', /^days?$/], ['week', /^weeks?$/], ['month', /^months?$/], ['quarter', /^quarters?$/], ['year', /^years?$/], ['kb', /^(?:kb|kilobytes?)$/], ['mb', /^(?:mb|megabytes?)$/], ['gb', /^(?:gb|gigabytes?)$/], ['tb', /^(?:tb|terabytes?)$/]];
const unitOf = (w: string) => UNITS.find(([, r]) => r.test(w))?.[0];

/** Shift a decimal point without rounding a quantity or dropping its sign. */
function exactNumber(written: string, scale: number, negative: boolean): string {
  const [whole, fraction = ''] = written.replace(/,$/, '').split('.') as [string, string?];
  if (whole.includes(',') && !/^\d{1,3}(?:,\d{3})+$/.test(whole)) return `${negative ? '-' : ''}${written}`;
  const digits = whole.replace(/,/g, '') + fraction, point = digits.length - fraction.length + scale;
  const head = digits.slice(0, point).padEnd(point, '0').replace(/^0+(?=\d)/, ''), tail = digits.slice(point).replace(/0+$/, '');
  return `${negative && (head !== '0' || tail) ? '-' : ''}${head}${tail ? `.${tail}` : ''}`;
}

/** Fixed phrases with one meaning. The longest come first. `~` marks a word that carries meaning and may never be skipped unseen. */
const PHRASES: [RegExp, string][] = [
  [/\b(?:is|are|was|were) (?:not (?:allowed|permitted) to|forbidden (?:to|from)|prohibited from)\b|\b(?:may|must|can) not\b|\bcannot\b|\bcan['’]t\b|\bmustn['’]t\b/g, ' ~maynot '],
  [/\b(?:does|do) not (?:have|need) to\b|\bneed not\b/g, ' ~neednot '], [/\b(?:is|are|was|were) (?:allowed|permitted|free) to\b|\bcan\b|\bmay\b(?! \d)/g, ' ~may '], [/\b(?:is|are) required to\b|\bha(?:s|ve) to\b|\bneeds? to\b|\bmust\b/g, ' ~must '],
  [/\b(?:is|are|was|were) going to\b|\bwill\b|['’]ll\b/g, ' ~will '], [/\bno longer\b/g, ' ~not ~more '], [/(n['’]t|\bnot)\b(.*?)\bany ?(?:more|longer)\b/g, ' ~not ~more $2 '], [/\bno (?:more|later|longer) than\b|\bat (?:the )?most\b|\bat the latest\b|\bup to\b|\ba maximum of\b|\bnot more than\b/g, ' ~atmost '], [/\bno (?:fewer|less|earlier) than\b|\bat least\b|\ba minimum of\b/g, ' ~atleast '],
  [/\b(?:more|greater|longer|later) than\b/g, ' ~over '], [/\b(?:less|fewer|lower|sooner) than\b/g, ' ~under '], [/\b(?:approximately|roughly|around|about|some)(?= ?[$€£]?\d)/g, ' ~about '], [/\bis (?:switched|turned) off\b|\bis off\b|\bis inactive\b/g, ' is disabled '], [/\bis (?:switched|turned) on\b|\bis on(?=[ .,;]*(?:in\b|$))|\bis active\b/g, ' is enabled '],
  [/\bin the event that\b|\bprovided that\b|\bas long as\b/g, ' if '], [/\bif\b(.*?)\bnot\b/g, ' if $1 ~not '], [/\b(?:apart|aside) from\b|\bexcept for\b|\bwith the exception of\b/g, ' except '], [/\bexcept (?:on|in|for|during)\b/g, ' except '], [/\bprior to\b|\bahead of\b/g, ' before '], [/\bper ?cent\b/g, '%'], [/n['’]t\b/g, ' ~not '], [/\bbecause of\b|\bdue to\b/g, ' because '],
  [/\b(first|second|third|fourth) quarter\b/g, ' q-$1 '], [/\bsign(s|ed)? off (?:on )?/g, ' approve$1 '], [/\b(?:is|are) in charge of\b|\b(?:is|are) responsible for\b/g, ' ~leads '], [/\bas well as\b/g, ' and '], [/['’]s\b/g, ' '], [/s['’](?=\s)/g, 's '],
];
/** Words that say nothing on their own here. Tense of "to be" and articles are left out, and so is "of", which is looked at where something was dropped. */
const SILENT = new Set('a an the of to is are was were be been being am do does did has have had its their his her our your my that which this these those it they we then also there so as'.split(' '));
const SAME = 'buy acquire purchase|begin start launch|delete erase|keep retain|call invoke|big large|small little|assist help|send forward|receive get|need require|use employ|enough sufficient|show display|choose pick select|cheque check|staff employee|customer client|yearly annual|increase raise|decrease reduce lower|not never no neither nor|within inside|approval consent|park shelve|store save|create make|fix repair|quit leave|every each all|monitor watch|founder cofounder|company firm business|head lead'
  .split('|').map((l) => l.split(' '));
const IRREGULAR: Record<string, string> = { bought: 'buy', sold: 'sell', paid: 'pay', led: 'lead', leads: 'lead', sent: 'send', kept: 'keep', held: 'hold', made: 'make', gave: 'give', given: 'give', took: 'take', taken: 'take', wrote: 'write', written: 'write', found: 'find', built: 'build', left: 'leave', began: 'begin', begun: 'begin', chose: 'choose', chosen: 'choose', spent: 'spend', met: 'meet', got: 'get', ran: 'run', went: 'go', gone: 'go', lost: 'lose', won: 'win', shown: 'show', seen: 'see', saw: 'see', known: 'know', knew: 'know', grew: 'grow', grown: 'grow', said: 'say', told: 'tell', put: 'put', set: 'set', cut: 'cut', read: 'read', stopped: 'stop', people: 'person', brought: 'bring', drew: 'draw', drawn: 'draw', fell: 'fall', fallen: 'fall', rose: 'rise', risen: 'rise', broke: 'break', broken: 'break', hidden: 'hide', hid: 'hide', overseen: 'oversee', dealt: 'deal' };
const CANON = new Map<string, string>();
/** `file` and `filed` have to meet as `serve` and `served` do, and the shared rules leave short words alone. */
const short = (w: string) => (w.length < 6 && /[^e]ed$/.test(w) && w.length > 3 ? w.slice(0, -2) : w.length > 2 && w.length < 6 && /[^e]e$/.test(w) ? w.slice(0, -1) : w);
const lemma = (w: string): string => { const i = IRREGULAR[w] ?? w, t = tokens(i); return short(t.length === 1 ? t[0]! : i); };
// A word that stands in two lines would join their meanings, so only the first line counts.
for (const set of SAME) for (const w of set) if (!CANON.has(lemma(w))) CANON.set(lemma(w), lemma(set[0]!));
const canon = (w: string): string => { const l = lemma(w); return CANON.get(l) ?? l; };

function row(text: string): Token[] {
  // Names in code marks stay whole, so that a word in them is not read as a phrase.
  const marks: string[] = [];
  let s = text.normalize('NFKC').replace(/(?<=\b(?:in|since|until|by|of|before|after|during|from|this|last|next|on|\d) )May\b/gi, (m) => (m === 'may' ? m : 'maymonth')).replace(/`([^`]+)`/g, (_, x: string) => ` \u0001${marks.push(x.toLowerCase()) - 1}\u0001 `).replace(/\*\*|__(?=\w)|(?<=\w)__/g, '').toLowerCase();
  s = s.replace(/(?<![\p{L}\p{N}_.])(?:minus\s+|[-−]\s*)(?=[$€£])/gu, ' ~negative ');
  s = s.replace(/([$€£])\s?([-−])?(\d[\d,]*(?:\.\d+)?)\s?(k|thousand|mn?|million|bn?|billion)?\b/g, (_, c: string, sign: string | undefined, n: string, k?: string) => ` ${sign ? '~negative ' : ''}${n}${k ? ` ${k}` : ''} ${MONEY[c]} `);
  s = s.replace(/(?<![\p{L}\p{N}_.])(?:\bminus\s+|[-−]\s*)(?=\d)/gu, ' ~negative ');
  s = s.replace(/\b(?:percentage[ -]points?|percent[ -]points?)\b/g, ' pp ');
  for (const [r, to] of PHRASES) s = s.replace(r, to);
  const raw = s.match(/\u0001\d+\u0001|~\p{L}+|q-\p{L}+|\d[\d,]*(?:\.\d+)?|[\p{L}\p{N}_][\p{L}\p{N}_./-]*[\p{L}\p{N}_]|[\p{L}\p{N}_]|%|[.,;:()|—–]/gu) ?? [], out: Token[] = [];
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]!;
    if (w === '~negative' && /^\d/.test(raw[i + 1] ?? '')) continue;
    if (w[0] === '\u0001') { out.push({ t: `\`${marks[Number(w.slice(1, -1))]!.replace(/\(\)$/, '')}`, w }); continue; }
    if (w[0] === '~') { out.push({ t: w === '~leads' ? 'head' : w.slice(1) === 'not' ? 'not' : w, w }); continue; }
    if (w.startsWith('q-')) { out.push({ t: `q${['first', 'second', 'third', 'fourth'].indexOf(w.slice(2)) + 1}`, w }); continue; }
    if (/^[.,;:()|—–]$/.test(w)) { out.push({ t: '', w }); continue; }
    if ((w === 'a' || w === 'an' || w === 'per' || w === 'each' || w === 'every') && raw[i + 1] && unitOf(raw[i + 1]!) && raw[i + 1]!.length > 2) { out.push({ t: `per-${unitOf(raw[++i]!)}`, w }); continue; }
    const often = /^(hour|dai|week|month|quarter|year)ly$/.exec(w);
    if (often) { out.push({ t: `per-${often[1] === 'dai' ? 'day' : often[1]}`, w }); continue; }
    const glued = /^(\d[\d,]*(?:\.\d+)?)([a-z]+)$/.exec(w), n = NUMBER_WORDS[w] ?? glued?.[1] ?? (/^\d[\d,]*(?:\.\d+)?$/.test(w) ? w : undefined);
    if (n !== undefined) {
      let scale = 0, next = glued?.[2] ?? raw[i + 1]?.replace(/^-/, ''), took = glued ? 0 : 1;
      const negative = raw[i - 1] === '~negative';
      if (glued && !SCALE[next!] && !unitOf(next!)) { out.push({ t: w, w }); continue; }
      if (next && SCALE[next] && (glued || next.length > 1 || MONEY[raw[i + 2] ?? ''])) { scale = SCALE[next]!; i += took; next = raw[i + 1]; took = 1; }
      const unit = next === '%' || next === 'pp' ? next : next ? MONEY[next] ?? unitOf(next) : undefined;
      if (unit) i += took;
      out.push({ t: `#${exactNumber(n, scale, negative)}${unit ? ` ${unit}` : ''}`, w }); continue;
    }
    if (SILENT.has(w)) { out.push({ t: '', w }); continue; }
    if (/[_./]|\d/.test(w)) { out.push({ t: w.includes('_') || w.includes('/') || w.includes('.') ? `\`${w}` : w, w }); continue; }
    for (const p of w.split('-')) if (p) out.push({ t: canon(p), w: p });
  }
  return out;
}
const words = (r: Token[]) => r.filter((x) => x.t);
const BE = /^(?:is|are|was|were|be|been|being|get|gets|got)$/, OPENS = /^(?:in|on|at|by|before|after|during|within|for|from|with|without|under|over|until|since|if|unless|except|when|once|only|per|each|every|last|next|this|because|~atmost|~atleast|to|across|through|between)$/;
const ENDS = /^(?:[.,;:()|—–]|and|but|or|while|whereas|which|who|because|so|then|yet)$/;

/** Where the next statement begins. */
const PART = (x: Token, next?: Token) => /^(?:[;.]|but|while|whereas|otherwise)$/.test(x.w) || (x.w === ',' && next?.w === 'and');
/** The same statement in the other voice, or with the phrase that opens it put at the end. */
function forms(r: Token[]): Token[][] {
  const out = [r], open = r.findIndex((x) => x.t || SILENT.has(x.w));
  // The phrase moves to the end of its own clause, so a condition stays with what it limits.
  const put = (rest: Token[], open: Token[]) => { const end = rest.findIndex((x, i) => PART(x, rest[i + 1])); return end < 0 ? [...rest, ...open] : [...rest.slice(0, end), ...open, ...rest.slice(end)]; };
  const moved = (x: Token[]) => {
    if (!x.length || !(OPENS.test(x[0]!.w) || /^per-/.test(x[0]!.t))) return;
    // It ends at the first comma or where the next statement begins, at the latest.
    for (let k = 1; k < x.length && !PART(x[k]!) && x[k - 1]!.w !== ','; k++) { const rest = x.slice(x[k]!.w === ',' ? k + 1 : k); if (words(rest).length < 2) continue;
      out.push(put(rest, x.slice(0, k)));
      // "In Norway, staff get 25 days" is "Staff in Norway get 25 days", and "in production, evidence" is "production evidence".
      if (x[k]!.w === ',') { if (ENVIRONMENT.test(x[1]?.w ?? '') && k === 2) out.push([x[1]!, ...rest]); for (let j = 1; j < rest.length && j < 6; j++) out.push([...rest.slice(0, j), ...x.slice(0, k), ...rest.slice(j)]); }
    }
  };
  moved(r.slice(Math.max(0, open)));
  for (const x of [...out]) {
    const by = x.findIndex((y) => y.w === 'by');
    const be = x.findIndex((y, i) => i > 0 && BE.test(y.w) && (by < 0 || i < by));
    if (be < 1) continue;
    // "may be restarted", "has not been paid": what stands between the subject and the verb goes with the verb.
    let from = be, to = be + 1;
    while (from > 1 && (/^~(?:may|must|maynot|neednot)$/.test(x[from - 1]!.w) || /^(?:not|never|should|has|have|had|been)$/.test(x[from - 1]!.w) || x[from - 1]!.t === 'not')) from--;
    while (to < x.length - 1 && (BE.test(x[to]!.w) || x[to]!.t === 'not' || x[to]!.t === 'more')) to++;
    const verb = x[to], subject = x.slice(0, from), aux = [...x.slice(from, be), ...x.slice(be, to)];
    if (!verb?.t || !/(?:ed|en|wn|ld|id|pt|ade|ught|ound|ut|et|un|ead|ent|eld|uilt|one)$/.test(verb.w)) continue;
    if (by > to) { let end = by + 1; while (end < x.length && !ENDS.test(x[end]!.w) && !(OPENS.test(x[end]!.w) && end > by + 1)) end++; out.push([...x.slice(by + 1, end), ...aux, verb, ...subject, ...x.slice(to + 1, by), ...x.slice(end)]); }
    else if (by < 0) out.push([...aux, verb, ...subject, ...x.slice(to + 1)]);
  }
  return out;
}

const LIMITS = /^(?:only|unless|except|if|until|when|once|provided|subject|approval|propos|plan|expect|estimat|draft|target|intend|would|should|could|might|perhap|probab|likel|maybe|hope|not|~\w+|partl|partial|most|almost|near|without|pending|depend|assum|accord|sai|say|claim|think|thought|believ|report|alleg|rumou?r|argu|suggest)/;
/** Words that open a condition. If one more part of it follows, the claim gives half a condition. */
const CONDITION = /^(?:if|unless|when|only|except|until|once|provided)$/;
const MONTH_NAME = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|maymonth|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/;
const PLACE = /^(?:in|for|on)$/, ENVIRONMENT = /^(?:production|prod|staging|preview|previews|development|dev|test|testing)$/;
/** Why leaving these words out changes what is said, or `null`. `next` is what follows the claim in the statement. */
function dropped(before: Token[], after: Token[], amount: boolean, capital: (w: string) => boolean, asked: ReadonlySet<string>, conditional: boolean): string | null {
  // What the question says already need not be said again: "production evidence", asked for, may be called "evidence".
  const free = (x: Token) => !x.t || (asked.has(x.t) && !LIMITS.test(x.t));
  let k = before.length; while (k > 0 && (free(before[k - 1]!)) && !ENDS.test(before[k - 1]!.w)) k--;
  if (k < before.length && before.slice(k).some((x) => x.t)) before = before.slice(0, k);
  const lead = [...before].reverse().find((x) => x.t || ENDS.test(x.w)), cut = before.reduce((n, x, i) => (PART(x, before[i + 1]) ? i + 1 : n), 0);
  if (lead && !ENDS.test(lead.w)) return LIMITS.test(lead.t) ? 'condition_or_qualifier_dropped' : ENVIRONMENT.test(lead.w) ? 'quote_is_about_another_environment' : 'scope_dropped';
  const opening = before.slice(cut);
  if (opening.some((x) => LIMITS.test(x.t))) return 'condition_or_qualifier_dropped';
  // "In Norway, staff get 25 days" does not say what staff get.
  if (lead?.w === ',' && !opening.every(free)) return opening.some((x) => ENVIRONMENT.test(x.w)) ? 'quote_is_about_another_environment' : 'scope_dropped';
  // "30 days in production and 7 days in staging": a second amount after "and" is a second fact.
  const next1 = after.find((x) => x.t || ENDS.test(x.w));
  if (next1 && (next1.w === 'or' || (conditional && next1.w === 'and'))) return 'condition_or_qualifier_dropped';
  const stop = after.findIndex((x, i) => PART(x, after[i + 1]) || (amount && ((x.w === 'and' && after.slice(i).some((y) => y.t[0] === '#')) || (x.w === ',' && after[i + 1]?.t === '~about')))), rest = stop < 0 ? after : after.slice(0, stop);
  // "At most 5 times" may be left out as a whole. Only the number without "at most" would be wrong.
  if (rest.some((x, i) => (LIMITS.test(x.t) || x.w === 'provided') && !(/^~(?:atmost|atleast|about|over|under)$/.test(x.t) && rest[i + 1]?.t[0] === '#'))) return 'condition_or_qualifier_dropped';
  if (rest.some((x) => ENVIRONMENT.test(x.w) && !free(x))) return 'quote_is_about_another_environment';
  if (amount && rest.some((x, i) => /^(?:in|for|during|through|over|as|at)$/.test(x.w) && rest.slice(i + 1, i + 5).some((y) => (/^(?:q[1-4]|#(?:19|20)\d{2})$/i.test(y.t) || MONTH_NAME.test(y.w)) && !free(y)))) return 'reporting_period_dropped';
  const next = rest.find((x) => x.w === 'of' ? !free(rest[rest.indexOf(x) + 1] ?? x) || !words(rest).every(free) : !free(x) || ENDS.test(x.w));
  if (next && !ENDS.test(next.w) && !OPENS.test(next.w)) return /^per-/.test(next.t) ? 'unit_dropped' : 'scope_dropped';
  if (rest.some((x, i) => (amount && (/^per-/.test(x.t) || /^(?:per|each|every)$/.test(x.w) || (/^(?:for|during|in|over)$/.test(x.w) && /^(?:the)$/.test(rest[i + 1]?.w ?? '') && /^(?:first|last|next)$/.test(rest[i + 2]?.w ?? '')))) || (PLACE.test(x.w) && rest.slice(i + 1, i + 3).some((y) => capital(y.w) && !free(y))))) return 'scope_dropped';
  return null;
}

const IS = /^(?:is|are|has|have|does|do)$/, WAS = /^(?:was|were|had|did)$/, PAST = new Set(Object.keys(IRREGULAR).filter((w) => !/^(?:leads|people|put|set|cut|read)$/.test(w)));
/** Whether a verb tells of now or of then, from the word itself or the "is" and "was" in front of it. */
function timeOf(r: Token[], i: number): 'now' | 'then' | null {
  let k = i - 1;
  while (k > 0 && (/^(?:been|being|also|still|already)$/.test(r[k]!.w) || /^(?:not|more)$/.test(r[k]!.t))) k--;
  const w = r[i]!.w, be = r[k]?.w ?? '';
  if (IS.test(be) || WAS.test(be)) return IS.test(be) ? 'now' : 'then';
  return PAST.has(w) || /[^e]ed$/.test(w) ? 'then' : /[^s]s$/.test(w) ? 'now' : null;
}
/** What was so is not what is so. */
const anotherTime = (claim: Token[], say: Token[], pairs: readonly [number, number][]): boolean => pairs.some(([a, b]) => { const x = timeOf(claim, a), y = timeOf(say, b); return x !== null && y !== null && x !== y && !(claim[a]!.w === say[b]!.w && !BE.test(claim[a - 1]?.w ?? '') !== !BE.test(say[b - 1]?.w ?? '')); });

/** Finds the claim in the statement, in order. Only a finished part of a list of facts may be skipped: "Burn was 180 in May and 210 in June". */
function within(claim: Token[], say: Token[], capital: (w: string) => boolean, asked: ReadonlySet<string>): { ok: boolean; reason: string } {
  const at0 = claim.flatMap((x, i) => (x.t ? [i] : [])), c = at0.map((i) => claim[i]!.t), pairs: [number, number][] = [], amount = c.some((x) => x[0] === '#');
  let why = 'relation_not_in_quote', budget = 4000;
  const walk = (ci: number, at: number, first: number): boolean => {
    if (budget-- < 0) return false;
    if (ci === c.length) { const d = anotherTime(claim, say, pairs) ? 'time_differs' : dropped(say.slice(0, first), say.slice(at), amount, capital, asked, say.slice(0, at).some((x) => CONDITION.test(x.t))); if (d) why = d; return !d; }
    for (let i = at, skipped: Token[] = []; i < say.length; i++) {
      if (say[i]!.t === c[ci]) {
        const real = skipped.filter((x) => x.t), fair = real.every((x) => asked.has(x.t) && !LIMITS.test(x.t) && !/^#|^and$/.test(x.t)) || (ci > 0 && /^(?:and|but)$/.test(real.at(-1)!.w) && !skipped.some((x) => /^(?:[,;.:(]|while|whereas|which|who|that|because)$/.test(x.w)) && !real.some((x) => /^(?:only|unless|except|if)$/.test(x.t)));
        if (ci === 0 || fair) { pairs.push([at0[ci]!, i]); if (walk(ci + 1, i + 1, ci === 0 ? i : first)) return true; pairs.pop(); }
        if (ci > 0 && !fair && real.length < 4 && ci > c.length / 2) why = real.some((x) => LIMITS.test(x.t)) ? 'condition_or_qualifier_dropped' : why;
      }
      skipped.push(say[i]!);
    }
    return false;
  };
  return { ok: walk(0, 0, 0), reason: why };
}

/** A row of a table: its own label, a value of its own, and the name of the column that the value stands in. */
function inTable(claim: string, lines: string[]): Relation {
  const cells = (l: string) => l.replace(/^\s*\||\|\s*$/g, '').split('|').map((x) => words(row(x)).map((y) => y.t)), rows = lines.filter((l) => !/^[\s|:-]+$/.test(l)).map(cells), head = rows[0] ?? [];
  const said = words(row(claim)).map((x) => x.t).filter((t) => !/^(?:in|on|at|for|by|with|and)$/.test(t)), has = (l: string[]) => l.length > 0 && l.every((t) => said.includes(t));
  const no = (reason: string): Relation => ({ holds: false, reason, contradicts: false });
  if (said.some((t) => t === 'not' || LIMITS.test(t)) && !rows.flat(2).some((t) => t === 'not' || LIMITS.test(t))) return no('relation_not_in_quote');
  const own = rows.slice(1).filter((r) => has(r[0] ?? []));
  if (!own.length) return no('subject_not_in_quote');
  for (const r of own) {
    const used = r.slice(1).flatMap((v, i) => (has(v) ? [i + 1] : [])), known = new Set([...r[0]!, ...head[0] ?? [], ...used.flatMap((i) => [...r[i]!, ...head[i] ?? []])]);
    // A bare number says nothing until its column is named.
    if (used.length && used.every((i) => (head[i] ?? []).some((h) => said.includes(h)) || r[i]!.every((v) => !/^#-?[\d.]+$/.test(v))) && said.every((t) => known.has(t))) return { holds: true, reason: 'quote_entails_claim', contradicts: false };
  }
  return no('relation_not_in_quote');
}

const flat = (t: string) => t.replace(/[\s*_`]+/g, ' ').replace(/[\s.;,:]+$/, '').trim().toLowerCase();
function one(claim: string, quote: string, question: string): Relation {
  const asked = new Set(words(row(question)).map((x) => x.t));
  const said = flat(claim), parts = sentences(quote).map((s) => s.text), lines = quote.split('\n');
  if (!said) return { holds: false, reason: 'claim_says_nothing', contradicts: false };
  if (parts.some((p) => flat(p) === said)) return { holds: true, reason: 'quote_entails_claim', contradicts: false };
  const table = lines.filter((l) => l.trim().startsWith('|'));
  if (table.length > 1) { const t = inTable(claim, table); if (t.holds) return t; }
  const own = forms(row(claim)), names = new Set([...quote.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}]*/gu)].map((m) => m[0].toLowerCase())), months = /^(?:january|february|march|april|may|june|july|august|september|october|november|december|q[1-4])$/;
  const capital = (w: string) => names.has(w) && !months.test(w);
  let reason = 'relation_not_in_quote', before: Token[] = [];
  const denied = (r: Token[]) => r.filter((x) => x.t !== 'not'), allowed = (r: Token[]) => r.map((x) => (x.t === '~maynot' ? { ...x, t: '~may' } : x));
  let contradicts = false;
  for (const p of parts) {
    if (p.startsWith('|') || /\?["')\]*`]*$/.test(p)) continue;
    let say = row(p.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, ''));
    // "It is disabled in staging" speaks of what the sentence before it opened with, if that sentence names nothing else that it could mean.
    if (/^(?:it|they|he|she|this)$/.test(say[0]?.w ?? '')) { const stop = before.findIndex((x, i) => i > 0 && (/^(?:is|are|was|were)$/.test(x.w) || /^~/.test(x.w)) && !before.slice(i).some((y) => y.w === 'by' || capital(y.w))); if (stop > 0) say = [...before.slice(0, stop), ...say.slice(1)]; }
    before = say;
    for (const s of forms(say)) for (const c of own) {
      const r = within(c, s, capital, asked);
      if (r.ok) return { holds: true, reason: 'quote_entails_claim', contradicts: false };
      if (r.reason !== 'relation_not_in_quote') reason = r.reason;
      const n = (x: Token[]) => x.filter((y) => y.t === 'not').length;
      if (n(c) % 2 !== n(s) % 2 && within(denied(c), denied(s), capital, asked).ok) contradicts = true;
      if (c.some((x) => x.t === '~may') !== s.some((x) => x.t === '~may') && within(allowed(c), allowed(s), capital, asked).ok) contradicts = true;
    }
  }
  return { holds: false, reason: contradicts ? 'opposite_polarity' : reason, contradicts };
}
/** Whether every sentence of the claim stands in the quotation as it is. */
export function verbatim(claim: string, quote: string): boolean {
  if (!flat(claim)) return false;
  if (flat(claim) === flat(quote)) return true;
  const parts = new Set(sentences(quote).map((s) => flat(s.text)));
  return sentences(claim).every((s) => parts.has(flat(s.text)));
}
/** Every sentence of the claim has to hold on its own. A claim is read as an answer, so what the question names is taken as said. */
export function entails(claim: string, quote: string, question = ''): Relation {
  if (flat(claim) && flat(claim) === flat(quote)) return { holds: true, reason: 'quote_entails_claim', contradicts: false };
  for (const s of sentences(claim)) { const r = one(s.text, quote, question); if (!r.holds) return r; }
  return { holds: identifiers(claim).length > 0 || words(row(claim)).length > 0, reason: 'quote_entails_claim', contradicts: false };
}
