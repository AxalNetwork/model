import { AxalError, parseUtc } from '../contracts.ts';
import type { Bill, Charge } from './rest-read.ts';

/** An owner's decision to give a resource a share of a shared product. Without one the cost stays shared. */
export type AttributionRule = { service: string; resource: string; share: number; approvedBy: string };
export type CostReport = {
  state: 'complete' | 'partial' | 'unknown';
  totalMicros: number | null;
  direct: { zone: string; costMicros: number }[];
  /** Real money that belongs to nobody yet. It is always listed and never spread silently. */
  shared: { service: string; costMicros: number }[];
  /** Cost of zones that this session may not see. It is part of the total, and no rule can hand it to a resource. */
  outsideMicros: number;
  /** Rules that were not used, and why. Their product stays shared. */
  rejected: { service: string; reason: 'NOT_APPROVED' | 'SHARES_INVALID' | 'NO_SUCH_COST' }[];
  allocated: { resource: string; service: string; costMicros: number; approvedBy: string }[];
};

export function attribute(bill: Bill, rules: readonly AttributionRule[] = []): CostReport {
  if (bill.state === 'unknown') return { state: 'unknown', totalMicros: null, direct: [], shared: [], outsideMicros: 0, rejected: [], allocated: [] };
  const sum = (list: readonly Charge[]): number => list.reduce((n, c) => n + c.costMicros, 0);
  const zones = [...new Set(bill.charges.flatMap((c) => (c.zone === null ? [] : [c.zone])))].sort();
  const pooled = bill.charges.filter((c) => c.zone === null && !c.outside);
  const allocated: CostReport['allocated'] = [];
  const rejected: CostReport['rejected'] = [...new Set(rules.map((r) => r.service))].filter((s) => !pooled.some((c) => c.service === s)).map((service) => ({ service, reason: 'NO_SUCH_COST' }));
  const shared = [...new Set(pooled.map((c) => c.service))].sort().map((service) => {
    const cost = sum(pooled.filter((c) => c.service === service));
    const own = rules.filter((r) => r.service === service);
    const approved = own.every((r) => r.approvedBy.startsWith('human:'));
    const valid = approved && own.every((r) => r.share > 0 && r.share <= 1) && own.reduce((n, r) => n + r.share, 0) <= 1 && new Set(own.map((r) => r.resource)).size === own.length;
    if (!valid) { rejected.push({ service, reason: approved ? 'SHARES_INVALID' : 'NOT_APPROVED' }); return { service, costMicros: cost }; }
    const parts = own.map((r) => ({ resource: r.resource, service, costMicros: Math.floor(cost * r.share), approvedBy: r.approvedBy }));
    allocated.push(...parts);
    return { service, costMicros: cost - parts.reduce((n, p) => n + p.costMicros, 0) };
  }).filter((s) => s.costMicros > 0);
  return { state: bill.complete ? 'complete' : 'partial', totalMicros: bill.complete ? sum(bill.charges) : null, direct: zones.map((zone) => ({ zone, costMicros: sum(bill.charges.filter((c) => c.zone === zone)) })), shared, outsideMicros: sum(bill.charges.filter((c) => c.outside)), rejected, allocated };
}

export type CostAnomaly = { service: string; day: string; costMicros: number; expectedMicros: number; ratio: number | null };
export type CostCheck = { state: 'checked'; anomalies: CostAnomaly[]; skipped: { service: string; reason: 'TOO_FEW_DAYS' | 'DAY_GAP' | 'ATTRIBUTION_CHANGED' | 'CREDITS_PRESENT' }[] } | { state: 'unknown'; reason: string };

/**
 * Compares each product's last day with the median of the days before. A day without a row is not a
 * day that cost nothing, so a product needs seven real days before it can be judged.
 */
export function costAnomalies(bill: Bill, limits: { minDays: number; ratio: number; minIncreaseMicros: number } = { minDays: 7, ratio: 2, minIncreaseMicros: 1_000_000 }): CostCheck {
  if (bill.state === 'unknown') return { state: 'unknown', reason: bill.reason };
  if (!bill.complete) return { state: 'unknown', reason: 'incomplete_bill' };
  if (!Number.isSafeInteger(limits.minDays) || limits.minDays < 1 || !Number.isFinite(limits.ratio) || limits.ratio <= 1 || !Number.isSafeInteger(limits.minIncreaseMicros) || limits.minIncreaseMicros < 1) throw new AxalError('LIMIT_INVALID', 'an anomaly needs positive day and increase limits and a ratio above one');
  const byService = new Map<string, Map<string, { cost: bigint; scope: Set<string>; credit: boolean }>>();
  let last = '';
  for (const c of bill.charges) {
    if (c.currency !== 'USD') return { state: 'unknown', reason: 'cost_not_available' };
    try { parseUtc(`${c.day}T00:00:00.000Z`); } catch { return { state: 'unknown', reason: 'malformed' }; }
    if (!Number.isSafeInteger(c.costMicros) || (c.outside && c.zone !== null)) return { state: 'unknown', reason: 'malformed' };
    if (last < c.day) last = c.day;
    const days = byService.get(c.service) ?? new Map(); byService.set(c.service, days);
    const day = days.get(c.day) ?? { cost: 0n, scope: new Set<string>(), credit: false }; days.set(c.day, day);
    day.cost += BigInt(c.costMicros); day.credit ||= c.costMicros < 0;
    day.scope.add(c.outside ? 'outside' : c.zone === null ? 'shared' : `zone:${c.zone}`);
  }
  if (last === '') return { state: 'unknown', reason: 'no_rows' };
  const anomalies: CostAnomaly[] = []; const skipped: Extract<CostCheck, { state: 'checked' }>['skipped'] = [];
  for (const service of [...byService.keys()].sort()) {
    const days = byService.get(service)!;
    const latest = days.get(last);
    if (!latest || days.size <= limits.minDays) { skipped.push({ service, reason: 'TOO_FEW_DAYS' }); continue; }
    const ordered = [...days].sort(([a], [b]) => a < b ? -1 : 1);
    const dayMs = (day: string): number => parseUtc(`${day}T00:00:00.000Z`);
    if (dayMs(last) - dayMs(ordered[0]![0]) !== 86_400_000 * (ordered.length - 1)) { skipped.push({ service, reason: 'DAY_GAP' }); continue; }
    if (ordered.some(([, x]) => x.scope.size !== latest.scope.size || [...x.scope].some((scope) => !latest.scope.has(scope)))) { skipped.push({ service, reason: 'ATTRIBUTION_CHANGED' }); continue; }
    if (ordered.some(([, x]) => x.credit)) { skipped.push({ service, reason: 'CREDITS_PRESENT' }); continue; }
    if (ordered.some(([, x]) => !Number.isSafeInteger(Number(x.cost)))) return { state: 'unknown', reason: 'malformed' };
    const before = ordered.slice(0, -1).map(([, day]) => Number(day.cost)).sort((a, b) => a - b);
    const middle = Math.floor(before.length / 2);
    const high = before[middle]!;
    const expected = before.length % 2 === 0 ? high - (high - before[middle - 1]!) / 2 : high;
    const cost = Number(latest.cost);
    if (cost - expected >= limits.minIncreaseMicros && cost >= expected * limits.ratio) anomalies.push({ service, day: last, costMicros: cost, expectedMicros: expected, ratio: expected > 0 ? cost / expected : null });
  }
  return { state: 'checked', anomalies, skipped };
}
