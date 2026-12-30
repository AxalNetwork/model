/**
 * Checks the numbers of an investment memorandum (#143). Each number in a sentence has to be a calculated result from the tables that
 * hold today, with its unit. What rests on a plan, a valuation or a claim is labelled by code. The words themselves are not judged,
 * and nothing here decides about an investment.
 */
import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';
import { parseNumber, sameNumber } from '../specialty/index.ts';
import type { FinanceState, FinanceTable } from './register.ts';
import type { FinanceResult, Kind } from './resolve.ts';

export const MEMO_SECTIONS = ['company', 'market', 'financials', 'unit_economics', 'valuation', 'cap_table', 'scenarios', 'fund_fit', 'risks'] as const;
export type MemoSection = (typeof MEMO_SECTIONS)[number];
export type MemoStatement = { framing?: 'hypothetical'; section: MemoSection; text: string; /** One for each number of the text, in its order. */ figures: { result: Sha256Digest; key: string }[] };
export type MemoCode = 'SETTLEMENT_NOT_APPROVED' | 'NUMBER_WITHOUT_EVIDENCE' | 'NUMBER_DIFFERS' | 'FIGURE_NOT_USED' | 'RESULT_UNKNOWN' | 'RESULT_STALE' | 'RESULT_CHANGED' | 'RESULT_WITHHELD' | 'UNIT_NOT_SHOWN';
export type MemoCheck = {
  schemaVersion: 'axal.memo-check/1'; statements: { section: MemoSection; code: MemoCode | null; /** What the numbers rest on, the weakest first. */ basis: FinanceState[]; /** `T1 r1 row 3`. */ sources: string[] }[];
  /** Sections without any statement. */ open: MemoSection[]; numbersSupported: boolean; /** People decide. */ decision: null; grants: 'nothing'; digest: Sha256Digest;
};
const line = { type: 'string', minLength: 1, maxLength: 600 };
const memoIssues = compileSchema({ type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['section', 'text', 'figures'], properties: { framing: { enum: ['hypothetical'] }, section: { enum: [...MEMO_SECTIONS] }, text: line, figures: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['result', 'key'], properties: { result: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, key: line } } } } } });
const WEAK: readonly FinanceState[] = ['claim', 'forecast', 'estimate', 'committed', 'actual'];
const CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', '€', '$', '£', '¥'], LARGER = /^(?:[A-Za-z]*[-\s]?(?:hundred|thousand|million|billion|trillion)|\s?-?(?:k|m|mm|mn|mio|bn|b|tn|tsd)\b)/i;
/** The unit has to stand beside the number, or a multiple could be read as money. */
function unitShown(kind: Kind, before: string, after: string, currency: string): boolean {
  // `EUR 200,000 million` is another number, and `USD 5 EUR` is two currencies.
  const money = /([A-Z]{3}|[€$£¥]) ?-?$/.exec(before)?.[1], isMoney = kind === 'money' || kind === 'price';
  if (money && CURRENCIES.includes(money) && !(isMoney && money === currency)) return false;
  if (LARGER.test(isMoney ? after.replace(new RegExp(`^ ?${currency}\\b`), '') : after)) return false;
  if (kind === 'money' || kind === 'price') return (new RegExp(`\\b${currency} ?-?$`).test(before) && !/^ ?(?:%|percent\b|x\b|times\b|months?\b|shares\b|(?:EUR|USD|GBP|CHF)\b)/.test(after)) || new RegExp(`^ ?${currency}\\b`).test(after);
  if (kind === 'share') return /^ ?(?:%|percent\b)/.test(after);
  if (kind === 'multiple') return /^ ?(?:x\b|times\b)/.test(after);
  if (kind === 'months' || kind === 'duration') return /^ ?months?\b/.test(after);
  return kind === 'shares' ? /^ ?(?:new )?shares\b/.test(after) : !/^ ?(?:%|percent\b|x\b|times\b|months?\b|shares\b|(?:EUR|USD|GBP|CHF)\b)/.test(after);
}
/** `results`: what `resolve` gave for these tables. Results for other tables are stale. */
export function checkMemo(memo: readonly MemoStatement[], results: readonly FinanceResult[], tables: readonly FinanceTable[]): MemoCheck {
  if (memoIssues(memo).length) throw new AxalError('MEMO_INVALID', 'the memorandum has a wrong form');
  const now = digestOf(tables), known = new Map(results.map((r) => [r.digest, r]));
  const statements = memo.map((s) => {
    const used = s.figures.map((f) => known.get(f.result)), basis = new Set(used.flatMap((u) => u?.basis ?? [])), sources = [...new Set(used.flatMap((u) => u?.inputs.map((i) => `${i.source} ${i.revision} row ${i.row}`) ?? []))].sort();
    const end = (code: MemoCode | null) => ({ section: s.section, code, basis: code ? [] : WEAK.filter((b) => basis.has(b)), sources: code ? [] : sources });
    // A date is no figure. A number in words is not found, and the documentation says so.
    const dates = [...s.text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((m) => [m.index, m.index + m[0].length] as const);
    const numbers = [...s.text.matchAll(/\d(?:[\d.,]*\d)?/g)].filter((m) => !dates.some(([a, b]) => m.index >= a && m.index < b));
    if (numbers.length > s.figures.length) return end('NUMBER_WITHOUT_EVIDENCE');
    if (numbers.length < s.figures.length) return end('FIGURE_NOT_USED');
    for (const [i, f] of s.figures.entries()) {
      const u = used[i], n = numbers[i]!; if (!u) return end('RESULT_UNKNOWN');
      const { digest, picked: _, ...body } = u as FinanceResult & { picked?: unknown };
      if (digestOf(body) !== digest) return end('RESULT_CHANGED'); if (body.tablesDigest !== now) return end('RESULT_STALE'); if (body.state !== 'calculated') return end('RESULT_WITHHELD');
      if ((body.template === 'round.valuation' || body.template === 'round.cap_table') && (!body.settlement || s.framing !== 'hypothetical')) return end('SETTLEMENT_NOT_APPROVED');
      const v = Object.hasOwn(body.values, f.key) ? body.values[f.key]! : null; if (!v) return end('RESULT_UNKNOWN');
      const before = s.text.slice(0, n.index), said = parseNumber(n[0]), minus = v.value.startsWith('-'), right = parseNumber(v.value.replace('-', ''));
      if (!said || !right || !sameNumber(said, right) || /[-\u2212]$/.test(before) !== minus) return end('NUMBER_DIFFERS');
      if (!unitShown(v.kind, before, s.text.slice(n.index + n[0].length), body.currency)) return end('UNIT_NOT_SHOWN');
    }
    return end(null);
  });
  const body = { schemaVersion: 'axal.memo-check/1' as const, statements, open: MEMO_SECTIONS.filter((x) => !memo.some((s) => s.section === x)), numbersSupported: statements.every((s) => s.code === null), decision: null, grants: 'nothing' as const };
  return { ...body, digest: digestOf(body) };
}
