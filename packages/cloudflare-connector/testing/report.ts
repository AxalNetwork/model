/**
 * Prints every measurement of the connector as JSON. All of it comes from synthetic accounts.
 *
 *   node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/report.ts
 */
import { attribute, type AttributionRule, type Bill } from '../observations/index.ts';
import { runDrills, withinTarget } from './drills.ts';
import { interruptions, tenExercises } from './exercises.ts';
import { baseOf, grade, load } from './posture-grade.ts';
import { evaluateReads } from './read-evaluation.ts';
import { detection } from './scenarios.ts';

/** Splits 200 synthetic bills and checks that no money appears, disappears or moves without a rule. */
export function costAttribution(): { bills: number; balanced: number; movedWithoutRule: number; directShare: number; sharedShare: number; allocatedShare: number } {
  let balanced = 0; let moved = 0; let total = 0; let direct = 0; let shared = 0; let allocated = 0;
  for (let n = 0; n < 200; n += 1) {
    const charges = Array.from({ length: 1 + (n * 7) % 23 }, (_, i) => ({ day: `2026-12-${String(1 + i % 9).padStart(2, '0')}`, service: ['Workers', 'D1', 'R2', 'Argo'][(n + i) % 4] ?? 'R2', costMicros: (n * 7_919 + i * 104_729) % 9_999_991, currency: 'USD', zone: (n + i) % 5 === 0 ? 'main-zone' : null, outside: false, quantity: 1, unit: 'x' }));
    const rules: AttributionRule[] = n % 3 === 0 ? [{ service: 'Workers', resource: 'site', share: 0.37, approvedBy: 'human:owner-1' }] : [];
    const r = attribute({ state: 'read', complete: true, charges } satisfies Bill, rules); const sum = (list: { costMicros: number }[]): number => list.reduce((a, x) => a + x.costMicros, 0);
    if (sum(r.direct) + sum(r.shared) + sum(r.allocated) + r.outsideMicros === r.totalMicros && r.totalMicros === sum(charges)) balanced += 1;
    if (rules.length === 0) moved += sum(r.allocated);
    total += r.totalMicros ?? 0; direct += sum(r.direct); shared += sum(r.shared); allocated += sum(r.allocated);
  }
  const share = (x: number): number => Math.round(1_000 * x / total) / 1_000;
  return { bills: 200, balanced, movedWithoutRule: moved, directShare: share(direct), sharedShare: share(shared), allocatedShare: share(allocated) };
}

export async function report(): Promise<Record<string, unknown>> {
  const reads = await evaluateReads(); const drills = await runDrills();
  const posture = Object.fromEntries(['blind-1', 'blind-2', 'blind-3'].map((set) => { const { misses, ...g } = grade(load(set), baseOf(set)); return [set, { ...g, misses: misses.length }]; }));
  return { evidence: 'mock-only', reads, posture, exercises: await tenExercises(), interruptions: await interruptions(), detection: detection(), drills: { runs: drills.length, withinTarget: withinTarget(drills), slowestMs: Math.max(...drills.map((d) => d.recoveryMs)) }, costAttribution: costAttribution(), notMeasured: ['real accounts', 'production', 'independent labels', 'real cost', 'shadow decisions by people'] };
}
if (import.meta.main) console.log(JSON.stringify(await report(), null, 1));
