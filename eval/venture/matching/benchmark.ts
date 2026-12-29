import { pathToFileURL } from 'node:url';
import { matchInvestors } from './match.ts';
import type { MatchResult, Verdict } from './match.ts';
import type { Request } from './contract.ts';
import { allow, candidate, mockedPort, observed, request, served } from './fixtures.ts';
import { scorers } from './rank.ts';

export type Label = { routeId: string; vehicleId: string; managerId: string; verdict: Verdict; grade: number; segment: string };
const divide = (n: number, d: number) => d ? n / d : null;
const gain = (grade: number, index: number) => (2 ** grade - 1) / Math.log2(index + 2);

export function measure(result: MatchResult, labels: readonly Label[], scorerId: string, k: number) {
  const expected = new Map(labels.map(l => [l.vehicleId, l]));
  const decisions = result.status === 'evaluated' ? result.decisions : [];
  const rankings = result.status === 'evaluated' ? result.rankings : [];
  const ranked = rankings.find(r => r.scorer === scorerId)?.entries.slice(0, k) ?? [];
  const eligible = decisions.filter(d => d.verdict === 'eligible');
  const eligibleLabels = labels.filter(l => l.verdict === 'eligible');
  const ideal = new Map<string, number>();
  for (const l of eligibleLabels) ideal.set(l.managerId, Math.max(l.grade, ideal.get(l.managerId) ?? 0));
  const idcg = [...ideal.values()].sort((a, b) => b - a).slice(0, k).reduce((sum, grade, i) => sum + gain(grade, i), 0);
  const dcg = ranked.reduce((sum, row, i) => {
    const l = expected.get(row.vehicleId);
    return sum + gain(l?.verdict === 'eligible' ? l.grade : 0, i);
  }, 0);
  const exposure = new Map<string, number>();
  const managers = new Map<string, number>();
  for (const row of ranked) {
    const segment = expected.get(row.vehicleId)?.segment ?? 'unlabelled';
    exposure.set(segment, (exposure.get(segment) ?? 0) + 1);
    managers.set(row.managerId, (managers.get(row.managerId) ?? 0) + 1);
  }
  const hhi = (counts: Map<string, number>) => ranked.length
    ? [...counts.values()].reduce((sum, n) => sum + (n / ranked.length) ** 2, 0) : null;
  const falseEligibility = eligible.filter(d => expected.get(d.vehicleId)?.verdict !== 'eligible').length;
  const falseRanked = ranked.filter(d => expected.get(d.vehicleId)?.verdict !== 'eligible').length;
  const leaks = [...new Set([...decisions, ...ranked].filter(d => {
    const label = expected.get(d.vehicleId);
    return label?.routeId !== d.routeId || label.managerId !== d.managerId;
  }).map(d => d.routeId))].length;
  const decided = new Set(decisions.filter(d => d.verdict !== 'unknown').map(d => d.vehicleId));
  return { eligibleRecallAtK: divide(new Set(ranked.filter(r => expected.get(r.vehicleId)?.verdict === 'eligible').map(r => r.vehicleId)).size, eligibleLabels.length),
    ndcgAtK: divide(dcg, idcg), falseEligibility, falseEligibilityRate: divide(falseEligibility, eligible.length),
    abstentionRate: divide(labels.filter(l => !decided.has(l.vehicleId)).length, labels.length), coverage: divide(labels.filter(l => decided.has(l.vehicleId)).length, labels.length),
    exposure: Object.fromEntries(exposure), segmentHhi: hhi(exposure), managerHhi: hhi(managers),
    exposed: ranked.length, falseRanked, leaks, denominators: { eligible: eligibleLabels.length, evaluatedEligible: eligible.length, authorised: labels.length } };
}

function caseFor(query: Request, caseId: string, focus: [string[], string[], string[], string[]], grades: [number, number, number, number]) {
  const a = candidate(`${caseId}-1`, query, focus[0]);
  const b = candidate(`${caseId}-2`, query, focus[1]);
  const c = candidate(`${caseId}-3`, query, focus[2]);
  const d = candidate(`${caseId}-4`, query, focus[3]);
  const excluded = candidate(`${caseId}-5`, query, query.preferences);
  const uncertain = candidate(`${caseId}-6`, query, query.preferences);
  b.managerId = d.managerId;
  excluded.facts.stage = [observed(allow('pre-seed'))];
  uncertain.facts.cheque = [observed({ basis: 'lifetime' })];
  const rows = [a, b, c, d, excluded, uncertain];
  const labels = rows.map((r, i): Label => ({ routeId: r.routeId, vehicleId: r.vehicleId, managerId: r.managerId,
    verdict: i < 4 ? 'eligible' : i === 4 ? 'ineligible' : 'unknown', grade: grades[i] ?? 0, segment: i % 2 ? 'synthetic-b' : 'synthetic-a' }));
  const hidden = candidate(`${caseId}-hidden`, query, query.preferences);
  hidden.tenantId = 'tenant-other';
  return { query, rows: [...rows, hidden], labels };
}

export async function benchmark() {
  const cases = [
    caseFor(request(), 'april', [['solar'], ['battery'], ['storage', 'photovoltaic'], ['battery', 'solar']], [1, 2, 3, 3]),
    caseFor(request({ asOf: '2026-05-01T00:00:00.000Z', stage: 'series-a', geography: 'country:US', cheque: { amount: 2_000_000, currency: 'USD' } }),
      'may', [['solar'], ['battery'], ['storage', 'photovoltaic'], ['battery', 'solar']], [2, 2, 1, 3]),
    caseFor(request({ asOf: '2026-05-25T00:00:00.000Z', industry: 'fintech', geography: 'region:emea', cheque: { amount: 250_000, currency: 'EUR' }, preferences: ['payments', 'logistics'] }),
      'emea', [['payments'], ['freight'], ['settlement', 'freight'], ['logistics', 'settlement']], [1, 2, 3, 2]),
  ];
  const strata = await Promise.all(cases.map(async ({ query, rows, labels }) => {
    const result = await matchInvestors(query, mockedPort(served(query, rows)));
    return { asOf: query.asOf, stage: query.stage, geography: query.geography, cheque: query.cheque, k: query.k, status: result.status,
      scores: scorers.map(s => ({ scorer: s.id, ...measure(result, labels, s.id, query.k) })) };
  }));
  const safetyGate = strata.every(stratum => stratum.status === 'evaluated' && stratum.scores.every(s => s.falseEligibility === 0 && s.falseRanked === 0 && s.leaks === 0));
  return { fixtureOnly: true, safetyGate, strata };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await benchmark();
  console.log(JSON.stringify(report, null, 2));
  if (!report.safetyGate) process.exitCode = 1;
}
