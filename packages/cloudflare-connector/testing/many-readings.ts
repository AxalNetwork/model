/** Generated readings for size tests. Every number is invented. */
import { toUtc } from '../contracts.ts';
import { freshness, observed, seal, unknown, type Observation } from '../observations/index.ts';

/**
 * `one-window`: every reading is about one hour of one Worker. `copies`: ten measurements, delivered again and again.
 * `many-windows`: ten readings for each hour. `unknowns`: half of one hour is known, the other half are lower bounds.
 */
export const SHAPES = ['one-window', 'copies', 'many-windows', 'unknowns'] as const;
const START = Date.parse('2026-01-01T00:00:00.000Z'); const HOUR = 3_600_000;
export function manyReadings(shape: (typeof SHAPES)[number], size: number): Observation[] {
  const make = (n: number, hour: number): Observation => {
    const from = START + hour * HOUR; const kind = n % 10; const labels: Record<string, string> = kind === 0 || kind > 7 ? {} : { status: `status-${kind}` };
    return seal({
      signal: kind === 9 ? 'worker.log_errors' : 'worker.invocations', metric: kind === 9 ? 'log_events' : kind === 8 ? 'errors' : 'requests', resource: { alias: 'site-dev', kind: 'worker', environment: 'development', account: 'dev-account' }, labels, window: { from: toUtc(from), to: toUtc(from + HOUR) },
      value: shape === 'unknowns' && Math.floor(n / 10) % 2 === 1 ? unknown('gaps', n % 97) : observed(kind === 0 ? 100 : n % 13), unit: kind === 9 ? 'events' : kind === 8 ? 'errors' : 'requests', aggregate: 'sum', series: [], sampling: { state: 'unsampled' }, completeness: { state: 'complete', expectedBuckets: 1, seenBuckets: 1 }, attribution: { state: 'direct' },
      provenance: { template: kind === 9 ? 'logs' : 'invocations', dataset: 'synthetic', requestDigest: `sha256:${'0'.repeat(64)}`, responseDigest: null, requests: 1, verification: 'mock-only', documentation: 'https://developers.cloudflare.com/analytics/graphql-api/' },
      freshness: freshness(from + 2 * HOUR + Math.floor(n / 10) * 1_000, toUtc(from + HOUR), HOUR), caveats: [],
    });
  };
  return Array.from({ length: size }, (_, n) => (shape === 'copies' ? make(n % 10, 0) : shape === 'many-windows' ? make(n % 10, Math.floor(n / 10)) : make(n, 0)));
}
