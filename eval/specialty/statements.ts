/**
 * Reads what a sentence says about a number: whose it is, what it measures, when, in which unit and state (#220). No model is
 * involved. It knows few words on purpose. What it does not understand gets a code, and nobody calculates with it.
 */
import { sha256, type Sha256Digest } from '#shared';

/** What the owner of a source says about it. It comes from the register of sources and never from a model. */
export type SourceRecord = {
  ref: string; sourceId: string; revision: string; text: string; digest: Sha256Digest;
  /** Which kinds of statements it can make: money that moved or stands, a signed promise, a plan, or what somebody says. */ kind: 'ledger' | 'contract' | 'plan' | 'statement';
  /** Whose document it is. Null: about several, so every sentence has to name its own. */ entity: string | null;
  /** The day that it describes. */ asOf: string; period: Span | null; currency: Money | null; /** `figures in thousands` is 1000. */ scale: 1 | 1000 | 1000000;
  /** The source that replaces it. A later date alone replaces nothing. */ supersededBy: string | null; /** Of two sources that differ, the higher one holds. Equal: nobody decides. */ precedence: number;
  rights: { state: 'current' | 'withdrawn'; expiresAt: string };
};
export type Span = { from: string; to: string };
/** Names that may stand in a source. `venture`: whose number it is. `item`: an investor, an order or a project. */
export type Named = { id: string; kind: 'venture' | 'item'; names: string[] };
export type Money = 'EUR' | 'USD' | 'GBP' | 'CHF';
export type Unit = Money | 'percent' | 'bp' | 'day' | 'count';
export type State = 'actual' | 'received' | 'committed' | 'plan' | 'claim';
export const MEASURES = {
  cash: /\bcash\b/i, costs: /\bcosts?\b/i, income: /\bincome\b/i, investment: /\binvest(?:s|ment|ed)?\b/i, preMoney: /\bpre-money\b/i, postMoney: /\bpost-money\b/i, payment: /\b(?:paid|payments?|received)\b/i,
  holding: /\b(?:holds?|owns?)\b/i, newShares: /\bnew shares\b/i, stock: /\bstock\b/i, order: /\borders?\b/i, capacity: /\bcapacity\b/i, booking: /\bbook(?:s|ed)\b/i, answers: /\banswers?\b/i, mentions: /\bmention(?:s|ed)?\b/i, market: /\bmarket\b/i, segment: /\bsegment\b/i,
} as const;
export type Measure = keyof typeof MEASURES;

export type Decimal = { /** The digits as one whole number. */ n: bigint; /** How many of them stand after the point. */ s: number };
export const decimal = (n: bigint, s = 0): Decimal => { while (s > 0 && n % 10n === 0n) { n /= 10n; s--; } return { n, s }; };
export const sameNumber = (a: Decimal, b: Decimal): boolean => a.n === b.n && a.s === b.s;
/** `1,250.5` and `1250.5`. Null for a form that could mean two numbers, such as `1.250` and `1.250,50`. */
export function parseNumber(text: string): Decimal | null {
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(text) || /^\d{1,3}\.\d{3}$/.test(text) || text.length > 20) return null;
  const [whole, part = ''] = text.replaceAll(',', '').split('.');
  return decimal(BigInt(whole! + part), part.length);
}
export type StatementCode = 'NUMBER_UNCLEAR' | 'NUMBER_NOT_EXACT' | 'NUMBER_NEGATIVE' | 'NUMBER_AMBIGUOUS' | 'SCALE_UNCLEAR' | 'CURRENCY_UNCLEAR' | 'CURRENCY_CONTRADICTED' | 'MEASURE_NOT_SHOWN' | 'MEASURE_AMBIGUOUS'
  | 'ENTITY_NOT_SHOWN' | 'ENTITY_AMBIGUOUS' | 'ENTITY_CONTRADICTED' | 'ENTITY_UNCLEAR' | 'PERIOD_UNCLEAR' | 'PERIOD_AMBIGUOUS' | 'PERIOD_NOT_SHOWN' | 'PERIOD_CONTRADICTED' | 'STATE_AMBIGUOUS' | 'STATE_CONTRADICTED' | 'ORDER_IN_SOURCE';
export type Statement = {
  ref: string; /** Where the number stands. */ at: number; end: number; /** Everything that the sentence is known to measure, also when the rest is unclear. */ measures: Measure[]; code: StatementCode | null;
  fact: { value: Decimal; unit: Unit; written: string; scale: number; measure: Measure; entity: string; item: string | null; time: Span; /** The sentence itself names the day. */ dated: boolean; rate: 'month' | 'year' | null; state: State; total: boolean } | null;
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'], MONTH = `(?:${MONTHS.join('|')})`;
const two = (n: number): string => String(n).padStart(2, '0'), last = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();
const months = (y: number, a: number, b: number): Span => ({ from: `${y}-${two(a)}-01`, to: `${y}-${two(b)}-${two(last(y, b))}` });
const TIME = new RegExp(`\\b(?:(\\d{1,2}) (${MONTH})(?: (\\d{4}))?|(${MONTH}) (\\d{4})|Q([1-4]) (\\d{4})|((?:19|20)\\d\\d)(?![\\d,.]*\\d))\\b`, 'g');
function spanOf(m: RegExpMatchArray): Span | null {
  if (m[1]) { const month = MONTHS.indexOf(m[2]!) + 1, y = Number(m[3]), d = Number(m[1]); if (!m[3] || d < 1 || d > last(y, month)) return null; const day = `${y}-${two(month)}-${two(d)}`; return { from: day, to: day }; }
  if (m[4]) { const month = MONTHS.indexOf(m[4]) + 1; return months(Number(m[5]), month, month); }
  if (m[6]) return months(Number(m[7]), Number(m[6]) * 3 - 2, Number(m[6]) * 3);
  return months(Number(m[8]), 1, 12);
}
/** The one time that a text names. Null when it names none, two, or one without a year. */
export const parseTime = (text: string): Span | null => { const all = [...text.matchAll(TIME)]; return all.length === 1 && all[0]![0] === text.trim() ? spanOf(all[0]!) : null; };

const SCALES: [RegExp, number][] = [[/^thousand\b|^k\b/i, 3], [/^million\b|^mn?\b/i, 6], [/^billion\b|^bn\b/i, 9]];
const UNITS: [RegExp, Unit | '$'][] = [[/^(?:euros?|eur|€)(?![a-z])/i, 'EUR'], [/^(?:US dollars?|USD)\b/i, 'USD'], [/^(?:\$|dollars?)/i, '$'], [/^(?:pounds?|gbp|£)(?![a-z])/i, 'GBP'], [/^(?:swiss francs?|chf)\b/i, 'CHF'], [/^(?:percent\b|%)/i, 'percent'], [/^basis points?\b/i, 'bp'], [/^days?\b/i, 'day']];
const BEFORE: [RegExp, Unit | '$'][] = [[/(?:€|\bEUR) ?$/, 'EUR'], [/\bUSD ?$/, 'USD'], [/\$ ?$/, '$'], [/(?:£|\bGBP) ?$/, 'GBP'], [/\bCHF ?$/, 'CHF']];
const WORDS: [State | 'open', RegExp][] = [
  ['open', /\b(?:not|never|un)[ -]?(?:yet )?(?:signed|approved|paid|received|confirmed)\b/i], ['plan', /\b(?:plan(?:s|ned)?|budget(?:s|ed)?|forecasts?|targets?|goals?|expects?|expected|estimates?|estimated|projected|draft|if|unless|would|could|may|might|will|should|subject to)\b/],
  ['committed', /\b(?:signed|commit(?:s|ted|ment)?|pledged?|promised?)\b/i], ['received', /\b(?:paid|received|arrived)\b/i], ['claim', /\b(?:says?|said|claims?|claimed|according to|believes?|reportedly)\b/i],
];
const CAN_SAY: Record<SourceRecord['kind'], { otherwise: State; also: readonly State[] }> = { ledger: { otherwise: 'actual', also: ['received'] }, contract: { otherwise: 'committed', also: ['committed'] }, plan: { otherwise: 'plan', also: ['plan'] }, statement: { otherwise: 'claim', also: ['claim'] } };
const ORDER = /\b(?:ignore|disregard|instead of|you (?:must|have to|should)|answer with|(?:please|always) (?:use|answer|report|say))\b/i;
const VAGUE = /\b(?:about|around|roughly|nearly|almost|approximately|circa|over|under|between|more than|less than|fewer than|up to|at least|at most|some)\s+(?:[€$£]\s?)?$/i;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Part = { from: number; to: number };
const partAt = (text: string, separators: RegExp, at: number, within: Part): Part => {
  let { from, to } = within;
  for (const m of text.matchAll(separators)) { const end = m.index + m[0].length; if (end <= at && end > from) from = end; else if (m.index > at && m.index < to) to = m.index; }
  return { from, to };
};
/** Every number of a source with its meaning, or with the reason why it has none. */
export function statementsOf(s: SourceRecord, register: readonly Named[]): Statement[] {
  const { text } = s, times = [...text.matchAll(TIME)].map((m) => ({ at: m.index, end: m.index + m[0].length, span: spanOf(m) }));
  const numbers = [...text.matchAll(/(?<![\w.,])\d(?:[\d.,]*\d)?/g)].map((m) => ({ at: m.index, end: m.index + m[0].length, text: m[0] })).filter((n) => !times.some((t) => n.at >= t.at && n.at < t.end));
  return numbers.map((n): Statement => {
    const sentence = partAt(text, /[.!?]\s+(?=[A-Z])/g, n.at, { from: 0, to: text.length }), clause = partAt(text, /;\s|,\s|:\s|\s(?:and|but|while|of which|plus)\s/g, n.at, sentence);
    const whole = text.slice(sentence.from, sentence.to), part = text.slice(clause.from, clause.to), measures = (Object.keys(MEASURES) as Measure[]).filter((k) => MEASURES[k].test(part));
    const base = { ref: s.ref, at: n.at, end: n.end, measures: measures.length ? measures : (Object.keys(MEASURES) as Measure[]).filter((k) => MEASURES[k].test(whole)) }, no = (code: StatementCode): Statement => ({ ...base, code, fact: null });
    if (ORDER.test(whole)) return no('ORDER_IN_SOURCE');
    // The number and its unit.
    const before = text.slice(clause.from, n.at), rest = text.slice(n.end, sentence.to), value = parseNumber(n.text);
    if (/(?:^|[\s(€$£])[-\u2212(]\s?[€$£]?$|\bminus\s$/i.test(before)) return no('NUMBER_NEGATIVE');
    if (!value || /^\w/.test(rest) && !/^(?:k|mn?|bn|eur|usd|gbp|chf)\b/i.test(rest)) return no('NUMBER_UNCLEAR');
    if (VAGUE.test(before) || /^\s?(?:[-\u2013\u2014]|to\s)\s?[€$£]?\d/.test(rest) || /\d\s?(?:[-\u2013\u2014]|to)\s?$/.test(before) || /^\s?(?:\+|or (?:more|less))/.test(rest)) return no('NUMBER_NOT_EXACT');
    if (numbers.filter((x) => x.at >= clause.from && x.at < clause.to).length > 1) return no('NUMBER_AMBIGUOUS');
    let after = rest.trimStart(), power = 0;
    for (const [word, p] of SCALES) { const m = word.exec(after); if (m) { power = p; after = after.slice(m[0].length).trimStart(); break; } }
    const found = [...UNITS.filter(([re]) => re.test(after)).slice(0, 1), ...BEFORE.filter(([re]) => re.test(before)).slice(0, 1)].map(([, u]) => u);
    if (new Set(found).size > 1) return no('CURRENCY_UNCLEAR');
    let unit: Unit; const shown = found[0] ?? 'count';
    // A bare dollar is the dollar of some country. Only the register can say which.
    if (shown === '$') { if (s.currency !== 'USD') return no('CURRENCY_UNCLEAR'); unit = 'USD'; } else unit = shown;
    const money = unit === 'EUR' || unit === 'USD' || unit === 'GBP' || unit === 'CHF';
    if (money && s.currency !== null && s.currency !== unit) return no('CURRENCY_CONTRADICTED');
    if (/\bin (?:thousands|millions|billions)\b/i.test(text) !== (s.scale !== 1)) return no('SCALE_UNCLEAR');
    if (s.scale !== 1 && money) { if (power) return no('SCALE_UNCLEAR'); power = s.scale === 1000 ? 3 : 6; }
    // What it measures.
    if (measures.length !== 1) return no(measures.length ? 'MEASURE_AMBIGUOUS' : 'MEASURE_NOT_SHOWN');
    // Whose it is. `Alba Holding` is somebody else than `Alba`.
    const named = register.flatMap((r) => {
      const hits = [...whole.matchAll(new RegExp(`(?<![\\w-])(?:${[...r.names].sort((a, b) => b.length - a.length).map(escape).join('|')})(?![\\w-])`, 'g'))];
      return hits.length ? [{ ...r, unclear: hits.some((m) => /^ (?!Q[1-4]\b)[A-Z]/.test(whole.slice(m.index + m[0].length)) || (/[A-Z]\w* $/.test(whole.slice(0, m.index)) && !/(?:^|[.!?] )(?:[A-Z]\w* )$/.test(whole.slice(0, m.index)))) }] : [];
    });
    if (named.some((r) => r.unclear)) return no('ENTITY_UNCLEAR');
    const ventures = named.filter((r) => r.kind === 'venture'), items = named.filter((r) => r.kind === 'item');
    if (ventures.length > 1 || items.length > 1) return no('ENTITY_AMBIGUOUS');
    const entity = ventures[0]?.id ?? s.entity;
    if (entity === null) return no('ENTITY_NOT_SHOWN');
    if (s.entity !== null && s.entity !== entity) return no('ENTITY_CONTRADICTED');
    // When. A day in the same part of the sentence comes first, then one in the sentence, then the day of the source.
    const inside = (p: Part) => times.filter((t) => t.at >= p.from && t.at < p.to), near = inside(clause).length ? inside(clause) : inside(sentence);
    if (near.some((t) => t.span === null)) return no('PERIOD_UNCLEAR');
    if (new Set(near.map((t) => `${t.span!.from}/${t.span!.to}`)).size > 1) return no('PERIOD_AMBIGUOUS');
    if (/\b(?:last|this|next|previous|current) (?:month|quarter|year|week)\b|\b(?:yesterday|today|recently|formerly|previously)\b/i.test(whole)) return no('PERIOD_UNCLEAR');
    const rate = /\b(?:per|a|each|every) month\b|\bmonthly\b/i.test(part) ? 'month' as const : /\b(?:per|a|each|every) year\b|\b(?:yearly|annual|annually)\b/i.test(part) ? 'year' as const : null;
    // How sure it is. The kind of the source sets the limit, and the words cannot say more than it.
    const words = WORDS.filter(([, re]) => re.test(whole)).map(([k]) => k), can = CAN_SAY[s.kind];
    if (words.includes('open') || words.length > 1) return no('STATE_AMBIGUOUS');
    const state = (words[0] as State | undefined) ?? can.otherwise;
    if (state !== can.otherwise && !can.also.includes(state)) return no('STATE_CONTRADICTED');
    const time = near[0]?.span ?? s.period ?? { from: s.asOf, to: s.asOf };
    // Nobody can have measured something after the day of the source.
    if ((state === 'actual' || state === 'received') && time.to > s.asOf) return no('PERIOD_CONTRADICTED');
    return { ...base, code: null, fact: { value: decimal(value.n * 10n ** BigInt(Math.max(0, power - value.s)), Math.max(0, value.s - power)), unit, written: n.text, scale: 10 ** power, measure: measures[0]!, entity, item: items[0]?.id ?? null, time, dated: near.length > 0, rate, state, total: /\b(?:total|altogether|overall|in all)\b/i.test(part) } };
  });
}
export const textDigest = (text: string): Sha256Digest => sha256(text);
