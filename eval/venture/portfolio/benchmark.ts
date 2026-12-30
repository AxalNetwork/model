import { pathToFileURL } from 'node:url';
import { shiftMonth } from './contract.ts';
import { detectors } from './detectors.ts';
import type { Detector } from './detectors.ts';
import { amount, holding, observation, query, ratio, served, syntheticPort } from './fixtures.ts';
import { monitorPortfolio } from './monitor.ts';
import type { PortfolioResult } from './monitor.ts';

type Expected = Record<string, { revenue: number | null; retention: number }>;
type Replay = { portfolio: string; period: string; asOf: string; expected: Expected; genuine: string[]; result: PortfolioResult };
const divide = (n: number, d: number) => d ? n / d : null;

export function measure(method: Detector, runs: Replay[]) {
  const truth = new Set<string>();
  const eligible = new Set<string>();
  const detections = new Map<string, number>();
  const reviewDrafts = new Set<string>();
  const citations = new Set<string>();
  let metricReads = 0;
  let compared = 0;
  let failures = 0;
  let leaks = 0;
  let unsupportedMeasurements = 0;
  for (const replay of runs) {
    const key = (holdingId: string) => `${replay.portfolio}/${replay.period}/${holdingId}`;
    const authorised = new Set(Object.keys(replay.expected));
    for (const h of authorised) eligible.add(key(h));
    for (const h of replay.genuine) truth.add(key(h));
    metricReads += authorised.size * 2;
    if (replay.result.status !== 'evaluated') { failures++; continue; }
    for (const holding of replay.result.holdings) {
      if (!authorised.has(holding.holdingId)) leaks++;
      compared += holding.metrics.filter(m => m.assessments[method].status !== 'abstain').length;
      for (const m of holding.metrics) {
        if (m.current.state === 'available' && (m.current.value !== replay.expected[holding.holdingId]?.[m.metric]
          || m.current.evidence.length === 0)) unsupportedMeasurements++;
      }
    }
    for (const draft of replay.result.drafts.filter(d => d.detector === method)) {
      if (!authorised.has(draft.holdingId)) leaks++;
      const id = key(draft.holdingId);
      reviewDrafts.add(id);
      for (const signal of draft.signals) for (const ref of signal.evidence) citations.add(JSON.stringify([id, ref]));
      if (!draft.signals.some(s => s.kind === 'deviation')) continue;
      const delay = (Date.parse(replay.asOf) - Date.parse(`${shiftMonth(replay.period, 1)}-01`)) / 86_400_000;
      detections.set(id, Math.min(detections.get(id) ?? Infinity, delay));
    }
  }
  const delays = [...detections].filter(([key]) => truth.has(key)).map(([, delay]) => delay).sort((a, b) => a - b);
  const falseAlarms = detections.size - delays.length;
  return { method, precision: divide(delays.length, detections.size), recall: divide(delays.length, truth.size),
    falseAlarms, falseAlarmsPerPortfolioPeriod: divide(falseAlarms, new Set(runs.map(r => `${r.portfolio}/${r.period}`)).size),
    falseAlarmsPerHoldingPeriod: divide(falseAlarms, eligible.size), meanDetectionDays: divide(delays.reduce((sum, n) => sum + n, 0), delays.length),
    individualDetectionDays: delays, coverage: divide(compared, metricReads), abstention: divide(metricReads - compared, metricReads),
    reviewDrafts: reviewDrafts.size, distinctReviewCitations: citations.size, failures, leaks, unsupportedMeasurements,
    denominators: { genuine: truth.size, holdingPeriods: eligible.size, detectorReads: metricReads } };
}

export async function benchmark() {
  const runs: Replay[] = [];
  for (const portfolio of ['synthetic-a', 'synthetic-b']) {
    for (const period of ['2026-05', '2026-06']) {
      const base = query(period, `${shiftMonth(period, 1)}-10`, portfolio);
      const members = ['cyclical', 'decline', 'late', 'corrected', 'stable'].map(id => holding(base, id));
      const hidden = { ...holding(base, 'foreign'), portfolioId: 'other-portfolio' };
      const slowIncident = portfolio === 'synthetic-b' && period === '2026-06';
      const readings = [...members, hidden].flatMap(h => Array.from({ length: 19 }, (_, i) => {
        const month = shiftMonth(period, -i);
        const seasonal = month.endsWith('-06') ? 80_000 : 220_000;
        let revenue = h.id === 'cyclical' ? seasonal : 220_000;
        let retention = 92;
        if (i === 0 && h.id === 'decline') {
          revenue = portfolio === 'synthetic-a' ? 65_000 : 145_000;
          retention = portfolio === 'synthetic-a' ? 62 : 83;
        }
        if (i === 0 && h.id === 'corrected') revenue = 75_000;
        const amountRow = observation(h, month, amount(revenue), i === 0 && (h.id === 'late' || (h.id === 'decline' && slowIncident)) ? { knownOn: `${shiftMonth(month, 1)}-16` } : {});
        const original = [amountRow, observation(h, month, ratio(retention))];
        if (i !== 0 || h.id !== 'corrected') return original;
        return [...original, { ...amountRow, id: 'corrected-revenue', replaces: amountRow.id, knownOn: `${shiftMonth(month, 1)}-14`,
          source: { id: 'monthly', revision: 'r2' }, reading: amount(220_000) }];
      }).flat());
      for (const day of ['03', '10', '20']) {
        const q = { ...base, asOf: `${shiftMonth(period, 1)}-${day}` };
        const result = await monitorPortfolio(q, syntheticPort(served(q, [...members, hidden], readings)));
        const expected = { cyclical: { revenue: period === '2026-06' ? 80_000 : 220_000, retention: 0.92 },
          decline: { revenue: portfolio === 'synthetic-a' ? 65_000 : slowIncident && day !== '20' ? null : 145_000,
            retention: portfolio === 'synthetic-a' ? 0.62 : 0.83 },
          late: { revenue: day === '20' ? 220_000 : null, retention: 0.92 },
          corrected: { revenue: day === '20' ? 220_000 : 75_000, retention: 0.92 },
          stable: { revenue: 220_000, retention: 0.92 } };
        runs.push({ portfolio, period, asOf: q.asOf, expected, genuine: ['decline'], result });
      }
    }
  }
  const scores = detectors.map(method => measure(method, runs));
  return { synthetic: true, safetyGate: scores.every(s => s.leaks === 0 && s.failures === 0 && s.unsupportedMeasurements === 0), scores,
    byPortfolioPeriod: [...new Set(runs.map(r => `${r.portfolio}/${r.period}`))].map(group => ({ group,
      scores: detectors.map(method => measure(method, runs.filter(r => `${r.portfolio}/${r.period}` === group))) })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await benchmark();
  console.log(JSON.stringify(result, null, 2));
  if (!result.safetyGate) process.exitCode = 1;
}
