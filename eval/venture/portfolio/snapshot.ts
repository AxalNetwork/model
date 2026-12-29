import { isDeepStrictEqual } from 'node:util';
import { compare, deadline, shiftMonth } from './contract.ts';
import type { Holding, Metric, Observation, Request, Source } from './contract.ts';

export type Evidence = { period: string; knownOn: string; source: Source };
export type Point = { period: string; state: 'available'; value: number; unit: string; firstReportedOn: string; reportedLate: boolean; evidence: Evidence[] }
  | { period: string; state: 'outside-window' | 'pending' | 'late' | 'unreadable' | 'stale' | 'withdrawn' | 'conflicting' | 'non-comparable'; evidence: Evidence[] };
export type Available = Extract<Point, { state: 'available' }>;

function prospectiveHead(rows: Observation[]): Observation | undefined {
  const unique = new Map<string, Observation>();
  for (const row of rows) {
    const prior = unique.get(row.id);
    if (prior && !isDeepStrictEqual(prior, row)) return undefined;
    unique.set(row.id, row);
  }
  const roots = [...unique.values()].filter(r => r.replaces === null);
  if (roots.length !== 1) return undefined;
  const next = new Map<string, Observation>();
  for (const row of unique.values()) {
    if (row.replaces === null) continue;
    const predecessor = unique.get(row.replaces);
    if (!predecessor || predecessor.knownOn > row.knownOn || next.has(row.replaces)) return undefined;
    next.set(row.replaces, row);
  }
  let head = roots[0]!;
  let length = 1;
  for (let successor = next.get(head.id); successor; successor = next.get(head.id)) {
    head = successor;
    length++;
  }
  return length === unique.size ? head : undefined;
}

const reference = ({ period, knownOn, source: { id, revision } }: Observation): Evidence => ({ period, knownOn, source: { id, revision } });

function point(holding: Holding, metric: Metric, period: string, rows: Observation[], asOf: string): Point {
  const empty = (state: Exclude<Point['state'], 'available'>): Point => ({ period, state, evidence: [] });
  if (holding.startsOn > `${period}-01`) return empty('outside-window');
  if (!rows.length) return empty(asOf >= deadline(period) ? 'late' : 'pending');
  const streams = new Map<string, Observation[]>();
  for (const row of rows) {
    const group = streams.get(row.source.id) ?? [];
    group.push(row);
    streams.set(row.source.id, group);
  }
  const heads = [...streams.values()].map(prospectiveHead);
  // A withdrawn statement supplies neither a measurement nor a citation.
  const live = heads.filter((row): row is Observation => Boolean(row) && row?.reading.kind !== 'withdrawn')
    .sort((a, b) => compare(a.source.id, b.source.id));
  const evidence = live.map(reference);
  const unavailable = (state: Exclude<Point['state'], 'available'>): Point => ({ period, state, evidence });
  if (heads.some(row => row === undefined)) return unavailable('conflicting');
  const first = live[0]?.reading;
  if (!first) return empty('withdrawn');
  if (live.some(row => row.reading.kind === 'unreadable')) return unavailable('unreadable');
  if (live.some(row => row.reading.kind === 'stale')) return unavailable('stale');
  if (live.some(row => !isDeepStrictEqual(row.reading, first))) return unavailable('conflicting');
  const activeSources = new Set(live.map(row => row.source.id));
  const firstReportedOn = rows.filter(row => activeSources.has(row.source.id) && row.reading.kind === first.kind)
    .map(row => row.knownOn).sort(compare)[0]!;
  const receipt = { firstReportedOn, reportedLate: firstReportedOn >= deadline(period) };
  if (first.kind === 'amount' && metric === 'revenue' && first.currency === holding.currency) {
    return { period, state: 'available', value: first.minorUnits, unit: `${first.currency}-minor`, ...receipt, evidence };
  }
  if (first.kind === 'ratio' && metric === 'retention' && first.denominator > 0 && first.numerator <= first.denominator) {
    return { period, state: 'available', value: first.numerator / first.denominator, unit: 'ratio', ...receipt, evidence };
  }
  return unavailable('non-comparable');
}

export function snapshotSeries(holding: Holding, metric: Metric, query: Request, rows: Observation[]): Map<string, Point> {
  const periods = new Map<string, Observation[]>();
  for (const row of rows) {
    if (row.metric !== metric || row.period > query.period || row.knownOn > query.asOf) continue;
    const list = periods.get(row.period) ?? [];
    list.push(row);
    periods.set(row.period, list);
  }
  // The longest comparator needs six earlier seasonal residuals plus their prior-year anchors.
  return new Map(Array.from({ length: 19 }, (_, i) => {
    const period = shiftMonth(query.period, -i);
    return [period, point(holding, metric, period, periods.get(period) ?? [], query.asOf)];
  }));
}
