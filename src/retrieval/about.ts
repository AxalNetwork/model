import type { Hit } from './store.ts';
import { meanings } from './concepts.ts';
import { businessRelated as related } from './expand.ts';
import { amounts, properNames, sentences, terms, tokens } from './text.ts';

/**
 * Whether a passage from a document is about what was asked. Business documents come in families: the same report for
 * another company, another quarter, another country. Most words agree there, and the few that do not decide everything.
 */
export type Context = Pick<Hit, 'title' | 'heading'> & { text: string };
const whole = (c: Context) => `${c.title}\n${c.heading.join('\n')}\n${c.text}`;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Short names and what they stand for. An acronym also matches the first letters of a phrase, so only irregular ones are listed. */
const ALIASES: Record<string, RegExp> = { uk: /united kingdom|britain|british/i, us: /united states|america/i, usa: /united states|america/i, eu: /european union|europe/i, uae: /emirates/i, lp: /limited partner|backer/i, gp: /general partner/i };
/** Regions that go by several names. A region never stands for another one, and a country not for its region. */
const REGIONS: [RegExp, RegExp][] = [
  [/\b(?:South|Latin) Americas?n?\b/g, /\b(?:south|latin) america|\blatam\b/i], [/\bNorth Americas?n?\b/g, /\bnorth america|\bunited states\b.{0,40}\bcanada\b/i], [/\bScandinavian?s?\b|\bNordics?\b/g, /\bscandinavia|\bnordic|\bdenmark\b|\bsweden\b|\bnorway\b/i],
  [/\bSouth-?[Ee]ast Asian?\b/g, /\bsouth-?east asia|\basean\b/i], [/\bDanes?\b/g, /\bdenmark\b|\bdanish\b/i], [/\bSwedes?\b/g, /\bsweden\b|\bswedish\b/i], [/\bGermans?\b/g, /\bgerman/i],
];
/** The names in a question that a text has to mention, and whether it does. A short name such as NPS also counts if the text says what it stands for. */
const lacksName = (question: string, text: string): boolean => {
  let rest = question;
  for (const [asked, told] of REGIONS) { asked.lastIndex = 0; if (asked.test(question)) { if (!told.test(text)) return true; rest = rest.replace(asked, 'x'); } }
  return properNames(rest).some((n) => !GENERIC.test(n) && !/^(?:[IVX]+|[A-Z])$/.test(n) && !hasName(n, text) && !spelledOut(n, text));
};
const spelledOut = (n: string, text: string): boolean => {
  if (!/^\p{Lu}{2,5}s?$/u.test(n)) return false;
  const mine = new Set(meanings(tokens(n)).map((m) => m.meaning));
  return mine.size > 0 && meanings(tokens(text)).some((m) => mine.has(m.meaning));
};
/** Names in a question that none of these texts mentions. Then whatever else matched is about something else. */
export const namesNothing = (question: string, texts: readonly Context[]): boolean => texts.length > 0 && texts.every((t) => lacksName(question, whole(t)));
const GENERIC = /^(?:I|A|The|January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Q[1-4]|H[12])$/;

function hasName(name: string, text: string): boolean {
  if (new RegExp(`(?<![\\p{L}\\p{N}])${esc(name)}`, 'iu').test(text)) return true;
  if (ALIASES[name.toLowerCase()]?.test(text)) return true;
  if (/^\p{Lu}{2,5}s?$/u.test(name)) { const letters = [...name.replace(/s$/, '')].map((l) => `${l}[\\p{L}\\p{N}]*`).join('(?:[\\s-]+(?:in|of|and|the|for|to))?[\\s-]+'); return new RegExp(`(?<![\\p{L}\\p{N}])${letters}`, 'iu').test(text); }
  // "Danish" and "Denmark" stay apart. "Europe" and "European" do not.
  const root = name.length > 6 ? name.slice(0, Math.max(5, name.length - 3)) : null;
  return root !== null && new RegExp(`(?<![\\p{L}\\p{N}])${esc(root)}`, 'iu').test(text);
}
/** Numbered things such as "Fund II" or "Series A", where the number is what tells them apart. */
const NUMBERED = /\b(\p{Lu}\p{L}+) ([IVX]{1,4}|[A-H]|\d{1,2})\b(?!['’\p{L}])/gu;

/** Calendar periods that a text names: `2025`, `q3`, `h1`. */
const ORD: Record<string, string> = { first: '1', second: '2', third: '3', fourth: '4' };
export function periods(text: string): { years: Set<string>; parts: Set<string> } {
  const years = new Set([...text.matchAll(/(?<![\d.,$€£#-])(?:19|20)\d{2}(?![\d,]|\.\d|\s?%)/g)].map((m) => m[0])), parts = new Set<string>();
  for (const m of text.matchAll(/\b([QH])([1-4])\b/g)) parts.add(`${m[1]!.toLowerCase()}${m[2]}`);
  for (const m of text.matchAll(/\b(first|second|third|fourth) (quarter|half)\b/gi)) parts.add(`${m[2]!.toLowerCase() === 'quarter' ? 'q' : 'h'}${ORD[m[1]!.toLowerCase()]}`);
  return { years, parts };
}

/** What somebody or something is asked for: the `salary` in "What is Ada's salary?". */
function attribute(question: string): string | null {
  const m = /^\s*(?:[Ww]hat|[Ww]hich|[Ww]hen|[Ww]ho|[Ww]here)(?:'s| is| are| was| were)\b.*\p{Lu}[\p{L}-]*['’]s? ((?:[\p{L}-]+ ){0,3}?[\p{L}-]+)(?=\s*(?:\?|$|\b(?:in|on|at|for|of|to|by|during|per|when|as|with|from|if|and)\b))/u.exec(question);
  return m ? terms(m[1]!).at(-1) ?? null : null;
}

/** Kinds of amount that a question can only be answered with. Each is read from its own words, and a doubtful one is left out. */
const KINDS: [RegExp, RegExp][] = [
  [/\b(?:how much (?:money|did|does|do we (?:pay|charge)|is the (?:fee|budget))|what (?:valuation|price|salary|fee|budget|amount)|(?:salary|valuation|monthly fee|price of|cost of|budget for|cheque size|ticket size)\b|charge (?:us|per|for)\b)/i, /[$€£]\s?\d|\d\s?(?:k|m|bn|thousand|million|billion)?\s?(?:euros?|dollars?|pounds?|usd|eur|gbp|crowns?)\b|\d\s?%|\bfree\b|per ?cent\b/i],
  [/\b(?:what|which) (?:percentage|per ?cent|share|proportion|fraction|rate)\b|\bwhat (?:is|was) .{0,40}\b(?:rate|percentage)\b/i, /\d\s?%|per ?cent|\b(?:half|third|quarter|fifth|\d+ (?:of|in|out of) (?:the )?\d+)\b/i],
  [/\bhow much (?:memory|storage|space|disk|data)\b/i, /\d\s?(?:[kmgt]i?b|bytes?|(?:kilo|mega|giga|tera)bytes?)\b/i],
  [/\bhow (?:long|soon|quickly|old)\b/i, /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve|half an?|an?)[\s-]+(?:\w+\s)?(?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|quarters?|years?)\b|\b(?:daily|weekly|monthly|yearly|immediately|same day)\b/i],
];
/** Why the passage is about something else, or `null`. It says nothing about whether the passage answers. */
export function elsewhere(question: string, c: Context, unseen: ReadonlySet<string> = new Set()): 'another_name' | 'another_kind' | 'another_period' | 'attribute_missing' | 'amount_missing' | null {
  const text = whole(c);
  for (const m of question.matchAll(NUMBERED)) if (!new RegExp(`(?<![\\p{L}\\p{N}])${esc(m[0])}(?![\\p{L}\\p{N}])`, 'u').test(text)) return 'another_name';
  if (lacksName(question, text)) return 'another_name';
  const asked = periods(question), told = periods(`${c.title}\n${c.heading.join('\n')}\n${c.text}`);
  const apart = (a: Set<string>, b: Set<string>) => a.size > 0 && b.size > 0 && ![...a].some((x) => b.has(x));
  if (apart(asked.years, told.years) || apart(asked.parts, told.parts)) return 'another_period';
  if (KINDS.some(([ask, give]) => ask.test(question) && !give.test(text))) return 'amount_missing';
  // "The medium encoder", where only a small and a large one are written about: a word nobody uses, before one that is there in at least two other kinds.
  const words = terms(question), have = new Set(terms(text));
  const kinds = (noun: string) => new Set([...text.matchAll(new RegExp(`(\\p{L}+)\\s+${esc(noun)}`, 'giu'))].flatMap((m) => terms(m[1]!)));
  if (words.some((w, i) => i + 1 < words.length && unseen.has(w) && !related(w).some((r) => have.has(r)) && kinds(words[i + 1]!).size > 1 && new RegExp(`\\b${esc(w)}\\p{L}*\\s+${esc(words[i + 1]!)}`, 'iu').test(question))) return 'another_kind';
  const a = attribute(question);
  if (a && !have.has(a) && !related(a).some((r) => have.has(r))) return 'attribute_missing';
  return null;
}

/** Amounts with what they measure: money, a share, a unit of time or size, or a plain count that stands alone. */
export function measures(text: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>(), put = (k: string, v: string) => { const s = out.get(k) ?? new Set<string>(); s.add(v); out.set(k, s); };
  const n = (digits: string, scale = '') => String(Number(digits.replace(/,/g, '')) * (/^(?:k|thousand)/i.test(scale) ? 1e3 : /^(?:m|million)/i.test(scale) ? 1e6 : /^(?:bn?|billion)/i.test(scale) ? 1e9 : 1));
  const D = String.raw`(\d[\d,]*(?:\.\d+)?)`, S = String.raw`(?:\s?(k|thousand|m|million|bn?|billion)\b)?`;
  for (const m of text.matchAll(new RegExp(`([$€£])\\s?${D}${S}`, 'gi'))) put(m[1]!, n(m[2]!, m[3]));
  for (const m of text.matchAll(new RegExp(`(?<![\\w.,$€£])${D}${S}\\s(euros?|dollars?|pounds?|crowns?)\\b`, 'gi'))) put(({ e: '€', d: '$', p: '£', c: 'crown' } as Record<string, string>)[m[3]![0]!.toLowerCase()]!, n(m[1]!, m[2]));
  for (const m of text.matchAll(new RegExp(`(?<![\\w.])${D}\\s?(?:%|per ?cent\\b)`, 'gi'))) put('%', n(m[1]!));
  for (const a of amounts(text)) put(a.unit, a.number);
  for (const m of text.matchAll(/(?<![\w.,$€£-])(\d[\d,]*) (?:times|retries|attempts)\b|\|\s*(\d[\d,]*)\s*(?=\||$)/g)) put('count', n(m[1] ?? m[2]!));
  return out;
}

/** The part of a passage that speaks most directly to the question: one sentence or table row, and the head of its table. */
export function closest(question: string, c: Context, weights: Map<string, number>, fits: (text: string) => boolean = () => true): { text: string; cover: number } {
  const q = [...new Set(terms(question))], total = q.reduce((s, t) => s + (weights.get(t) ?? 0), 0) || 1, around = new Set(terms(`${c.title} ${c.heading.join(' ')}`));
  let best = { text: '', cover: 0 }, own = -1;
  const parts = sentences(c.text), head = parts.find((p) => p.text.startsWith('|'))?.text ?? '';
  for (const p of parts) {
    const row = p.text.startsWith('|'), have = new Set(terms(row ? `${head} ${p.text}` : p.text)), mine = new Set(terms(p.text));
    const of = (set: Set<string>) => q.reduce((s, t) => s + (weights.get(t) ?? 0) * (set.has(t) ? 1 : related(t).some((r) => set.has(r)) ? 0.5 : 0), 0) / total;
    const s = of(mine);
    if (s > own && fits(p.text)) { own = s; best = { text: p.text, cover: of(new Set([...have, ...around])) }; }
  }
  return best;
}
/** How much of the question both statements must speak to before different amounts count as a disagreement. */
const SAME_MATTER = 0.4, NEARLY = 0.8;
/** Two current documents that answer one question for an amount with different amounts of the same kind. */
export function disagree(question: string, a: Context, b: Context, weights: Map<string, number>): boolean {
  if (/^\s*(?:why|who|where)\b/i.test(question)) return false;
  const digit = (t: string) => /\d/.test(t), x = closest(question, a, weights, digit), y = closest(question, b, weights, digit);
  if (Math.min(x.cover, y.cover) < Math.max(SAME_MATTER, NEARLY * Math.max(x.cover, y.cover))) return false;
  const m = measures(x.text), n = measures(y.text), shared = [...m.keys()].filter((k) => n.has(k));
  return shared.length > 0 && shared.every((k) => ![...m.get(k)!].some((v) => n.get(k)!.has(v)));
}
