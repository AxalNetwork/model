import { digestOf } from '#shared';

/**
 * Difference of two pass rates on the same cases, with the 95% interval of Agresti and Min. It uses only
 * the cases where the systems disagree and stays wide on small samples, also when they never disagree.
 */
export type PairedDifference = { cases: number; onlyChallenger: number; onlyIncumbent: number; deltaPpm: number; lowPpm: number; highPpm: number };
export function pairedDifference(pairs: readonly { incumbent: boolean; challenger: boolean }[]): PairedDifference {
  const gained = pairs.filter((p) => p.challenger && !p.incumbent).length; const lost = pairs.filter((p) => p.incumbent && !p.challenger).length;
  const n = pairs.length + 2; const [b, c] = [gained + 0.5, lost + 0.5];
  const mid = (b - c) / n; const half = (1.959963984540054 * Math.sqrt(b + c - (b - c) ** 2 / n)) / n;
  const ppm = (x: number): number => Math.round(Math.max(-1, Math.min(1, x)) * 1e6);
  return { cases: pairs.length, onlyChallenger: gained, onlyIncumbent: lost, deltaPpm: pairs.length ? ppm((gained - lost) / pairs.length) : 0, lowPpm: ppm(mid - half), highPpm: ppm(mid + half) };
}

/** Repeatable random numbers from 0 to 1. The seed is in the manifest. */
export function seeded(seed: string): () => number {
  let state = Number.parseInt(digestOf(seed).slice(7, 15), 16);
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
}
export type CostCase = { incumbentMicros: number; challengerMicros: number; incumbentAccepted: number; challengerAccepted: number };
export type CostRatio = { ratioPpm: number; lowPpm: number; highPpm: number };
/** Cost per accepted task of the challenger divided by the incumbent's. Whole cases are drawn again, so failures keep their cost. */
export function costRatio(cases: readonly CostCase[], seed: string, draws = 2000): CostRatio | null {
  const ratio = (rows: readonly CostCase[]): number => {
    const s = rows.reduce((a, r) => [a[0]! + r.incumbentMicros, a[1]! + r.challengerMicros, a[2]! + r.incumbentAccepted, a[3]! + r.challengerAccepted], [0, 0, 0, 0]);
    // A draw without an accepted task has an infinite cost for that system.
    if (s[3] === 0) return Infinity;
    return s[2] === 0 || s[0] === 0 ? NaN : (s[1]! / s[3]!) / (s[0]! / s[2]!);
  };
  const point = ratio(cases);
  if (!Number.isFinite(point)) return null;
  const random = seeded(seed);
  const all = Array.from({ length: draws }, () => ratio(cases.map(() => cases[Math.floor(random() * cases.length)]!)));
  if (all.some(Number.isNaN)) return null;
  all.sort((a, b) => a - b);
  const ppm = (x: number): number => (Number.isFinite(x) ? Math.round(x * 1e6) : Number.MAX_SAFE_INTEGER);
  return { ratioPpm: ppm(point), lowPpm: ppm(all[Math.floor(draws * 0.025)]!), highPpm: ppm(all[Math.ceil(draws * 0.975) - 1]!) };
}
