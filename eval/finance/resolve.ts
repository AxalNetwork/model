/**
 * Finds the numbers that a question needs in registered tables, and calculates (#220). No model takes part: where a register says what
 * each row means, code can choose alone. `answer.ts` compares what a model chose with this. Whatever is missing, contradicted, in
 * another currency or in another state stops the calculation with a code. No exchange rate and no missing number is ever assumed.
 */
import { AxalError, digestOf, type Sha256Digest } from '#shared';
import type { Span } from '../specialty/index.ts';
import { add, compare, div, exact, show, sub, ZERO, type Exact } from './exact.ts';
import { settlementReceipt, type SettlementReceipt } from './settlement.ts';
import { cashBridge } from './scenario-math.ts';
import { type Safe, assessment, capitalAccount, concentration, dealMultiple, FINANCE_FORMULAS, fundMultiples, pricedRound, runway, unitEconomics, yearlyReturnBp } from './formulas.ts';
import { assertRegister, dayBefore, daysBetween, MEASURES, ROUND, SAFE, previous, same, steps, unusable, wholeMonths, worth, type FinanceMeasure, type FinanceRow, type FinanceState, type FinanceTable, type FinanceTask } from './register.ts';

export type Kind = 'money' | 'price' | 'multiple' | 'duration' | 'share' | 'points' | 'months' | 'shares' | 'yes_no';
type Out = [kind: Kind, value: Exact | boolean];
type Rule = {
  measure: FinanceMeasure; states: readonly FinanceState[];
  /** `latest`: the newest value up to the day of the question. `period`: exactly its period. `previous`: the one before it. `steps`: one for each step of it. */ when: 'latest' | 'period' | 'previous' | 'steps';
  /** One for each company or holder. */ many: boolean; optional: boolean; balanceDay?: 'start'|'end';
};
export type Picked = { role: string; table: FinanceTable; row: FinanceRow; value: Exact; /** `T1 3`: this row, and equal ones of equally strong sources. Any of them is as good. */ alike: string[] };
type Given = { one: (role: string) => Exact; all: (role: string) => Exact[]; named: (role: string) => Record<string, Exact>; safes: () => Safe[]; has: (role: string) => boolean; months: number };
type Template = { area: string; question: string; /** `same_day`: stocks of two days cannot be put together. `at_end`, `at_start`: the stock belongs to the end of the period, or to the day before it. */ days: 'same_day' | 'at_end' | 'at_start' | null; needsPeriod: boolean; roles: Record<string, Rule>; run: (g: Given, task: FinanceTask) => Record<string, Out> };
const rule = (measure: FinanceMeasure, states: readonly FinanceState[], when: Rule['when'] = 'latest', over: Partial<Rule> = {}): Rule => ({ measure, states, when, many: false, optional: false, ...over });
const ACTUAL = ['actual'] as const, SIGNED = ['committed'] as const, VALUED = ['estimate'] as const, PLANNED = ['forecast'] as const, many = { many: true };
const bpOf = (x: bigint): Exact => exact(x, 10_000n);
const round = (g: Given) => pricedRound({ holders: g.named('holding'), pool: g.has('pool') ? g.one('pool') : ZERO, preMoney: g.one('preMoney'), investment: g.one('investment'), poolTarget: g.has('poolTarget') ? g.one('poolTarget') : null, safes: g.safes() });
/** Amount and cap of one contract. */
function safesOf(amounts: readonly Picked[], caps: readonly Picked[]): Safe[] {
  const id = (p: Picked): string => JSON.stringify([p.row.item, p.row.contract]), cap = new Map(caps.map((p) => [id(p), p.value]));
  if (cap.size !== amounts.length || amounts.some((p) => !cap.has(id(p)))) throw new Stop('INPUT_MISSING');
  return amounts.map((p) => ({ holder: p.row.item!, amount: p.value, cap: cap.get(id(p))! }));
}

/** The questions that can be answered. A question outside this list is not. Forecasts are allowed only where the question is about one. */
export const FINANCE_TEMPLATES = {
  'cash.bridge.actual': {area:'Cash reconciliation',question:'the observed cash bridge with booked funding receipts',days:null,needsPeriod:true,
    roles:{opening:rule('cash',ACTUAL,'latest',{balanceDay:'start'}),closing:rule('cash',ACTUAL,'latest',{balanceDay:'end'}),income:rule('operatingIncome',ACTUAL,'steps',many),costs:rule('operatingCosts',ACTUAL,'steps',many),funding:rule('fundingInflow',ACTUAL,'steps',many)},
    run:g=>{const r=cashBridge({opening:g.one('opening'),income:g.all('income'),costs:g.all('costs'),funding:g.all('funding')});if(compare(r.closing,g.one('closing'))!==0)throw new Stop('TOTAL_DIFFERS');return {openingCash:['money',r.opening],income:['money',r.income],costs:['money',r.costs],funding:['money',r.funding],closingCash:['money',r.closing]};}},
  'cash.bridge.forecast': {area:'Cash scenarios',question:'the hypothetical cash bridge from actual opening cash and explicit planned flows',days:null,needsPeriod:true,
    roles:{opening:rule('cash',ACTUAL,'latest',{balanceDay:'start'}),income:rule('operatingIncome',PLANNED,'steps',many),costs:rule('operatingCosts',PLANNED,'steps',many),funding:rule('fundingInflow',PLANNED,'steps',many)},
    run:g=>{const r=cashBridge({opening:g.one('opening'),income:g.all('income'),costs:g.all('costs'),funding:g.all('funding')});return {openingCash:['money',r.opening],income:['money',r.income],costs:['money',r.costs],funding:['money',r.funding],closingCash:['money',r.closing],fundingGap:['money',r.fundingGap]};}},
  'fund.multiples': { area: 'Fund performance', question: 'DPI, RVPI and TVPI', days: 'same_day', needsPeriod: false,
    roles: { paidIn: rule('paidInCapital', ACTUAL), distributed: rule('distributedCapital', ACTUAL), netAssetValue: rule('netAssetValue', VALUED) },
    run: (g) => { const r = fundMultiples({ paidIn: g.one('paidIn'), distributed: g.one('distributed'), netAssetValue: g.one('netAssetValue') }); return { dpi: ['multiple', r.dpi], rvpi: ['multiple', r.rvpi], tvpi: ['multiple', r.tvpi] }; } },
  'fund.capital': { area: 'Fund analysis', question: 'uncalled capital, the called share, invested capital and its share of the commitments', days: 'same_day', needsPeriod: false,
    roles: { committed: rule('committedCapital', SIGNED), paidIn: rule('paidInCapital', ACTUAL), deployed: rule('deployedCapital', ACTUAL, 'latest', many) },
    run: (g) => { const r = capitalAccount({ committed: g.one('committed'), paidIn: g.one('paidIn'), deployed: g.all('deployed') }); return { uncalled: ['money', r.uncalled], paidInShare: ['share', r.paidInShare], deployed: ['money', r.deployed], deployedShare: ['share', r.deployedShare] }; } },
  'fund.yearly_return': { area: 'Fund performance', question: 'the yearly net return (IRR)', days: 'at_end', needsPeriod: true,
    roles: { called: rule('capitalCall', ACTUAL, 'steps'), distributed: rule('distribution', ACTUAL, 'steps'), netAssetValue: rule('netAssetValue', VALUED) },
    run: (g, task) => { const out = g.all('called'), back = g.all('distributed'), last = out.length - 1; return { irr: ['share', bpOf(yearlyReturnBp(out.map((c, i) => add(sub(back[i]!, c), i === last ? g.one('netAssetValue') : ZERO)), task.step === 'quarter' ? 4 : 1))] }; } },
  'portfolio.concentration': { area: 'Portfolio concentration and risk', question: 'the largest share, the concentration index (0 to 10000) and how many companies are above the limit of the fund', days: null, needsPeriod: false,
    roles: { value: rule('unrealizedValue', VALUED, 'latest', many), limit: rule('holdingLimit', SIGNED) },
    run: (g) => { const r = concentration(g.all('value'), g.one('limit')); return { largest: ['share', r.largest], hhi: ['points', r.hhi], aboveLimit: ['points', exact(r.aboveLimit)] }; } },
  'deal.multiple': { area: 'Fund performance', question: 'the realized and the total multiple of the investment', days: 'same_day', needsPeriod: false,
    roles: { invested: rule('deployedCapital', ACTUAL), realized: rule('realizedProceeds', ACTUAL), unrealized: rule('unrealizedValue', VALUED) },
    run: (g) => { const r = dealMultiple({ invested: g.one('invested'), realized: g.one('realized'), unrealized: g.one('unrealized') }); return { realizedMultiple: ['multiple', r.realizedMultiple], totalMultiple: ['multiple', r.totalMultiple] }; } },
  'company.runway': { area: 'Runway and burn rate', question: 'the monthly net burn and the full months of runway', days: 'at_end', needsPeriod: true,
    roles: { cash: rule('cash', ACTUAL), costs: rule('operatingCosts', ACTUAL, 'period', many), income: rule('operatingIncome', ACTUAL, 'period', many) },
    run: (g) => { const r = runway({ cash: g.one('cash'), costs: g.all('costs'), income: g.all('income'), months: g.months }); return { netBurn: ['money', r.netBurn], months: ['months', r.months] }; } },
  'company.unit_economics': { area: 'Unit economics', question: 'acquisition cost, monthly contribution, payback, lifetime value and their ratio', days: null, needsPeriod: true,
    roles: { acquisitionCosts: rule('acquisitionCosts', ACTUAL, 'period', many), newCustomers: rule('newCustomers', ACTUAL, 'period'), revenuePerCustomer: rule('revenuePerCustomer', ACTUAL, 'period'), grossMargin: rule('grossMargin', ACTUAL, 'period'), churn: rule('monthlyChurn', ACTUAL, 'period') },
    // Revenue per customer and churn are values of one month, and the table says so. The costs belong to the whole period.
    run: (g) => { const r = unitEconomics({ acquisitionCosts: add(...g.all('acquisitionCosts')), newCustomers: g.one('newCustomers'), revenuePerCustomer: g.one('revenuePerCustomer'), grossMargin: g.one('grossMargin'), churn: g.one('churn') }); return { cac: ['money', r.cac], contribution: ['money', r.contribution], paybackMonths: ['duration', r.paybackMonths], ltv: ['money', r.ltv], ltvToCac: ['multiple', r.ltvToCac] }; } },
  'company.assessment': { area: 'Startup financial assessment', question: 'revenue growth against the period before, and gross margin', days: null, needsPeriod: true,
    roles: { revenue: rule('revenue', ACTUAL, 'period'), previousRevenue: rule('revenue', ACTUAL, 'previous'), costOfRevenue: rule('costOfRevenue', ACTUAL, 'period') },
    run: (g) => { const r = assessment({ revenue: g.one('revenue'), previousRevenue: g.one('previousRevenue'), costOfRevenue: g.one('costOfRevenue') }); return { growth: ['share', r.growth], grossMargin: ['share', r.grossMargin] }; } },
  'round.valuation': { area: 'Valuation', question: 'post-money valuation, price per share, new shares and the share of the investor', days: 'same_day', needsPeriod: false,
    roles: { holding: rule('shares', ACTUAL, 'latest', many), pool: rule('optionPool', ACTUAL, 'latest', { optional: true }), preMoney: rule('preMoney', SIGNED), investment: rule('investment', SIGNED), poolTarget: rule('poolTarget', SIGNED, 'latest', { optional: true }), safeAmount: rule('safeAmount', SIGNED, 'latest', { many: true, optional: true }), safeCap: rule('safeCap', SIGNED, 'latest', { many: true, optional: true }) },
    run: (g) => { const r = round(g); return { postMoney: ['money', r.postMoney], price: ['price', r.price], newShares: ['shares', exact(r.newShares)], investorShare: ['share', r.parts['new investor']!] }; } },
  'round.cap_table': { area: 'Capitalization tables and dilution', question: 'what every holder and the pool own after the round', days: 'same_day', needsPeriod: false,
    roles: { holding: rule('shares', ACTUAL, 'latest', many), pool: rule('optionPool', ACTUAL, 'latest', { optional: true }), preMoney: rule('preMoney', SIGNED), investment: rule('investment', SIGNED), poolTarget: rule('poolTarget', SIGNED, 'latest', { optional: true }), safeAmount: rule('safeAmount', SIGNED, 'latest', { many: true, optional: true }), safeCap: rule('safeCap', SIGNED, 'latest', { many: true, optional: true }) },
    run: (g) => { const r = round(g); return Object.fromEntries(Object.entries(r.parts).map(([name, part]): [string, Out] => [`share of ${name}`, ['share', part]])); } },
  'scenario.financing': { area: 'Financing scenarios', question: 'the months of runway in the plan, without and with the planned round at its start', days: 'at_start', needsPeriod: true,
    roles: { cash: rule('cash', ACTUAL), costs: rule('operatingCosts', PLANNED, 'period', many), income: rule('operatingIncome', PLANNED, 'period', many), investment: rule('investment', PLANNED) },
    run: (g) => { const base = { costs: g.all('costs'), income: g.all('income'), months: g.months }, a = runway({ cash: g.one('cash'), ...base }), b = runway({ cash: add(g.one('cash'), g.one('investment')), ...base }); return { plannedBurn: ['money', a.netBurn], monthsWithout: ['months', a.months], monthsWith: ['months', b.months] }; } },
  'screen.mandate': { area: 'Investment screening', question: 'whether the ticket and the share fit the mandate of the fund', days: null, needsPeriod: false,
    roles: { preMoney: rule('preMoney', SIGNED), investment: rule('investment', SIGNED), smallestTicket: rule('smallestTicket', SIGNED), largestTicket: rule('largestTicket', SIGNED), smallestShare: rule('smallestShare', SIGNED) },
    run: (g) => { const i = g.one('investment'), all = add(g.one('preMoney'), i); return { ticketFits: ['yes_no', compare(i, g.one('smallestTicket')) >= 0 && compare(i, g.one('largestTicket')) <= 0], shareFits: ['yes_no', compare(div(i, all), g.one('smallestShare')) >= 0] }; } },
  'diligence.revenue': { area: 'Due diligence', question: 'how far the revenue that the company states differs from the booked revenue', days: null, needsPeriod: true,
    roles: { stated: rule('revenue', ['claim'], 'period'), booked: rule('revenue', ACTUAL, 'period') },
    run: (g) => { const s = g.one('stated'), b = g.one('booked'); return { difference: ['money', sub(s, b)], agrees: ['yes_no', same(s, b)] }; } },
} as const satisfies Record<string, Template>;
export type FinanceTemplateId = keyof typeof FINANCE_TEMPLATES;
export const templateOf = (id: string): Template => { const t = Object.hasOwn(FINANCE_TEMPLATES, id) ? (FINANCE_TEMPLATES as Record<string, Template>)[id] : undefined; if (!t) throw new AxalError('TEMPLATE_UNKNOWN', 'nobody defined this question'); return t; };

export type ResolveCode = 'INPUT_MISSING' | 'CONFLICT' | 'SOURCE_GAP' | 'CURRENCY_DIFFERS' | 'PERIOD_TOO_OLD' | 'PERIOD_WRONG' | 'STATE_WRONG' | 'DAYS_DIFFER' | 'TOTAL_DIFFERS' | 'HISTORY_LEFT_OUT' | 'PRECISION_LOST' | 'FIGURE_INVALID';
export class Stop extends Error { readonly code: ResolveCode; constructor(code: ResolveCode) { super(code); this.code = code; } }
const stop = (ok: boolean, code: ResolveCode): void => { if (!ok) throw new Stop(code); };
export type FinanceResult = {
  schemaVersion: 'axal.finance-result/2'; formulaVersion: typeof FINANCE_FORMULAS; template: string; currency: FinanceTask['currency']; state: 'calculated' | 'withheld'; code: ResolveCode | null;
  /** Rounded down: money to cents, prices to four digits, multiples to two, shares to basis points in percent, months and shares to whole numbers. */ values: Record<string, { kind: Kind; value: string }>;
  /** What the result rests on, the weakest first. `forecast` and `estimate` are never shown as history. */ basis: FinanceState[]; inputs: { role: string; source: string; revision: string; row: string; printed: string; state: FinanceState; item: string | null; period: Span }[];
  settlement: SettlementReceipt | null;
  taskDigest: Sha256Digest; tablesDigest: Sha256Digest; grants: 'nothing'; digest: Sha256Digest;
};
const DIGITS = { money: 2, price: 4, multiple: 2, duration: 2, share: 2, points: 0, months: 0, shares: 0 } as const;
export const print = ([kind, v]: Out): { kind: Kind; value: string } => ({ kind, value: typeof v === 'boolean' ? (v ? 'yes' : 'no') : kind === 'yes_no' ? '' : show(kind === 'share' ? exact(v.n * 100n, v.d) : v, DIGITS[kind]) });
const WEAK: readonly FinanceState[] = ['claim', 'forecast', 'estimate', 'committed', 'actual'];

type Hit = { table: FinanceTable; row: FinanceRow };
const equal = (a: Span, b: Span): boolean => a.from === b.from && a.to === b.to;
/** The periods that fit a role. Null for `latest`. */
export function spansOf(r: Rule, task: FinanceTask): Span[] | null { return r.when === 'latest' ? null : r.when === 'period' ? [task.period!] : r.when === 'previous' ? [previous(task.period!)!] : steps(task.period!, task.step!)!; }
/** The only day that a balance may have, or null when the newest one counts. */
export const dayOf = (r: Rule, task: FinanceTask): string | null => { const { days } = templateOf(task.template); return r.when !== 'latest' || MEASURES[r.measure][0] !== 'stock' ? null : r.balanceDay === 'end' || days === 'at_end' ? task.period!.to : r.balanceDay === 'start' || days === 'at_start' ? dayBefore(task.period!.from) : null; };
/** Does a row belong to the time that a role is about? */
export const fitsTime = (r: Rule, task: FinanceTask, p: Span): boolean => { const spans = spansOf(r, task), day = dayOf(r, task); return spans ? spans.some((s) => equal(s, p)) : day ? p.to === day : p.to <= task.asOf; };
export const rolesOf = (id: string): Record<string, Rule> => templateOf(id).roles;
function assertTask(task: FinanceTask, t: Template): void {
  const roles = Object.values(t.roles), wrong = (why: string): never => { throw new AxalError('REGISTER_INVALID', why); };
  if(task.template==='fund.yearly_return'&&task.step==='month') wrong('yearly return supports years or quarters');
  if(task.template.startsWith('cash.bridge.') && task.step!=='month') wrong('cash bridges require monthly steps');
  if (t.needsPeriod !== (task.period !== null) || roles.some((r) => r.when === 'steps') !== (task.step !== null)) wrong('the question needs another period or step');
  if (task.period && task.period.to > task.asOf && roles.some((r) => r.when !== 'latest' && !r.states.includes('forecast'))) wrong('nobody knew the whole period on the day of the question');
  if (task.period && (wholeMonths(task.period) === null || (task.step && !steps(task.period, task.step)))) wrong('the period has to consist of whole months, quarters or years');
}

/** Chooses the rows of one role, or says why nobody can. */
function pick(role: string, r: Rule, task: FinanceTask, tables: readonly FinanceTable[], now: string, only: string | null): Picked[] {
  const rows = (list: readonly FinanceTable[]): Hit[] => list.flatMap((table) => table.rows.filter((row) => row.measure === r.measure && (row.entity ?? table.entity) === task.entity && (only === null || row.contract === only)).map((row) => ({ table, row })));
  const good = tables.filter((t) => unusable(t, now) === null), spans = spansOf(r, task), about = rows(good), fits = (h: Hit): boolean => fitsTime(r, task, h.row.period);
  // Where one number is needed, a part of it is not that number. Where parts are needed, their sum is not one.
  const usable = (h: Hit): boolean => (r.many ? !h.row.total : h.row.item === null);
  const rightState = about.filter((h) => r.states.includes(h.row.state)), timely = rightState.filter(fits), parts = timely.filter(usable);
  const hidden = rows(tables.filter((t) => !good.includes(t) && !good.some((g) => g.sourceId === t.supersededBy))).filter((h) => r.states.includes(h.row.state) && fits(h) && usable(h));
  if (!parts.length) {
    // The nearest reason, so that somebody can look for the right number.
    if (hidden.length) throw new Stop('SOURCE_GAP');
    if (r.optional && !about.some(fits)) return [];
    throw new Stop(about.some((h) => fits(h) && !r.states.includes(h.row.state)) ? 'STATE_WRONG' : timely.length ? 'INPUT_MISSING' : rightState.length ? (dayOf(r, task) ? 'DAYS_DIFFER' : 'PERIOD_WRONG') : 'INPUT_MISSING');
  }
  // One group for each company, holder or step. In a group the highest source authority counts, then the newest admissible day within that tier.
  const group = (h: Hit): string => (r.many ? h.row.item ?? '' : '') + (SAFE.includes(r.measure) ? `\n${h.row.contract}` : '') + (r.when === 'steps' ? `\n${h.row.period.from}` : ''), groups = new Map<string, Hit[]>();
  for (const h of parts) groups.set(group(h), [...(groups.get(group(h)) ?? []), h]);
  if (r.when === 'steps') stop(r.many ? new Set(parts.map(h=>h.row.period.from)).size === spans!.length : groups.size === spans!.length, 'INPUT_MISSING');
  if (r.many) {
    if(r.when==='steps') for(const span of spans!) {
      const periodItems=new Set(parts.filter(h=>h.row.period.from===span.from).map(h=>h.row.item??''));
      stop(!periodItems.has('')||periodItems.size===1,'CONFLICT');
    } else stop(!groups.has('') || groups.size === 1, 'CONFLICT');
  }
  const chosen = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, list]): Picked => {
    const top = Math.max(...list.map(h=>h.table.precedence)), authoritative=list.filter(h=>h.table.precedence===top), newest=authoritative.map(h=>h.row.period.to).sort().at(-1)!, best=authoritative.filter(h=>h.row.period.to===newest).sort((a,b)=>a.table.ref<b.table.ref?-1:a.table.ref>b.table.ref?1:0),first=best[0]!;
    stop(best.every((h) => h.row.unit !== 'money' || h.table.currency === task.currency), 'CURRENCY_DIFFERS');
    stop(best.every((h) => h.row.contract === first.row.contract), 'CONFLICT');
    stop(best.every((h) => same(worth(h.table, h.row), worth(first.table, first.row))), 'CONFLICT');
    // The same row twice in one table would count twice for somebody who adds by hand. It is a fault of the table.
    stop(new Set(best.map((h) => h.table.ref)).size === best.length, 'CONFLICT');
    if (!spans && MEASURES[r.measure][0] === 'stock') stop(daysBetween(newest, task.asOf) <= task.maxAgeDays, 'PERIOD_TOO_OLD');
    // A number that was withdrawn is not a number that never existed.
    stop(!hidden.some((h) => group(h) === key && h.row.period.to > newest), 'SOURCE_GAP');
    return { role, table: first.table, row: first.row, value: worth(first.table, first.row), alike: best.map((h) => `${h.table.ref} ${h.row.row}`) };
  });
  stop(!hidden.some((h) => !groups.has(group(h))), 'SOURCE_GAP');
  if (r.many) {
    // Parts of different days do not add up. A stated sum has to be the sum of the parts.
    if (!spans && MEASURES[r.measure][0] === 'stock') stop(new Set(chosen.map((c) => c.row.period.to)).size === 1, 'DAYS_DIFFER');
    // A sum in a weaker source than the parts does not count, as everywhere else.
    const periods = r.when==='steps' ? spans! : [null];
    for(const period of periods) {
      const members=period?chosen.filter(c=>c.row.period.from===period.from):chosen;
      const all=add(...members.map(c=>c.value)),weakest=Math.min(...members.map(c=>c.table.precedence));
      for(const h of timely.filter(x=>x.row.total&&x.table.precedence>=weakest&&(period?x.row.period.from===period.from&&x.row.period.to===period.to:x.row.period.to===chosen[0]!.row.period.to))) stop(h.row.unit!=='money'||h.table.currency===task.currency?same(worth(h.table,h.row),all):false,'TOTAL_DIFFERS');
    }
  }
  return chosen;
}
/** The newest signed round. All its terms come from it, and a newer one without a valuation is not skipped. */
function roundOf(r: Rule, task: FinanceTask, tables: readonly FinanceTable[], now: string): string | null {
  const found = pick('preMoney', r, task, tables, now, null)[0]!.row, signed = tables.filter((t) => unusable(t, now) === null).flatMap((t) => t.rows.filter((x) => ROUND.includes(x.measure) && x.state === 'committed' && (x.entity ?? t.entity) === task.entity && x.period.to <= task.asOf));
  const valued = new Set(signed.filter((x) => x.measure === 'preMoney').map((x) => x.contract));
  stop(!signed.some((x) => !valued.has(x.contract) && x.period.to >= found.period.to), 'INPUT_MISSING');
  return found.contract;
}
/** Money that moved, or value that was there, before the period of a return. Without it the return would be of another investment. */
const hasHistory = (task: FinanceTask, tables: readonly FinanceTable[], now: string): boolean => tables.filter((t) => unusable(t, now) !== 'SOURCE_SUPERSEDED').some((t) => t.rows.some((x) => ['capitalCall', 'distribution', 'netAssetValue', 'paidInCapital', 'distributedCapital'].includes(x.measure) && (x.state === 'actual' || x.state === 'estimate') && (x.entity ?? t.entity) === task.entity && x.period.from < task.period!.from && worth(t, x).n !== 0n));
/** Calculates with given rows and checks none of them. Only for showing what an unchecked choice leads to. */
function givenOf(task: FinanceTask, picked: readonly Picked[]): Given {
  const of = (id: string): Picked[] => picked.filter((p) => p.role === id).sort((a, b) => (a.row.period.from < b.row.period.from ? -1 : a.row.period.from > b.row.period.from ? 1 : 0)), one = (id: string): Exact => { const v = of(id)[0]; if (!v) throw new Stop('INPUT_MISSING'); return v.value; };
  const g: Given = { one, all: (id) => of(id).map((p) => p.value), named: (id) => Object.fromEntries(of(id).map((p) => [p.row.item ?? 'unnamed', p.value])), safes: () => safesOf(of('safeAmount'), of('safeCap')), has: (id) => of(id).length > 0, months: task.period ? wholeMonths(task.period)! : 0 };
  return g;
}
export function calculate(task: FinanceTask, picked: readonly Picked[]): FinanceResult['values'] {
  return Object.fromEntries(Object.entries(templateOf(task.template).run(givenOf(task,picked), task)).map(([k,v])=>[k,print(v)]));
}
export function resolve(task: FinanceTask, tables: readonly FinanceTable[], now: string): FinanceResult & { picked: Picked[] } {
  assertRegister(task, tables, now);
  const t = templateOf(task.template); assertTask(task, t);
  const end = (x: Pick<FinanceResult, 'state' | 'code' | 'values'>, picked: Picked[]): FinanceResult & { picked: Picked[] } => {
    const states = new Set(picked.map((p) => p.row.state));
    const body = {
      schemaVersion: 'axal.finance-result/2' as const, formulaVersion: FINANCE_FORMULAS as typeof FINANCE_FORMULAS, template: task.template, currency: task.currency, ...x, basis: WEAK.filter((s) => states.has(s)),
      settlement: x.state === 'calculated' && (task.template === 'round.valuation' || task.template === 'round.cap_table') ? settlementReceipt(round(givenOf(task,picked))) : null,
      inputs: picked.map((p) => ({ role: p.role, source: p.table.ref, revision: p.table.revision, row: p.row.row, printed: p.row.value, state: p.row.state, item: p.row.item, period: p.row.period })), taskDigest: digestOf(task), tablesDigest: digestOf(tables), grants: 'nothing' as const,
    };
    return { ...body, digest: digestOf(body), picked };
  };
  try {
    const deal = t.roles.preMoney ? roundOf(t.roles.preMoney, task, tables, now) : null;
    const picked = Object.entries(t.roles).flatMap(([id, r]) => pick(id, r, task, tables, now, ROUND.includes(r.measure) ? deal : null));
    if (task.template === 'fund.yearly_return') stop(!hasHistory(task, tables, now), 'HISTORY_LEFT_OUT');
    const stocks = [...new Set(picked.filter((p) => MEASURES[p.row.measure][0] === 'stock').map((p) => p.row.period.to))];
    if (t.days === 'same_day') stop(stocks.length === 1, 'DAYS_DIFFER');
    return end({ state: 'calculated', code: null, values: calculate(task, picked) }, picked);
  } catch (e) {
    if (e instanceof Stop) return end({ state: 'withheld', code: e.code, values: {} }, []);
    if (e instanceof AxalError && e.code === 'FIGURE_INVALID') return end({ state: 'withheld', code: 'FIGURE_INVALID', values: {} }, []);
    throw e;
  }
}
