import { sentences, terms, tokens } from './text.ts';

/**
 * The amounts in a statement, with what they measure, so that two statements can be compared amount by amount. Values are exact: a whole number
 * of millionths, never a float. Nothing is converted that has no fixed rate, so euros never meet dollars and percent never meets percentage points.
 */
export type Quantity = {
  from: number; to: number;
  /** What it counts in: `time`, `size`, `%`, `pp`, `money:usd`, or `n:<noun>` for a plain count. */
  kind: string;
  /** Lowest and highest value it can mean, in millionths of the base unit. A month is 28 to 31 days, "3 to 5" is both ends. */
  low: bigint; high: bigint;
  /** `day` in "30 per day". */
  rate: string | null;
  periods: string[];
  stage: 'planned' | 'committed' | 'received' | null;
  /** Named subjects and metrics of this clause, not other amounts in the passage. */
  names: ReadonlySet<string>;
  labels: ReadonlyMap<string, string>;
  metric: string | null;
  /** The words of its own part of the statement. The closer one stands, the more it weighs. */
  near: ReadonlyMap<string, number>;
};
export type Statement = {
  quantities: Quantity[]; periods: string[];
  /** Numbered things, such as `fund: 2`. */
  labels: Map<string, string>;
  names: Set<string>;
  /** "notice" and "period" in "the notice period lasts". */
  subject: { of: string; head: string } | null;
};
/** `differ`: the same thing is given two amounts. `agree`: at least one amount meets its counterpart and none differs. `none`: nothing can be compared. */
export type Comparison = 'differ' | 'agree' | 'none';

const MICRO = 1_000_000n;
/** Decimal digits as millionths. Finer digits are kept out of the comparison rather than rounded into agreement. */
function micro(digits: string): bigint | null {
  const m = /^(\d[\d,]*)(?:\.(\d+))?$/.exec(digits);
  if (!m || m[1]!.length > 30) return null;
  const rest = (m[2] ?? '').replace(/0+$/, '');
  return rest.length > 6 ? null : BigInt(m[1]!.replace(/,/g, '')) * MICRO + BigInt(rest.padEnd(6, '0'));
}
const SCALE: [RegExp, bigint][] = [[/^(?:k|thousand)$/i, 1000n], [/^(?:m|mn|million)$/i, 1_000_000n], [/^(?:bn|b|billion)$/i, 1_000_000_000n]];
const MONEY: [string, RegExp][] = [['usd', /^(?:\$|us\$|usd|dollars?)$/i], ['eur', /^(?:€|eur|euros?)$/i], ['gbp', /^(?:£|gbp|pounds?)$/i], ['cent', /^cents?$/i], ['crown', /^(?:crowns?|kron[ae]r?)$/i], ['chf', /^(?:chf|francs?)$/i], ['sek', /^sek$/i], ['nok', /^nok$/i], ['dkk', /^dkk$/i], ['cad', /^cad$/i], ['aud', /^aud$/i], ['jpy', /^(?:¥|jpy|yen)$/i]];
/** Unit, kind, and how many base units it is at least and at most. Base units are milliseconds and bytes. */
const DAY = 86_400_000n, UNITS: [RegExp, string, bigint, bigint][] = [
  [/^(?:ms|msecs?|millis|milliseconds?)$/i, 'time', 1n, 1n], [/^(?:s|secs?|seconds?)$/i, 'time', 1000n, 1000n], [/^(?:mins?|minutes?)$/i, 'time', 60_000n, 60_000n], [/^(?:h|hrs?|hours?)$/i, 'time', 3_600_000n, 3_600_000n],
  [/^(?:d|days?)$/i, 'time', DAY, DAY], [/^weeks?$/i, 'time', 7n * DAY, 7n * DAY], [/^months?$/i, 'time', 28n * DAY, 31n * DAY], [/^quarters?$/i, 'time', 90n * DAY, 92n * DAY], [/^years?$/i, 'time', 365n * DAY, 366n * DAY],
  [/^bytes?$/i, 'size', 1n, 1n], [/^(?:kb|kib|kilobytes?)$/i, 'size', 1000n, 1024n], [/^(?:mb|mib|megabytes?)$/i, 'size', 1_000_000n, 1_048_576n], [/^(?:gb|gib|gigabytes?)$/i, 'size', 1_000_000_000n, 1_073_741_824n], [/^(?:tb|tib|terabytes?)$/i, 'size', 1_000_000_000_000n, 1_099_511_627_776n],
];
const WORDS = 'zero one two three four five six seven eight nine ten eleven twelve'.split(' ');
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const QUARTERS = ['first', 'second', 'third', 'fourth'];
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const PERIOD = new RegExp([
  String.raw`(?<iso>\b(?:19|20)\d{2}-\d{2}(?:-\d{2})?\b)`, String.raw`(?<q>\bQ[1-4]\b)(?:\s?(?:of\s)?(?<qy>(?:19|20)\d{2})\b)?`, String.raw`\b(?<oq>first|second|third|fourth)\squarter\b(?:,?\s(?:of\s)?(?<oy>(?:19|20)\d{2})\b)?`,
  String.raw`(?:\b(?<d1>\d{1,2})(?:st|nd|rd|th)?\s(?:of\s)?)?\b(?<m>${MONTH})\b(?:\s(?<d2>\d{1,2})(?:st|nd|rd|th)?\b(?![\s-]?(?:%|\w)))?(?:,?\s(?<my>(?:19|20)\d{2})\b)?`,
  // A bare year stands after a preposition, before a comma or a noun of time, or alone. "2,000 users" and "2000 users" are counts.
  String.raw`(?<![\d.,$€£-])(?:FY\s?)?(?<y>(?:19|20)\d{2})\b(?![.,]\d|\s?%|\s(?:users?|people|customers?|clients?|employees?|staff|rows?|requests?|items?|homes?|euros?|dollars?|pounds?|days?|hours?|minutes?|seconds?))`,
].join('|'), 'gi');
const LABEL = /\b(fund|phase|section|article|chapter|version|step|series|tier|stage|table|figure|class|room|level|page|cohort|batch|round|clause|annex|appendix|plan|zone|region|option|part|release|sprint|wave)\s+(\d+(?:\.\d+)*|[IVX]+|[A-Z])\b(?![\s-]?(?:%|days?|hours?|minutes?|seconds?|weeks?|months?|years?)\b)/gi;
const ROMAN: Record<string, string> = Object.fromEntries('I II III IV V VI VII VIII IX X XI XII'.split(' ').map((r, i) => [r, String(i + 1)]));
const PLANNED = /\b(?:forecast\w*|project(?:ed|s|ion|ions)|planned|budget(?:ed)?|target(?:ed|s)?|expect(?:s|ed)?|intend(?:s|ed)?|aims?|goal|ambition)\b/i;
const COMMITTED = /\b(?:commit(?:s|ted|ment|ments)?|pledg(?:e|es|ed)|promised)\b/i, RECEIVED = /\b(?:received|paid[ -]in|drawn(?: down)?|called(?: up)?|disbursed|transferred|arrived|banked|wired)\b/i;
const N = String.raw`\d[\d,]*(?:\.\d+)?`, NUMBER = new RegExp(String.raw`(?<sign>(?<![\p{L}\p{N}.,)])[-−]\s?|\bminus\s)?(?<cur>US\$|[$€£¥])?(?<neg>[-−])?(?<![\p{L}\p{N}_.])(?<n>${N}|\b(?:${WORDS.join('|')})\b)(?:\s?(?:-|–|to)\s?(?<n2>${N})(?![\p{L}_]))?(?:[\s-]?(?<scale>k|thousand|mn?|million|bn?|billion)\b)?(?:[\s-]?(?<unit>%|per ?cent(?:age points?)?\b|percentage[ -]points?\b|pp\b|basis points?\b|bps\b|[€£$]|\p{L}+))?`, 'giu');
const CLAUSE = /[;:—|]|,\s|\.\s|\b(?:while|whereas|but|and)\b/g;
const around = (before: string, after: string) => {
  const out = new Map<string, number>(), put = (l: string[]) => l.filter((t) => !/^\d/.test(t)).forEach((t, i) => out.set(t, Math.max(out.get(t) ?? 0, 60 / (i + 1))));
  put(terms(before).reverse()); put(terms(after));
  return out;
};
const QUIET = /^(?:maximum|minimum|total|average|mean|new|other|more|less|or|and|to|in|of|per|a|an|the|for|at|by|from|with|until|is|are|was|were|as|if|when|than|then|times?|on|after|before|each|every|up|down|out)$/i;
const METRICS: [string, RegExp][] = [
  ['nav', /\b(?:nav|net asset value)\b/i], ['aum', /\b(?:aum|assets under management)\b/i], ['revenue', /\b(?:revenue|turnover|sales)\b/i], ['profit', /\b(?:profit|net income|earnings)\b/i],
  ['burn', /\bburn(?: rate)?\b/i], ['runway', /\brunway\b/i], ['fees', /\bfees?\b/i], ['returns', /\b(?:returns?|irr|moic)\b/i], ['expenses', /\b(?:expenses?|spend)\b/i],
];
const COMPANY_NOUN = /^(?:fund|portfolio|revenue|sales|turnover|profit|earnings|burn|runway|fees?|returns?|nav|aum|expenses?)\b/i;
const DATE_OR_UNIT = new RegExp(`^${MONTH}$|^(?:Q[1-4]|FY|USD|EUR|GBP|CAD|AUD|CHF|JPY|SEK|NOK|DKK)$`, 'i');

function namesOf(text: string): Set<string> {
  const phrase = text.trim().replace(/^(?:[,;:—|.]\s*|(?:and|but|while|whereas)\s+)+/i, '');
  const names = new Set([...phrase.matchAll(/(?<=[\p{Ll}\d,;:)] )\p{Lu}[\p{L}\p{N}]*/gu)].map((m) => m[0]));
  const first = /^(\p{Lu}[\p{L}\p{N}]*)(?:[’']s)?\s+([\p{L}]+)/u.exec(phrase);
  if (first && terms(first[1]!).length && (COMPANY_NOUN.test(first[2]!) || /^(?:\p{Lu}\p{Ll}+|(?!is$|was$|has$)\p{Ll}{2,}s)$/u.test(first[2]!))) names.add(first[1]!);
  return new Set([...names].filter((n) => !DATE_OR_UNIT.test(n)).map((n) => n.toLowerCase()));
}
const oneMetric = (text: string): string | null => {
  const found = METRICS.filter(([, pattern]) => pattern.test(text));
  return found.length === 1 ? found[0]![0] : null;
};

/** Everything of a statement that decides whether its amounts can be compared with those of another one. */
export function readStatement(text: string): Statement {
  // A figure space or a thin space inside a number separates thousands.
  text = text.normalize('NFKC').replace(/(?<=\d)[\u00A0\u2009\u202F ](?=\d{3}(?!\d))(?<!\d{4}.)/g, ',').slice(0, 4000);
  const taken: [number, number][] = [], labelRows: { at: number; kind: string; value: string }[] = [], found: { at: number; p: string }[] = [], free = (a: number, b: number) => !taken.some(([x, y]) => a < y && b > x);
  for (const m of text.matchAll(LABEL)) {
    const v = m[2]!;
    // "a series of", "plan a": only a capital or a digit names one.
    if (!/^(?:\d|[IVX]+$|[A-Z]$)/.test(v)) continue;
    labelRows.push({ at: m.index, kind: m[1]!.toLowerCase(), value: ROMAN[v] ?? v }); taken.push([m.index, m.index + m[0].length]);
  }
  for (const m of text.matchAll(PERIOD)) {
    const g = m.groups!, a = m.index, b = a + m[0].length;
    if (!free(a, b) || (g['m'] && /^may$/i.test(g['m']) && !g['d1'] && !g['d2'] && !g['my'] && !/\b(?:in|since|until|by|of|from|during|last|next)\s$/i.test(text.slice(0, a)))) continue;
    if (g['m'] && /^(?:mar|dec|sep|sept|may)$/i.test(g['m']) && g['m'] === g['m'].toLowerCase()) continue;
    const month = g['m'] ? String(MONTHS.indexOf(g['m'].slice(0, 3).toLowerCase()) + 1).padStart(2, '0') : null, day = g['d1'] ?? g['d2'];
    found.push({ at: a, p: g['iso'] ? g['iso'] : g['q'] ? `${g['qy'] ?? '*'}/${g['q'].toUpperCase()}` : g['oq'] ? `${g['oy'] ?? '*'}/Q${QUARTERS.indexOf(g['oq'].toLowerCase()) + 1}` : month ? `${g['my'] ?? '*'}-${month}${day ? `-${day.padStart(2, '0')}` : ''}` : g['y']! });
    taken.push([a, b]);
  }
  const cuts = [0, ...[...text.matchAll(CLAUSE)].map((m) => m.index), text.length], quantities: Quantity[] = [];
  const labelMap = (rows: typeof labelRows): Map<string, string> => {
    const result = new Map<string, string>(), ambiguous = new Set<string>();
    for (const { kind, value } of rows) {
      if (result.has(kind) && result.get(kind) !== value) ambiguous.add(kind);
      result.set(kind, value);
    }
    for (const kind of ambiguous) result.delete(kind);
    return result;
  };
  const names = namesOf(text), labels = labelMap(labelRows), metric = oneMetric(text);
  const numbered = [...text.matchAll(NUMBER)].filter((m) => free(m.index, m.index + (m.groups!['sign']?.length ?? 0) + 1)).slice(0, MOST);
  for (const m of numbered) {
    const g = m.groups!, word = WORDS.indexOf(g['n']!.toLowerCase()), raw = g['unit'], money = MONEY.find(([, r]) => r.test(g['cur'] ?? '') || r.test(raw ?? ''))?.[0];
    // "one of them" and "no one" count nothing.
    if (word >= 0 && (!raw || QUIET.test(raw)) && !g['scale']) continue;
    const end = m.index + m[0].length - (raw && QUIET.test(raw) && !/^times?$/i.test(raw) ? raw.length : 0);
    let low = word >= 0 ? BigInt(word) * MICRO : micro(g['n']!), high = g['n2'] ? micro(g['n2']) : low;
    if (low === null || high === null) continue;
    // "5 m" is five million only beside a currency or a longer word.
    const by = g['scale'] && (money || g['scale'].length > 1 || /^k$/i.test(g['scale'])) ? SCALE.find(([r]) => r.test(g['scale']!))?.[1] ?? 1n : 1n;
    low *= by; high *= by;
    const cell = text.slice(0, m.index).match(/\|\s*\([$€£]?$/) && /^\s*\)/.test(text.slice(end));
    if (g['sign'] || g['neg'] || cell) [low, high] = [-high, -low];
    if (low > high) [low, high] = [high, low];
    const unit = UNITS.find(([r]) => r.test(raw ?? ''));
    let kind: string;
    if (money) kind = `money:${money}`;
    else if (/^(?:percentage[ -]points?|pp|per ?centage points?)$/i.test(raw ?? '')) kind = 'pp';
    else if (/^(?:basis points?|bps)$/i.test(raw ?? '')) kind = 'bps';
    else if (/^(?:%|per ?cent)$/i.test(raw ?? '')) kind = /^\s?(?:-\s?)?points?\b/i.test(text.slice(end)) ? 'pp' : '%';
    else if (unit) { kind = unit[1]; low *= low < 0n ? unit[3] : unit[2]; high *= high < 0n ? unit[2] : unit[3]; }
    else {
      const noun = raw && !QUIET.test(raw) ? tokens(raw).at(-1)! : /^times?$/i.test(raw ?? '') ? 'time' : '';
      kind = `n:${noun}`;
    }
    const a = Math.max(...cuts.filter((x) => x <= m.index)), b = Math.min(...cuts.filter((x) => x >= end), text.length), own = text.slice(a, b), rest = text.slice(end, end + 24);
    const rate = /^\s?(?:\/|per |a |an |each |every )\s?(second|minute|hour|day|week|month|quarter|year|user|person|seat|request|customer|client|company)s?\b/i.exec(rest)?.[1] ?? /^\s(hourly|daily|weekly|monthly|quarterly|yearly|annually)\b/i.exec(rest)?.[1] ?? /\b(hourly|daily|weekly|monthly|quarterly|yearly|annual)\s(?:\p{L}+\s){0,3}(?:\p{L}+\s)?$/iu.exec(text.slice(a, m.index))?.[1];
    const inside = found.filter((p) => p.at >= a && p.at < b), periods = (inside.length ? inside : [...new Set(found.map((p) => p.p))].length === 1 ? found.slice(0, 1) : []).map((p) => p.p);
    const subject = namesOf(own), localLabels = labelMap(labelRows.filter((l) => l.at >= a && l.at < b));
    quantities.push({
      from: m.index, to: end, kind, low, high, rate: rate ? RATE[rate.toLowerCase()] ?? rate.toLowerCase() : null, periods,
      stage: PLANNED.test(own) ? 'planned' : COMMITTED.test(own) ? 'committed' : RECEIVED.test(own) ? 'received' : null,
      names: !subject.size && names.size === 1 ? names : subject, labels: localLabels.size ? localLabels : labels, metric: oneMetric(own) ?? metric,
      near: around(text.slice(a, m.index), text.slice(end, b)),
    });
  }
  const s = /(?<![\p{L}-])([\p{L}-]+)\s+([\p{L}-]+)\s+(?:is|are|was|were|may|must|can|will|\p{Ll}{2,}s)\b/u.exec(text), of = s && terms(s[1]!)[0], head = s && terms(s[2]!)[0];
  return { quantities, periods: found.map((p) => p.p), labels, names, subject: of && head ? { of, head } : null };
}
/** Every year, quarter, month and day that a text names. */
export const periodsIn = (text: string): string[] => readStatement(text).periods;
const RATE: Record<string, string> = { hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', quarterly: 'quarter', yearly: 'year', annually: 'year', annual: 'year' };
/** Statements with more amounts than this are tables in disguise. What comes after is not compared. */
const MOST = 16;

const parts = (p: string) => /^(\*|\d{4})(?:-(\d{2}))?(?:-(\d{2}))?(?:\/(Q\d))?$/.exec(p);
/** Whether two periods can be the same one. A year holds its quarters and months, and "March" fits March of any year. */
export function samePeriod(a: string, b: string): boolean {
  const x = parts(a), y = parts(b);
  if (!x || !y) return a === b;
  if (x[1] !== '*' && y[1] !== '*' && x[1] !== y[1]) return false;
  const quarter = (m: RegExpExecArray) => m[4] ?? (m[2] ? `Q${Math.ceil(Number(m[2]) / 3)}` : undefined);
  for (const [p, q] of [[x[2], y[2]], [x[3], y[3]], [quarter(x), quarter(y)]]) if (p !== undefined && q !== undefined && p !== q) return false;
  return true;
}
const grain = (p: string) => (p.includes('/') ? 'quarter' : p.split('-').length);
/** Whether two amounts say how much of the same thing there is, so that they have to be equal. */
function comparable(a: Quantity, b: Quantity): boolean {
  if (a.kind !== b.kind && !(a.kind.startsWith('n:') && b.kind.startsWith('n:') && (a.kind === 'n:' || b.kind === 'n:'))) return false;
  if (a.rate !== b.rate || (a.metric && b.metric && a.metric !== b.metric)) return false;
  if (otherLabel(a, b, () => true) || distinctNames(a.names, b.names)) return false;
  // A forecast is not wrong because the result is another figure, and money that was promised need not have arrived.
  if ((a.stage === 'planned') !== (b.stage === 'planned')) return false;
  if (a.stage !== b.stage && a.stage !== null && b.stage !== null) return false;
  // The burn of a year and that of one of its quarters are two figures.
  return !a.periods.length || !b.periods.length || a.periods.some((p) => b.periods.some((q) => grain(p) === grain(q) && samePeriod(p, q)));
}
const meets = (a: Quantity, b: Quantity) => a.low <= b.high && b.low <= a.high;
const total = (m: ReadonlyMap<string, number>) => [...m.values()].reduce((x, y) => x + y, 0);
const likeness = (a: Quantity, b: Quantity): number => (2 * [...a.near].reduce((n, [w, x]) => n + Math.min(x, b.near.get(w) ?? 0), 0)) / (total(a.near) + total(b.near) || 1) + (a.periods.length && b.periods.length ? 1 : 0) + (a.kind === b.kind ? 0.5 : 0);

/** Whether both statements can speak of the same thing: no other fund, company or version, and not "notice period" against "trial period". */
export function sameSubject(a: Statement, b: Statement): boolean {
  if (otherLabel(a, b, () => true)) return false;
  if (distinctNames(a.names, b.names)) return false;
  return !(a.subject && b.subject && a.subject.head === b.subject.head && a.subject.of !== b.subject.of);
}
const distinctNames = (a: ReadonlySet<string>, b: ReadonlySet<string>) => [...a].some((n) => !b.has(n)) && [...b].some((n) => !a.has(n));
const otherLabel = (a: Pick<Quantity, 'labels'>, b: Pick<Quantity, 'labels'>, which: (k: string) => boolean) => [...a.labels].some(([k, v]) => which(k) && b.labels.has(k) && b.labels.get(k) !== v);
/** "It runs version 3" gives a value. "Fund 3 is open" names a thing. */
const VALUE = /^(?:version|release|level)$/;
/**
 * Compares amount with amount. Each one is paired with the counterpart whose surroundings are most alike, so a year, an id or a figure that both
 * happen to hold hides nothing. If two counterparts are equally likely, an equal one is taken: a guess never makes a dispute.
 */
export function compareStatements(a: Statement, b: Statement): Comparison {
  if (!a.quantities.length && !b.quantities.length) {
    if (otherLabel(a, b, (k) => VALUE.test(k)) && !otherLabel(a, b, (k) => !VALUE.test(k))) return 'differ';
    // Without an amount, the date is what the statement tells.
    return sameSubject(a, b) && a.periods.length && b.periods.length && !a.periods.some((p) => b.periods.some((q) => samePeriod(p, q))) ? 'differ' : 'none';
  }
  if (!sameSubject(a, b)) return 'none';
  const pairs: { i: number; j: number; s: number; same: boolean }[] = [];
  for (const [i, x] of a.quantities.entries()) for (const [j, y] of b.quantities.entries()) if (comparable(x, y)) pairs.push({ i, j, s: Math.round(likeness(x, y) * 1000), same: meets(x, y) });
  // Written so that the order of the two statements cannot matter.
  pairs.sort((p, q) => q.s - p.s || Number(q.same) - Number(p.same) || p.i + p.j - q.i - q.j || Math.min(p.i, p.j) - Math.min(q.i, q.j));
  const left = new Set<number>(), right = new Set<number>();
  let out: Comparison = 'none';
  for (const p of pairs) {
    if (left.has(p.i) || right.has(p.j)) continue;
    left.add(p.i); right.add(p.j);
    if (!p.same) return 'differ';
    out = 'agree';
  }
  return out;
}
/** Most statements of each passage that are compared, which bounds the work for one pair of passages. */
export const MOST_STATEMENTS = 12;
export const statementsOf = (text: string): string[] => { const all = sentences(text).map((s) => s.text); return all.length > MOST_STATEMENTS ? all.slice(0, MOST_STATEMENTS) : all; };
