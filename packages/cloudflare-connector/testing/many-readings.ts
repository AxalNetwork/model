/** Generated readings for size tests. Every number is invented. */
import { toUtc } from '../contracts.ts';
import { environmentObservationId, freshness, observed, seal as sealCurrent, unknown, type Draft, type Observation, type Wanted } from '../observations/index.ts';

/**
 * `one-window`: every reading is about one hour of one Worker. `copies`: ten measurements, delivered again and again.
 * `many-windows`: ten readings for each hour. `unknowns`: half of one hour is known, the other half are lower bounds.
 * `everything`: many hours of one alias in two environments, with samples, bounds, repeats, contradictions, two units,
 * records of version 1, and identifiers that come back in another hour.
 */
export const SHAPES = ['one-window', 'copies', 'many-windows', 'unknowns', 'everything'] as const;
const START = Date.parse('2026-01-01T00:00:00.000Z'); const HOUR = 3_600_000;
type Shape = (typeof SHAPES)[number];
export const manyReadings = (shape: Shape, size: number, version?: 'environment'): Observation[] => [...eachReading(shape, size, version)];
/** One at a time, and all readings of one place together. */
export function* eachReading(shape: Shape, size: number, version?: 'environment'): Generator<Observation> {
  // Frozen results predate full resource identifiers. Retain their evidence references for the parity test.
  const seal = version === 'environment' ? (d: Draft): Observation => ({ ...sealCurrent(d), id: environmentObservationId(d) }) : sealCurrent;
  const make = (n: number, hour: number): Observation => {
    const from = START + hour * HOUR; const kind = n % 10; const labels: Record<string, string> = kind === 0 || kind > 7 ? {} : { status: `status-${kind}` };
    return seal({
      signal: kind === 9 ? 'worker.log_errors' : 'worker.invocations', metric: kind === 9 ? 'log_events' : kind === 8 ? 'errors' : 'requests', resource: { alias: 'site-dev', kind: 'worker', environment: 'development', account: 'dev-account' }, labels, window: { from: toUtc(from), to: toUtc(from + HOUR) },
      value: shape === 'unknowns' && Math.floor(n / 10) % 2 === 1 ? unknown('gaps', n % 97) : observed(kind === 0 ? 100 : n % 13), unit: kind === 9 ? 'events' : kind === 8 ? 'errors' : 'requests', aggregate: 'sum', series: [], sampling: { state: 'unsampled' }, completeness: { state: 'complete', expectedBuckets: 1, seenBuckets: 1 }, attribution: { state: 'direct' },
      provenance: { template: kind === 9 ? 'logs' : 'invocations', dataset: 'synthetic', requestDigest: `sha256:${'0'.repeat(64)}`, responseDigest: null, requests: 1, verification: 'mock-only', documentation: 'https://developers.cloudflare.com/analytics/graphql-api/' },
      freshness: freshness(from + 2 * HOUR + Math.floor(n / 10) * 1_000, toUtc(from + HOUR), HOUR), caveats: [],
    });
  };
  const sampling = { state: 'sampled', interval: 10 } as const; const all = observed(100);
  for (let n = 0; n < size; n += 1) {
    if (shape !== 'everything') { yield shape === 'copies' ? make(n % 10, 0) : shape === 'many-windows' ? make(n % 10, Math.floor(n / 10)) : make(n, 0); continue; }
    const place = Math.floor(n / 12); const hour = Math.floor(place / 2); const case_ = hour % 6; const kind = n % 12; const o = make(kind, hour);
    const { schemaVersion, id, ...draft } = { ...o, resource: { ...o.resource, environment: place % 2 === 0 ? 'development' as const : 'staging' as const } };
    const again = { ...draft, freshness: { ...o.freshness, readAt: toUtc(Date.parse(o.freshness.readAt) + 1_000) } };
    if (kind === 11) yield case_ === 5 ? seal({ ...draft, freshness: make(0, hour).freshness, unit: 'events' }) : seal({ ...draft, value: all, labels: {} });
    else if (kind === 10) yield case_ === 2 ? seal({ ...again, value: unknown('gaps', 150) }) : case_ === 5 ? { ...seal(again), id: seal({ ...draft, window: make(0, hour + 1).window }).id } : seal(draft);
    else if (case_ === 1 && kind > 0 && kind < 8) yield seal({ ...draft, value: observed(30) });
    else if (case_ === 3) yield seal({ ...draft, sampling });
    else if (case_ === 4 && kind === 0) yield seal({ ...draft, value: observed(0) });
    else if (case_ === 5 && kind < 3) yield { ...seal(draft), schemaVersion: 'axal.cloudflare.observation/1' as unknown as Observation['schemaVersion'] };
    else yield seal(draft);
  }
}
/** A fixed order for each seed, so a failure can be repeated. */
export function shuffled<T>(list: readonly T[], seed: number): T[] { const out = [...list]; let s = seed; for (let i = out.length - 1; i > 0; i -= 1) { s = (s * 48_271) % 2_147_483_647; const j = s % (i + 1); [out[i], out[j]] = [out[j] as T, out[i] as T]; } return out; }
/**
 * Readings and what somebody wants of them (#224). `busy`: one Worker with every hour of two environments. `sparse`: two
 * hours each of many Workers. Some are missing, unknown, old or read twice with two results, so every state appears.
 */
export function eachCovered(shape: 'busy' | 'sparse', size: number): { observations: Observation[]; wanted: Wanted[]; now: number } {
  const names = shape === 'busy' ? 1 : Math.ceil(size / 8); const perName = size / names; const now = START + 10_000 * HOUR; const observations: Observation[] = []; const wanted: Wanted[] = [];
  for (let i = 0; i < names; i += 1) for (let n = 0; n < perName && observations.length < size; n += 1) {
    const case_ = i % 9; const hour = 9_999 - Math.floor(n / 4) - (case_ === 2 ? 9 : 0); const environment = n % 2 === 0 ? 'development' as const : 'staging' as const; const metric = n % 4 < 2 ? 'errors' : 'requests'; const [from, to] = [START + hour * HOUR, START + (hour + 1) * HOUR];
    const value = case_ === 1 && environment === 'staging' ? unknown('permission_denied') : observed(metric === 'errors' ? n % 7 : 1_000);
    observations.push(sealCurrent({
      signal: 'worker.invocations', metric, resource: { alias: `site-${i}`, kind: 'worker', environment, account: `account-${i % 3}` }, labels: {}, window: { from: toUtc(from), to: toUtc(to) }, value, unit: metric === 'errors' ? 'errors' : 'requests', aggregate: 'sum', series: [], sampling: { state: 'unsampled' }, completeness: { state: 'complete', expectedBuckets: 1, seenBuckets: 1 }, attribution: { state: 'direct' },
      provenance: { template: 'invocations', dataset: 'synthetic', requestDigest: `sha256:${'0'.repeat(64)}`, responseDigest: null, requests: 1, verification: 'mock-only', documentation: 'https://developers.cloudflare.com/analytics/graphql-api/' }, freshness: freshness(now, toUtc(to), HOUR), caveats: [],
    }));
    const last = observations.at(-1) as Observation; if (case_ === 3 && n < 4 && observations.length < size) { const { schemaVersion, id, ...draft } = last; observations.push(sealCurrent({ ...draft, value: observed(77), freshness: freshness(now - 1, toUtc(to), HOUR) })); }
    if (n < 4) wanted.push({ account: last.resource.account, resource: case_ === 4 ? `absent-${i}` : last.resource.alias, environment, kind: 'worker', signal: last.signal, metric, maxLagMs: 3 * HOUR });
  }
  return { observations, wanted, now };
}
