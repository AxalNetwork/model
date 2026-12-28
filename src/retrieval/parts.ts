import { ask, filterOf, release, type Answer, type AskOptions } from './ask.ts';
import { terms } from './text.ts';

/**
 * A question with several parts, asked part by part. `ask` looks for one passage that answers everything, so of "What did A raise, and how long is the
 * notice period?" it answers one half and does not say which. Here every part goes through the whole of `ask` on its own: rights before the search, evidence,
 * contradictions and rights again. Nothing is concluded from the parts together. "Which is larger?" stays for the reader to see.
 */
export type Part = { question: string; answer: Answer };
export type PartsAnswer = { question: string; /** `partial` if some parts are answered and others are refused. */ status: 'answered' | 'partial' | 'abstained'; parts: Part[]; /** The parts nobody answered, with the reason. */ open: { question: string; reason: NonNullable<Answer['reason']> }[] };

/** More parts than this are not looked for. The rest stays with the last one. */
export const MOST_PARTS = 4;
const ASKS = String.raw`(?:what|which|who|whom|whose|when|where|why|how|is|are|was|were|does|do|did|can|could|may|must|should|will|has|have)\b`;
const NEXT = new RegExp(String.raw`(?:\?\s+(?:and\s+|also\s+)*|[,;]?\s+(?:and|but)\s+(?:also\s+)?|;\s+)(?=(?:(?:in|on|at|for|from|by|to|under|until|since)\s+)?${ASKS})`, 'giu');
const STARTS = new RegExp(String.raw`^\s*(?:(?:in|on|at|for|from|by|to|under|until|since)\s+)?${ASKS}`, 'iu');
const NAME = String.raw`\p{Lu}[\p{L}\p{N}-]*(?:\s(?:\p{Lu}[\p{L}\p{N}-]*|\d+))*`;
const TWO = new RegExp(String.raw`(?<of>\b(?:of|for|in|from|at|by|between|both)\s+)?(?<both>both\s+)?(?<a>${NAME})(?<as>['’]s)?\s+(?:and|or|versus|vs\.?)\s+(?:of\s+|for\s+|in\s+)?(?<b>${NAME})(?<bs>['’]s)?`, 'u');
/** "The market in the US and Canada" is one figure. Two are meant if they are compared, or if both names have one form, such as Fund I and Fund II. */
const COMPARES = /\b(?:compar\w+|differ\w*|differences?|versus|vs|than|each|respectively|separately|higher|lower|larger|smaller|more|less|or)\b/i;
const POINTS = /\b(?:it|its|they|their|them|that|those|this|these|he|she|his|her|there)\b/i;
const MONTH = /^(?:January|February|March|April|May|June|July|August|September|October|November|December|Q[1-4]|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/;
const tidy = (t: string) => { const s = t.trim().replace(/[\s,;.?]+$/u, ''); return `${s.slice(0, 1).toUpperCase()}${s.slice(1)}?`; };

const apart = (p: string, m: RegExpExecArray) => { const g = m.groups!, head = (t: string) => t.split(' ')[0]!; return !g['both'] && !/^both/i.test(g['of'] ?? '') && ((!!g['as'] && !!g['bs']) || (g['a']!.includes(' ') && head(g['a']!) === head(g['b']!)) || COMPARES.test(p)); };
/** The single questions in a question, in order. One question gives itself, unchanged. */
export function splitQuestion(question: string): string[] {
  if (question.length > 2000) return [question];
  const cuts: [number, number][] = [];
  for (const m of question.matchAll(NEXT)) if (cuts.length < MOST_PARTS - 1) cuts.push([m.index, m.index + m[0].length]);
  let parts: string[] = [], from = 0;
  for (const [a, b] of cuts) {
    const left = question.slice(from, a), right = question.slice(b);
    // Both sides have to be questions with something to look for. "Who can read and may edit deals?" is one.
    if (!STARTS.test(left) || terms(left).length < 2 || (!POINTS.test(right) && terms(right).length < 2)) continue;
    parts.push(left); from = b;
  }
  parts.push(question.slice(from));
  if (parts.length > 1) {
    // "And who leads it?" means what was named before. It is said again, so that the part can be searched alone.
    const names = [...parts[0]!.matchAll(new RegExp(NAME, 'gu'))].filter((m) => m.index > 0 && !MONTH.test(m[0])).map((m) => m[0]), about = names.at(-1) ?? parts[0]!.trim().replace(STARTS, '').trim().slice(0, 160);
    parts = parts.map((p, i) => (i > 0 && about && POINTS.test(p) && !new RegExp(String.raw`(?<!^)${NAME}`, 'u').test(p.trim()) ? `${p.trim().replace(/[\s,;.?]+$/u, '')} (${about})` : p));
  }
  const out: string[] = [];
  for (const [i, p] of parts.entries()) {
    const m = TWO.exec(p), room = MOST_PARTS - out.length - (parts.length - i - 1);
    // "Osprane and Tarvo" are two things. "March and April" and a name at the start of the sentence are not split.
    if (!m || room < 2 || m.index === 0 || MONTH.test(m.groups!['a']!) || MONTH.test(m.groups!['b']!) || !apart(p, m) || terms(p).length < 3) { out.push(p); continue; }
    const g = m.groups!, link = g['of'] && !/^(?:between|both)/i.test(g['of']) ? g['of'] : g['of'] ? 'of ' : '', own = g['as'] || g['bs'] ? "'s" : '';
    const before = p.slice(0, m.index).replace(/\b(?:the\s+)?differences?\s+(?:in|of)\s+/i, 'the ');
    for (const n of [g['a']!, g['b']!]) out.push(`${before}${link}${n}${own}${p.slice(m.index + m[0].length)}`);
  }
  return out.length > 1 ? out.map(tidy) : [question];
}

/** Asks every part under the rights of its own moment, and all of them once more under those of the last one. */
export async function askParts(question: string, o: AskOptions): Promise<PartsAnswer> {
  const parts: Part[] = [];
  for (const q of splitQuestion(question)) parts.push({ question: q, answer: await ask(q, o) });
  // A withdrawal during the last part takes back what an earlier part had quoted.
  const now = parts.map((p) => ({ ...p, answer: release(p.answer, o, () => filterOf(o)) ?? withdrawn(p.question) })), said = now.filter((p) => p.answer.status === 'answered').length;
  return { question, status: said === now.length ? 'answered' : said ? 'partial' : 'abstained', parts: now, open: now.flatMap((p) => (p.answer.reason ? [{ question: p.question, reason: p.answer.reason }] : [])) };
}
const withdrawn = (question: string): Answer => ({ status: 'abstained', question, answer: '', claims: [], conflicts: [], reason: 'evidence_withdrawn', notes: [], certainty: null, leads: [] });
