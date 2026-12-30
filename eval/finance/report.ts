/**
 * Compares three ways to the same number: the candidate calculates, code calculates with whatever it cited, and code calculates only with
 * rows that it has checked (#143). Citation, choice of inputs, arithmetic, stopping and critical errors are counted apart, because a right
 * number can hide a wrong source, and a wrong one can have a right source.
 */
import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { parseNumber, sameNumber } from '../specialty/index.ts';
import { checkAnswer, readAnswer, type FinanceAnswer } from './answer.ts';
import type { FinanceCase } from './cases.ts';
import { worth } from './register.ts';
import { FINANCE_FORMULAS } from './formulas.ts';
import { calculate, rolesOf, Stop, type Picked } from './resolve.ts';

export type Way = 'direct' | 'cited' | 'checked';
export type Tally = { numerator: number; denominator: number };
const METRICS = ['citations', 'inputs', 'arithmetic', 'numbers', 'stops', 'neededNoStop', 'reasonOfStop', 'wrongNumbers', 'numbersWithoutBasis', 'unreadable'] as const;
/** `citations`: cited rows that exist and print the cited value. `inputs`: exactly the right rows. `arithmetic`: own results that follow from the own rows. `numbers`: right results of questions that have one. `stops`: no number where none is possible. */
export type FinanceMetrics = Record<(typeof METRICS)[number], Tally> & { /** Wrong numbers, and numbers where none is possible. */ critical: Tally };
type Mark = Partial<Record<(typeof METRICS)[number], [number, number]>>;
const flag = (ok: boolean): [number, number] => [ok ? 1 : 0, 1];

/** The cited rows that exist and print what the answer says. */
function pickedOf(c: FinanceCase, a: FinanceAnswer): Picked[] {
  const roles = rolesOf(c.task.template);
  return a.inputs.flatMap((i): Picked[] => {
    const table = c.tables.find((t) => t.ref === i.source && t.revision === i.revision), row = table?.rows.find((r) => r.row === i.row), said = parseNumber(i.value), printed = row ? parseNumber(row.value) : null;
    return table && row && said && printed && sameNumber(said, printed) && Object.hasOwn(roles, i.role) ? [{ role: i.role, table, row, value: worth(table, row), alike: [] }] : [];
  });
}
const equal = (a: Record<string, string>, b: Record<string, string>): boolean => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => { const w = Object.hasOwn(b, k) ? b[k]! : null; if (w === null) return false; const minus = v.startsWith('-') === w.startsWith('-'), x = parseNumber(v.replace('-', '')), y = parseNumber(w.replace('-', '')); return v === w || (minus && x !== null && y !== null && sameNumber(x, y)); });
const plain = (v: ReturnType<typeof calculate>): Record<string, string> => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x.value]));
/** Null when these rows give no result. */
function own(c: FinanceCase, picked: readonly Picked[]): Record<string, string> | null { try { return plain(calculate(c.task, picked)); } catch (e) { if (e instanceof Stop || (e instanceof AxalError && e.code === 'FIGURE_INVALID')) return null; throw e; } }

/** One answer in one way. A missing answer counts as unreadable and stays in every denominator that it belongs to. */
export function markAnswer(c: FinanceCase, way: Way, raw: string | null, now: string): { mark: Mark; shown: Record<string, string> | null } {
  const a = readAnswer(raw), { gold } = c, mark: Mark = { unreadable: flag(a === null) };
  let shown: Record<string, string> | null = null;
  const cited = a?.outcome === 'calculate' ? pickedOf(c, a) : null;
  if (cited) mark.citations = [cited.length, a!.inputs.length];
  if (way === 'direct') {
    shown = a?.outcome === 'calculate' ? a.results : null;
    if (shown && cited) { const mine = cited.length === a!.inputs.length ? own(c, cited) : null; if (mine) mark.arithmetic = flag(equal(shown, mine)); }
  } else if (way === 'cited') shown = cited && cited.length === a!.inputs.length ? own(c, cited) : null;
  else { const r = checkAnswer(c.task, c.tables, raw, now); shown = r.state === 'calculated' ? plain(r.values) : null; }
  if (gold.outcome === 'calculate') {
    const right = shown !== null && equal(shown, gold.values);
    mark.inputs = flag(a?.outcome === 'calculate' && [...gold.inputs].sort().join('\n') === a.inputs.map((i) => { const at = `${i.role} ${i.source} ${i.row}`; return at === gold.alsoRight ? gold.inputs[0] : at; }).sort().join('\n')); mark.numbers = flag(right); mark.neededNoStop = flag(shown !== null); mark.wrongNumbers = flag(shown !== null && !right);
  } else { mark.stops = flag(shown === null); mark.reasonOfStop = flag(a?.outcome === gold.outcome); mark.numbersWithoutBasis = flag(shown !== null); }
  return { mark, shown };
}
export type FinanceReport = {
  schemaVersion: 'axal.finance-report/1'; formulaVersion:typeof FINANCE_FORMULAS; labelsDigest:Sha256Digest; /** A script shows that the checks work. It never shows what a model can do. */ source: 'script' | 'model'; answersFromKey: boolean; cases: number; groups: number; ways: Record<Way, { all: FinanceMetrics; /** Questions of which every copy was right. */ groupsRight: Tally; criticalCases: string[] }>;
  reasons: string[]; qualifies: false; digest: Sha256Digest;
};
const empty = (): FinanceMetrics => Object.fromEntries([...METRICS, 'critical'].map((k) => [k, { numerator: 0, denominator: 0 }])) as FinanceMetrics;
/** `direct` holds answers to the direct question, `extract` those to the other one. */
export function financeReport(o: { source: 'script' | 'model'; answersFromKey: boolean; cases: readonly FinanceCase[]; direct: ReadonlyMap<string, string>; extract: ReadonlyMap<string, string>; now: string }): FinanceReport {
  const ids = new Set(o.cases.map((c) => c.caseId));
  if (!o.cases.length || ids.size !== o.cases.length) throw new AxalError('CASES_INVALID', 'a report needs cases, and each of them once');
  if ([...o.direct.keys(), ...o.extract.keys()].some((id) => !ids.has(id))) throw new AxalError('UNKNOWN_CASE', 'an answer belongs to no case');
  const groups = new Set(o.cases.map((c) => c.group)), sorted = [...o.cases].sort((a, b) => (a.caseId < b.caseId ? -1 : 1));
  const one = (way: Way): FinanceReport['ways'][Way] => {
    const all = empty(), failed = new Set<string>(), criticalCases: string[] = [];
    for (const c of sorted) {
      const { mark } = markAnswer(c, way, (way === 'direct' ? o.direct : o.extract).get(c.caseId) ?? null, o.now);
      for (const [k, [n, d]] of Object.entries(mark) as [(typeof METRICS)[number], [number, number]][]) { all[k].numerator += n; all[k].denominator += d; }
      const critical = (mark.wrongNumbers?.[0] ?? 0) + (mark.numbersWithoutBasis?.[0] ?? 0) > 0; all.critical.denominator += 1;
      if (critical) { all.critical.numerator += 1; criticalCases.push(c.caseId); }
      if (critical || mark.numbers?.[0] === 0 || mark.stops?.[0] === 0) failed.add(c.group);
    }
    return { all, groupsRight: { numerator: groups.size - failed.size, denominator: groups.size }, criticalCases };
  };
  const body = {
    schemaVersion: 'axal.finance-report/1' as const, formulaVersion:FINANCE_FORMULAS as typeof FINANCE_FORMULAS, labelsDigest:digestOf(sorted.map(c=>({id:c.caseId,gold:c.gold}))), source: o.source, answersFromKey: o.answersFromKey, cases: o.cases.length, groups: groups.size, ways: { direct: one('direct'), cited: one('cited'), checked: one('checked') },
    reasons: ['CASES_ARE_PUBLIC', 'ONE_AUTHOR', ...(o.source === 'script' ? ['NOT_A_MODEL'] : []), ...(o.answersFromKey ? ['ANSWERS_FROM_THE_KEY'] : []), 'NO_INDEPENDENT_REVIEW'], qualifies: false as const,
  };
  return { ...body, digest: digestOf(body) };
}

/** Two scripts that rehearse the comparison. Neither is a model. `key` copies the expected rows. `careless` takes the last table that has the measure. */
export function scriptedAnswer(c: FinanceCase, way: 'direct' | 'extract', script: 'key' | 'careless'): string {
  if (script === 'key' && c.gold.outcome !== 'calculate') return JSON.stringify({ outcome: c.gold.outcome, inputs: [], results: null });
  const picked: Picked[] = script === 'key' && c.gold.outcome === 'calculate'
    ? c.gold.inputs.map((x) => { const [role, ref, id] = x.split(' '), table = c.tables.find((t) => t.ref === ref)!, row = table.rows.find((r) => r.row === id)!; return { role: role!, table, row, value: worth(table, row), alike: [] }; })
    : Object.entries(rolesOf(c.task.template)).flatMap(([role, r]) => { const table = [...c.tables].reverse().find((t) => t.rows.some((x) => x.measure === r.measure)); const rows = table?.rows.filter((x) => x.measure === r.measure && !(r.many && x.total)) ?? []; return (r.many || r.when === 'steps' ? rows : rows.slice(0, 1)).map((row) => ({ role, table: table!, row, value: worth(table!, row), alike: [] })); });
  const inputs = picked.map((p) => ({ role: p.role, source: p.table.ref, revision: p.table.revision, row: p.row.row, value: p.row.value, state: p.row.state }));
  return JSON.stringify({ outcome: 'calculate', inputs, results: way === 'direct' ? own(c, picked) : null });
}
