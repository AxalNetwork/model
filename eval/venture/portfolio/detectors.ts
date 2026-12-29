import { policy, shiftMonth } from './contract.ts';
import type { Metric } from './contract.ts';
import type { Available, Evidence, Point } from './snapshot.ts';

export const detectors = ['threshold', 'historical', 'seasonal'] as const;
export type Detector = typeof detectors[number];
export type Assessment = { status: 'abstain'; reason: string } | { status: 'deviation' | 'within-band'; baseline: number;
  delta: number; lowerBound: number; evidence: Evidence[]; method: Detector };

const fixedFloors: Record<string, number> = { 'USD-minor': 100_000, 'CAD-minor': 120_000, 'EUR-minor': 90_000, ratio: 0.7 };

function median(values: readonly number[]) {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2;
}

function materiality(metric: Metric, baseline: number) {
  return metric === 'retention' ? 0.1 : Math.max(10_000, Math.abs(baseline) * 0.2);
}

export function assess(method: Detector, metric: Metric, current: Point, series: Map<string, Point>): Assessment {
  if (current.state !== 'available') return { status: 'abstain', reason: current.state };
  const comparable = (months: number) => {
    const sample = series.get(shiftMonth(current.period, -months));
    return sample?.state === 'available' && sample.unit === current.unit ? sample : undefined;
  };
  const result = (baseline: number, lowerBound: number, evidence: Evidence[]): Assessment => ({
    status: current.value < lowerBound ? 'deviation' : 'within-band', baseline, delta: current.value - baseline, lowerBound, method,
    evidence: [...current.evidence, ...evidence],
  });
  if (method === 'threshold') {
    const floor = fixedFloors[current.unit];
    return floor === undefined ? { status: 'abstain', reason: 'threshold-unavailable' } : result(floor, floor, []);
  }
  if (method === 'historical') {
    const previous = Array.from({ length: policy.baselineMonths }, (_, i) => comparable(i + 1));
    if (!previous.every((p): p is Available => Boolean(p))) return { status: 'abstain', reason: 'history-incomplete' };
    const baseline = median(previous.map(p => p.value));
    return result(baseline, Math.max(0, baseline - materiality(metric, baseline)), previous.flatMap(p => p.evidence));
  }
  const anchor = comparable(policy.seasonMonths);
  const history: { residual: number; evidence: Evidence[] }[] = [];
  for (let offset = 1; offset <= policy.residualMonths; offset++) {
    const recent = comparable(offset);
    const earlier = comparable(offset + policy.seasonMonths);
    if (!recent || !earlier) return { status: 'abstain', reason: 'seasonal-history-incomplete' };
    history.push({ residual: recent.value - earlier.value, evidence: [...recent.evidence, ...earlier.evidence] });
  }
  if (!anchor) return { status: 'abstain', reason: 'seasonal-history-incomplete' };
  const typical = median(history.map(p => p.residual));
  const mad = median(history.map(p => Math.abs(p.residual - typical)));
  const baseline = anchor.value + typical;
  const margin = Math.max(3 * 1.4826 * mad, materiality(metric, baseline));
  return result(baseline, Math.max(0, baseline - margin), [...anchor.evidence, ...history.flatMap(p => p.evidence)]);
}
