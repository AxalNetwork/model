/**
 * Tables of venture finance as the owner of the sources registers them (#220). The words of a table are for a model. What a row means,
 * its measure, state, entity and period, comes from the register and never from a model. A wrong register is an error, not an answer.
 */
import { AxalError, compileSchema, digestOf, isUtc, type Sha256Digest } from '#shared';
import type { Money, Span } from '../specialty/index.ts';
import { compare, exact, mul, readExact, ZERO, type Exact } from './exact.ts';

/** `stock`: true on one day. `flow`: adds up over a period. `term`: a rule or a price that holds from a day on. */
export const MEASURES = {
  committedCapital: ['term', 'money'], paidInCapital: ['stock', 'money'], distributedCapital: ['stock', 'money'], netAssetValue: ['stock', 'money'], capitalCall: ['flow', 'money'], distribution: ['flow', 'money'],
  deployedCapital: ['stock', 'money'], realizedProceeds: ['stock', 'money'], unrealizedValue: ['stock', 'money'], holdingLimit: ['term', 'share'],
  fundingInflow: ['flow','money'], cash: ['stock', 'money'], operatingCosts: ['flow', 'money'], operatingIncome: ['flow', 'money'], revenue: ['flow', 'money'], costOfRevenue: ['flow', 'money'], acquisitionCosts: ['flow', 'money'], newCustomers: ['flow', 'count'],
  revenuePerCustomer: ['flow', 'money'], grossMargin: ['flow', 'share'], monthlyChurn: ['flow', 'share'],
  shares: ['stock', 'count'], optionPool: ['stock', 'count'], poolTarget: ['term', 'share'], preMoney: ['term', 'money'], investment: ['term', 'money'], safeAmount: ['term', 'money'], safeCap: ['term', 'money'],
  smallestTicket: ['term', 'money'], largestTicket: ['term', 'money'], smallestShare: ['term', 'share'],
} as const satisfies Record<string, readonly ['stock' | 'flow' | 'term', 'money' | 'count' | 'share']>;
export type FinanceMeasure = keyof typeof MEASURES;
/** One round, and one SAFE, is one contract. Its terms belong together and never mix with those of another. */
export const ROUND: readonly FinanceMeasure[] = ['preMoney', 'investment', 'poolTarget'];
export const SAFE: readonly FinanceMeasure[] = ['safeAmount', 'safeCap'];
/** `actual`: booked. `committed`: signed. `estimate`: somebody's valuation, no money. `forecast`: a plan. `claim`: said and not shown. */
export type FinanceState = 'actual' | 'committed' | 'estimate' | 'forecast' | 'claim';
const CAN_SHOW = { ledger: ['actual', 'estimate'], contract: ['committed'], plan: ['forecast'], statement: ['claim'] } as const satisfies Record<string, readonly FinanceState[]>;
export type FinanceRow = {
  row: string; /** What the table prints. A model sees this and the value. */ label: string; value: string; unit: 'money' | 'count' | 'percent' | 'bp';
  measure: FinanceMeasure; state: FinanceState; /** Null: the entity of the table. */ entity: string | null; /** A company, holder or investor. */ item: string | null; /** The round or the SAFE that a signed term belongs to. A holder can have several SAFEs. */ contract: string | null; period: Span; /** A sum of other rows. */ total: boolean;
};
export type FinanceTable = {
  ref: string; sourceId: string; revision: string; title: string; kind: keyof typeof CAN_SHOW; entity: string; /** The day that it describes. */ asOf: string; currency: Money; scale: 1 | 1000 | 1000000;
  /** The source that replaces it. A later date alone replaces nothing. */ supersededBy: string | null; /** Of two sources that differ, the higher one holds. Equal: nobody decides. */ precedence: number;
  rights: { state: 'current' | 'withdrawn'; expiresAt: string }; rows: FinanceRow[]; digest: Sha256Digest;
};
/** Written by whoever asks, before a model sees anything. It has no answer in it. */
export type FinanceTask<T extends string = string> = { template: T; entity: string; asOf: string; period: Span | null; step: 'month' | 'quarter' | 'year' | null; currency: Money; /** How old a value may be. */ maxAgeDays: number };

const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties }), orNull = (s: object): object => ({ anyOf: [{ type: 'null' }, s] });
const line = { type: 'string', minLength: 1, maxLength: 120, pattern: '^\\S(?:[^\\r\\n]*\\S)?$' }, day = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, span = closed({ from: day, to: day }), currency = { enum: ['EUR', 'USD', 'GBP', 'CHF'] };
const tableIssues = compileSchema({ type: 'array', minItems: 1, maxItems: 40, items: closed({
  ref: { type: 'string', pattern: '^T[1-9][0-9]?$' }, sourceId: line, revision: line, title: line, kind: { enum: Object.keys(CAN_SHOW) }, entity: line, asOf: day, currency, scale: { enum: [1, 1000, 1_000_000] }, supersededBy: orNull(line), precedence: { type: 'integer', minimum: 0, maximum: 100 },
  rights: closed({ state: { enum: ['current', 'withdrawn'] }, expiresAt: { type: 'string', maxLength: 40 } }), digest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
  rows: { type: 'array', minItems: 1, maxItems: 200, items: closed({
    row: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' }, label: line, value: { type: 'string', minLength: 1, maxLength: 24 }, unit: { enum: ['money', 'count', 'percent', 'bp'] }, measure: { enum: Object.keys(MEASURES) }, state: { enum: ['actual', 'committed', 'estimate', 'forecast', 'claim'] },
    entity: orNull(line), item: orNull(line), contract: orNull(line), period: span, total: { type: 'boolean' },
  }) },
}) });
const taskIssues = compileSchema(closed({ template: line, entity: line, asOf: day, period: orNull(span), step: { enum: [null, 'month', 'quarter', 'year'] }, currency, maxAgeDays: { type: 'integer', minimum: 0, maximum: 3660 } }));

export const tableDigest = ({ digest: _, ...rest }: Omit<FinanceTable, 'digest'> & { digest?: unknown }): Sha256Digest => digestOf(rest);
const isDay = (d: string): boolean => isUtc(`${d}T00:00:00.000Z`) && new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d);
const ordered = (s: Span): boolean => isDay(s.from) && isDay(s.to) && s.from <= s.to;
export const daysBetween = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 86_400_000;
export const dayAfter = (d: string): string => new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10);
/** Whole calendar months of a period. Null when it starts or ends inside a month. */
export function wholeMonths(s: Span): number | null {
  if (!s.from.endsWith('-01') || !dayAfter(s.to).endsWith('-01')) return null;
  const n = (d: string): number => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
  return n(s.to) - n(s.from) + 1;
}
/** The first day of the month that lies `by` months later. */
const shift = (first: string, by: number): string => { const n = Number(first.slice(0, 4)) * 12 + Number(first.slice(5, 7)) - 1 + by; return `${String(Math.floor(n / 12)).padStart(4, '0')}-${String((n % 12) + 1).padStart(2, '0')}-01`; };
export const dayBefore = (d: string): string => new Date(Date.parse(d) - 86_400_000).toISOString().slice(0, 10);
/** The period of the same length just before. */
export const previous = (s: Span): Span | null => { const m = wholeMonths(s); return m === null ? null : { from: shift(s.from, -m), to: dayBefore(s.from) }; };
/** The quarters or years of a period. Null when it does not consist of whole ones. */
export function steps(s: Span, step: 'month' | 'quarter' | 'year'): Span[] | null {
  const size = step === 'month' ? 1 : step === 'quarter' ? 3 : 12, m = wholeMonths(s);
  if (m === null || m % size !== 0 || (Number(s.from.slice(5, 7)) - 1) % size !== 0) return null;
  return Array.from({ length: m / size }, (_, i) => ({ from: shift(s.from, i * size), to: dayBefore(shift(s.from, (i + 1) * size)) }));
}

const bad = (why: string): never => { throw new AxalError('REGISTER_INVALID', why); };
export function assertRegister(task: FinanceTask, tables: readonly FinanceTable[], now: string): void {
  if (taskIssues(task).length || !isDay(task.asOf) || (task.period && !ordered(task.period)) || !isUtc(now)) bad('the task has a wrong form');
  const today = now.slice(0, 10); if (task.asOf > today) bad('the question is about a day that has not come');
  if (tableIssues(tables).length) bad('a table has a wrong form');
  if (new Set(tables.map((t) => t.ref)).size !== tables.length || new Set(tables.map((t) => t.sourceId)).size !== tables.length) bad('a source is listed twice');
  for (const t of tables) {
    if (!isDay(t.asOf) || !isUtc(t.rights.expiresAt) || t.supersededBy === t.sourceId) bad(`${t.ref} has a wrong day, wrong rights or replaces itself`);
    if (t.kind !== 'plan' && t.asOf > today) bad(`${t.ref} shows what has not happened yet`);
    if (new Set(t.rows.map((r) => r.row)).size !== t.rows.length) bad(`${t.ref} has a row twice`);
    for (const r of t.rows) {
      const [form, unit] = MEASURES[r.measure], v = readExact(r.value), at = `${t.ref} row ${r.row}`;
      if (!v || (unit === 'share' ? r.unit !== 'percent' && r.unit !== 'bp' : r.unit !== unit)) bad(`${at} has an unclear number or a unit that its measure cannot have`);
      if (!(CAN_SHOW[t.kind] as readonly string[]).includes(r.state)) bad(`${at} says more than its kind of source can show`);
      if (!ordered(r.period) || (form !== 'flow' && r.period.from !== r.period.to)) bad(`${at} has a period that its measure cannot have`);
      // Nobody can have booked something after the day of the table.
      if (r.state !== 'forecast' && form !== 'term' && r.period.to > t.asOf) bad(`${at} is later than its table`);
      const terms = ROUND.includes(r.measure) || SAFE.includes(r.measure);
      if (terms ? r.state === 'committed' && r.contract === null : r.contract !== null) bad(`${at} has to name its contract, or cannot have one`);
      if (SAFE.includes(r.measure) && r.item === null) bad(`${at} is a SAFE of nobody`);
      if (r.total && r.item !== null) bad(`${at} is a sum and a part at once`);
    }
  }
}
/** Money in single units, shares as a part of one, counts as they are. */
export function worth(t: FinanceTable, r: FinanceRow): Exact {
  const v = readExact(r.value) ?? ZERO;
  return r.unit === 'money' ? mul(v, exact(t.scale)) : r.unit === 'percent' ? mul(v, exact(1, 100)) : r.unit === 'bp' ? mul(v, exact(1, 10_000)) : v;
}
export type Unusable = 'SOURCE_CHANGED' | 'SOURCE_WITHDRAWN' | 'SOURCE_EXPIRED' | 'SOURCE_SUPERSEDED';
export const unusable = (t: FinanceTable, now: string): Unusable | null => (tableDigest(t) !== t.digest ? 'SOURCE_CHANGED' : t.rights.state !== 'current' ? 'SOURCE_WITHDRAWN' : t.rights.expiresAt <= now ? 'SOURCE_EXPIRED' : t.supersededBy !== null ? 'SOURCE_SUPERSEDED' : null);
export const same = (a: Exact, b: Exact): boolean => compare(a, b) === 0;
