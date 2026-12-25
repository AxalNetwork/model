export interface Interval { low: number; high: number; level: 0.95 }

/** Wilson score interval for a proportion. It assumes independent cases, which related cases are not. */
export function wilson(successes: number, total: number): Interval | null {
  if (!Number.isInteger(successes) || !Number.isInteger(total) || successes < 0 || successes > total) throw new RangeError('expected 0 <= successes <= total');
  if (total === 0) return null;
  const z = 1.959963984540054;
  const p = successes / total;
  const d = 1 + (z * z) / total;
  const mid = (p + (z * z) / (2 * total)) / d;
  const half = (z / d) * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  // At the ends the formula gives exactly 0 or 1; rounding must not move it.
  return { low: successes === 0 ? 0 : Math.max(0, mid - half), high: successes === total ? 1 : Math.min(1, mid + half), level: 0.95 };
}

/** Nearest-rank percentile: always a value that was measured. */
export function percentile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
}
