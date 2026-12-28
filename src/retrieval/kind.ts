import { meanings } from './concepts.ts';
import { properNames, terms, tokens } from './text.ts';

/** The kind of thing that answers a question. It is read from the question alone, and `null` means that the words do not settle it. */
export type Kind = 'money' | 'share' | 'time' | 'date' | 'count' | 'multiple' | 'size' | 'person' | 'reason';
const ASKS: [Kind, RegExp][] = [
  ['reason', /^\W*(?:why|what (?:is|was) the reason|how come|for what reason)\b|\bwhat (?:made|makes|would make)\b/i],
  ['person', /^\W*(?:and |so )?(?:who|whom|whose)\b|\bwho (?:do|should|must|can) (?:i|we)\b|\bwhich (?:person|partner|colleague|lawyer|engineer|manager)\b/i],
  ['multiple', /\b(?:multiples?|how many times (?:the|our|their|over)|times (?:the )?money)\b/i],
  ['size', /\b(?:biggest|largest|maximum|max) (?:file|upload|attachment)\b|\bhow (?:big|large) (?:can|may) (?:a|an|the) (?:file|upload|attachment)\b|\bhow much (?:memory|storage|disk|space|data)\b|\bfile size\b/i],
  ['share', /\b(?:what|which) (?:\w+ )?(?:percentage|per ?cent|share|portion|proportion|fraction|chunk|slice|cut|part|discount|markup|margin|rate of|carry|commission)\b|\bas a (?:percentage|share|fraction)\b|\bhow (?:accurate|reliable)\b|\b(?:churn|growth|conversion|interest|error|hit|success|win|retention|crash-free|response) rate\b|\bhow (?:fast|quickly) (?:is|are|was|were|did|has|have) .{0,60}\b(?:grow\w*|ris\w+|expand\w*|increas\w+)\b/i],
  ['date', /^\W*(?:and |so )?when\b|\b(?:what|which) (?:date|day|month|week|year|time|quarter)\b|\bby when\b|\bwhat time\b|\bhow far (?:along|off)\b/i],
  ['time', /\bhow (?:long|soon|quickly|fast|old|often|frequently)\b|\bhow many (?:seconds|minutes|hours|days|weeks|months|quarters|years)\b|\bhow much (?:time|notice)\b|\b(?:runway|notice period|cliff|deadline|turnaround)\b/i],
  ['money', /\bhow much (?:money|cash|does it cost|do we (?:pay|charge|spend)|did|does|will|would|can|has|is|was)\b|\b(?:salary|valuation|price|fee|budget|cost|costs|cheque|check size|ticket|allowance|stipend|wage|bonus|revenue|bill|loan|grant|invoice)\b|\bworth\b|\b(?:earn|charge|charged|pay|paid|raise|raised|cost|spend|spent)\b|\bin the bank\b|\bset (?:us|me) back\b/i],
  ['count', /\bhow many\b|\b(?:number|count) of\b/i],
];
const MONEY = /[$€£¥]\s?\d|\b(?:US\$|EUR|USD|GBP|CHF|SEK|NOK|DKK|CAD|AUD|SGD|INR|JPY)\s?\d|\d[\d.,]*\s?(?:k|m|mn|bn|thousand|million|billion)?\s?(?:euros?|dollars?|pounds?|cents?|pence|francs?|crowns?|kron[ae]r?|usd|eur|gbp|chf|sek|nok|dkk|cad|aud|sgd|inr|jpy|[$€£])(?!\w)|\bfree\b|\bno (?:charge|fee|cost)\b/i;
const NUM = String.raw`(?:\d[\d.,]*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety|half an?|an?|every|each|per)`;
const GIVES: Record<Exclude<Kind, 'count'>, RegExp> = {
  money: MONEY,
  share: /\d\s?%|\bper ?cent\b|\b(?:half|a third|two thirds|a quarter|three quarters|a fifth|a tenth)\b|\b\d+ (?:of|in|out of) (?:the |every )?\d+\b/i,
  time: new RegExp(`\\b${NUM}[\\s-]+(?:\\w+[\\s-]+){0,2}(?:ms|milliseconds?|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|quarters?|years?|nights?)\\b|\\b(?:hourly|daily|nightly|weekly|fortnightly|monthly|quarterly|yearly|annually|immediately|at once|same day|overnight|twice a|once a)\\b`, 'i'),
  date: /\b(?:19|20)\d{2}\b|\b\d{1,2}(?:st|nd|rd|th)?\s(?:of\s)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s?(?:am|pm|utc|cet|gmt)\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\bQ[1-4]\b|\bworking day\b/i,
  multiple: /\d(?:\.\d+)?\s?x\b|\b\d+(?:\.\d+)? times\b/i,
  size: /\d\s?(?:[kmgt]i?b|bytes?|(?:kilo|mega|giga|tera)bytes?)\b/i,
  person: /\p{Lu}[\p{Ll}'’-]+(?:\s\p{Lu}[\p{L}'’-]+)|\b(?:partner|founder|owner|lead|manager|head of|team|officer|director|engineer|committee|board|counsel|bookkeeper|accountant|chief|ceo|cto|cfo|coo)\b/iu,
  reason: /\b(?:because|since|due to|so that|reason|as (?:the|they|we|it|its)|in order to|owing to|if)\b/i,
};
export function kindOf(question: string): Kind | null {
  for (const [k, r] of ASKS) if (r.test(question)) return k;
  return null;
}
const COUNTED = /\bhow many ((?:[\p{L}-]+ ?){1,4})/iu;
/** Words that end the thing that is counted: "how many people skip the alarm" counts people. */
const VERB = /^(?:did|do|does|are|is|was|were|has|have|had|can|could|must|should|will|would|may|need|needs|went|go|get|gets|take|takes|skip|work|works|use|uses|sign|of|in|on|at|for|per|from|to|with|we|you|i|they)$/i;
/** What a "how many" question counts, as the words and the meanings of its noun. */
function counted(question: string): { words: Set<string>; meant: Set<number> } | null {
  const m = COUNTED.exec(question);
  if (!m) return null;
  const all = m[1]!.trim().split(/\s+/), stop = all.findIndex((w, i) => i > 0 && VERB.test(w)), noun = all.slice(0, stop < 0 ? 2 : stop).join(' '), t = tokens(noun);
  return { words: new Set(terms(noun)), meant: new Set(meanings(t).map((x) => x.meaning)) };
}
const TAKEN = /\b(?:than|over|under|with|at least|at most|up to)$/;
const MEASURE = /^(?:seconds?|minutes?|hours?|days?|weeks?|months?|quarters?|years?|euros?|dollars?|pounds?|percent|january|february|march|april|may|june|july|august|september|october|november|december)$/;
const NUMBER = /^(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|both|none|no)$/;
/** Whether a statement can be the answer in kind. `context` is what a table says about its columns. It says nothing about whether it is the right one. */
export function fitsKind(question: string, text: string, context = ''): boolean | null {
  const k = kindOf(question);
  if (!k) return null;
  if (k !== 'count') return GIVES[k].test(text) || (k === 'time' && /\bhow (?:often|frequently)\b/i.test(question) && /\b(?:\d+|two|three|four|five|six|ten) times\b|\bonce\b|\btwice\b/i.test(text)) || (k === 'money' && /\|/.test(text) && /\d/.test(text) && MONEY.test(`${context} 1`));
  const c = counted(question);
  if (!c?.words.size) return /\d/.test(text) || tokens(text).some((w) => NUMBER.test(w));
  const words = tokens(text), about = (l: string[]) => l.some((w) => c.words.has(w)) || meanings(l).some((x) => c.meant.has(x.meaning));
  // The number stands by the thing: "31 interviews", "votes needed: 4", or in a row whose head names it.
  if (text.includes('|')) return /\d/.test(text) && (about(words) || about(tokens(context)));
  // In "customers with fewer than 20 employees" the number counts employees, so the word before it does not get it. A number of months or euros counts those.
  return words.some((w, i) => NUMBER.test(w) && !(MEASURE.test(words[i + 1] ?? '') && !about([words[i + 1]!])) && (about(words.slice(i + 1, i + 5)) || (!TAKEN.test(words.slice(Math.max(0, i - 2), i).join(' ')) && about(words.slice(Math.max(0, i - 4), i)))));
}

const ASKS_NAME = /\bnames? of\b|\bwhat (?:is|are|was|were) .{1,40} called\b|\b(?:which|what) (?:\p{L}+ ){0,2}(?:provider|carrier|vendor|supplier|bank|insurer|auditor|law firm|agency|tool|software|system)\b/iu;
/** Whether a question asks what something is called and none of these texts gives a name that the question did not already hold. */
export function namesNobody(question: string, texts: readonly string[]): boolean {
  if (!ASKS_NAME.test(question)) return false;
  const known = question.toLowerCase();
  // Names also stand in table cells and at the start of "Quernbase is".
  const names = (t: string) => [...properNames(t.replaceAll('|', ',')), ...[...t.matchAll(/(?:^|[.!?]\s)(\p{Lu}[\p{L}\p{N}]+)(?= (?:is|was|has|had)\b)/gu)].map((m) => m[1]!).filter((n) => !/^(?:it|this|that|there|he|she|the|each|everyone|nobody|what|who)$/i.test(n))];
  return texts.every((t) => !names(t).some((n) => !known.includes(n.toLowerCase())));
}
