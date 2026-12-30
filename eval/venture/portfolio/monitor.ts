import { isDeepStrictEqual } from 'node:util';
import { compare, draftIssues, holdingIssues, isDay, policy, readingIssues, requestIssues, resolutionIssues, shiftMonth, snapshotIssues } from './contract.ts';
import type { Holding, Metric, PortfolioPort, Request, Snapshot } from './contract.ts';
import { assess, detectors } from './detectors.ts';
import type { Assessment, Detector } from './detectors.ts';
import { snapshotSeries } from './snapshot.ts';
import type { Evidence, Point } from './snapshot.ts';

export type Signal = { metric: Metric; kind: 'deviation' | 'data-quality'; reason: string; evidence: Evidence[] };
export type Draft = { policyVersion: typeof policy.version; holdingId: string; period: string; detector: Detector;
  status: 'needs-human-review'; signals: Signal[]; hypotheses: string[]; evidenceNeeded: string[] };
export type MetricSnapshot = { metric: Metric; current: Point; previous: Point; periodChange: number | null;
  assessments: Record<Detector, Assessment> };
export type PortfolioResult = { status: 'evaluated'; asOf: string; period: string; policyVersion: typeof policy.version;
  holdings: { holdingId: string; metrics: MetricSnapshot[] }[]; drafts: Draft[] }
  | { status: 'invalid' | 'denied' | 'absent' | 'unknown' | 'error' };

function activeHolding(h: Holding, asOf: string) {
  return isDay(h.startsOn) && h.startsOn <= asOf && (h.endsOn === null || (isDay(h.endsOn) && asOf < h.endsOn));
}

function draftFor(detector: Detector, metrics: MetricSnapshot[], holdingId: string, period: string): Draft | null {
  const signals: Signal[] = [];
  const hypotheses = new Set<string>();
  const evidenceNeeded = new Set<string>();
  for (const { metric, current, assessments } of metrics) {
    const result = assessments[detector];
    if (result.status === 'deviation') {
      signals.push({ metric, kind: 'deviation', reason: 'below-comparison-bound', evidence: result.evidence });
      hypotheses.add('operating-change'); hypotheses.add('seasonality'); hypotheses.add('changed-definition');
      evidenceNeeded.add('review-operating-context'); evidenceNeeded.add('verify-units');
    }
    if (current.state === 'available' || current.state === 'pending' || current.state === 'outside-window') continue;
    signals.push({ metric, kind: 'data-quality', reason: current.state, evidence: current.evidence });
    hypotheses.add('reporting-delay'); hypotheses.add('changed-definition');
    if (current.state === 'conflicting') evidenceNeeded.add('reconcile-sources');
    if (current.state === 'non-comparable') evidenceNeeded.add('verify-units');
    evidenceNeeded.add('confirm-report');
  }
  if (!signals.length) return null;
  return { policyVersion: policy.version, holdingId, period, detector, status: 'needs-human-review', signals,
    hypotheses: [...hypotheses], evidenceNeeded: [...evidenceNeeded] };
}

const covers = (holding: Holding, period: string) => holding.startsOn <= `${period}-01`;

export async function monitorPortfolio(input: unknown, port: PortfolioPort): Promise<PortfolioResult> {
  if (requestIssues(input).length) return { status: 'invalid' };
  const request = structuredClone(input) as Request;
  if (!isDay(request.asOf) || request.asOf < `${shiftMonth(request.period, 1)}-01`) return { status: 'invalid' };
  let snapshot: Snapshot;
  try { snapshot = await port.read(structuredClone(request)); } catch { return { status: 'error' }; }
  if (snapshotIssues(snapshot).length) return { status: 'error' };
  if (snapshot.status !== 'served') return { status: snapshot.status };
  if (!isDeepStrictEqual(snapshot.request, request)) return { status: 'denied' };
  const inScope = (row: Pick<Request, 'tenantId' | 'portfolioId'>) => row.tenantId === request.tenantId && row.portfolioId === request.portfolioId;
  const scoped = snapshot.holdings.filter(inScope);
  const denied = new Set(scoped.filter(h => h.access !== 'allowed').map(h => h.id));
  const holdings = new Map<string, Holding>();
  for (const holding of scoped) {
    if (denied.has(holding.id)) continue;
    if (holdingIssues(holding).length) return { status: 'error' };
    const prior = holdings.get(holding.id);
    if (prior && !isDeepStrictEqual(prior, holding)) return { status: 'error' };
    holdings.set(holding.id, holding);
  }
  for (const [id, holding] of holdings) if (!activeHolding(holding, request.asOf)) holdings.delete(id);
  const authorised = (row: { holdingId: string; source?: { id: string } }) => Boolean(row.source && holdings.get(row.holdingId)?.sourceIds.includes(row.source.id));
  const readings = snapshot.readings.filter(r => inScope(r) && authorised(r) && r.knownOn <= request.asOf && r.period <= request.period);
  const resolutions = snapshot.resolutions.filter(r => inScope(r) && authorised(r) && r.knownOn <= request.asOf && r.period === request.period);
  if (readings.some(r => readingIssues(r).length || !isDay(r.knownOn) || r.knownOn < `${shiftMonth(r.period, 1)}-01`)
    || resolutions.some(r => resolutionIssues(r).length || !isDay(r.knownOn) || r.knownOn < `${shiftMonth(r.period, 1)}-01`)) return { status: 'error' };
  const results: Extract<PortfolioResult, { status: 'evaluated' }>['holdings'] = [];
  const drafts: Draft[] = [];
  for (const holding of [...holdings.values()].sort((a, b) => compare(a.id, b.id))) {
    const rows = readings.filter(r => r.holdingId === holding.id && covers(holding, r.period));
    const metrics = [...holding.metrics].sort(compare).map((metric): MetricSnapshot => {
      const series = snapshotSeries(holding, metric, request, rows);
      const current = series.get(request.period)!;
      const previous = series.get(shiftMonth(request.period, -1))!;
      const periodChange = current.state === 'available' && previous.state === 'available' && current.unit === previous.unit
        ? current.value - previous.value : null;
      return { metric, current, previous, periodChange, assessments: { threshold: assess('threshold', metric, current, series),
        historical: assess('historical', metric, current, series), seasonal: assess('seasonal', metric, current, series) } };
    });
    results.push({ holdingId: holding.id, metrics });
    const unresolved = metrics.filter(m => !resolutions.some(r => r.holdingId === holding.id && r.metrics.includes(m.metric)
      && m.current.evidence.every(e => e.knownOn <= r.knownOn)));
    for (const detector of detectors) {
      const draft = draftFor(detector, unresolved, holding.id, request.period);
      if (!draft) continue;
      if (draftIssues(draft).length) return { status: 'error' };
      drafts.push(draft);
    }
  }
  try {
    if (await port.confirm(structuredClone(request), snapshot.epoch) !== true) return { status: 'denied' };
  } catch { return { status: 'error' }; }
  return { status: 'evaluated', asOf: request.asOf, period: request.period, policyVersion: policy.version, holdings: results, drafts };
}
