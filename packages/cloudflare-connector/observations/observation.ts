import { deriveId, parseUtc, toUtc, type Clock, type Sha256Digest } from '../contracts.ts';
import type { ResourceRef } from './scope.ts';

/** Version 3 binds the full resource reference. Older versions are read through reconciliation. */
export const OBSERVATION_SCHEMA = 'axal.cloudflare.observation/3' as const;
export const ENVIRONMENT_OBSERVATION_SCHEMA = 'axal.cloudflare.observation/2' as const;

export type TimeWindow = { from: string; to: string };

/** Why there is no number. None of these means zero. */
export const UNKNOWN_REASONS = [
  'no_rows', // the service returned nothing: idle, not collected and not permitted look the same
  'gaps', // some hours are missing, so the total is only a lower bound
  'unsettled', // the window ended too recently to be complete
  'not_eligible', // the dataset or a field is not available to this account
  'out_of_retention',
  'rate_limited',
  'budget_exhausted', // our own ceiling; the request was not sent
  'permission_denied',
  'truncated', // more rows than we could page through
  'malformed',
  'inconsistent', // two numbers of one answer contradict each other, such as more errors than requests
  'foreign_rows', // the answer held rows of something else, so it cannot be trusted
  'transport_failed',
  'cost_not_available', // there is usage without a price
  'not_applicable',
] as const;
export type UnknownReason = (typeof UNKNOWN_REASONS)[number];

export type Measured =
  | { state: 'observed'; value: number }
  /** `lowerBound` is what was seen. It never replaces the value. */
  | { state: 'unknown'; reason: UnknownReason; lowerBound: number | null };

export type Unit = 'requests' | 'errors' | 'events' | 'messages' | 'bytes' | 'rows' | 'queries' | 'operations' | 'milliseconds' | 'microseconds' | 'usd_micros' | 'builds' | 'deployments' | 'objects' | 'uploads' | 'boolean';

export type Sampling =
  | { state: 'unsampled' }
  /** One stored row stands for `interval` events on average. The value is an estimate. */
  | { state: 'sampled'; interval: number }
  | { state: 'unknown' };

export type Completeness = { state: 'complete' | 'partial' | 'unknown'; expectedBuckets: number | null; seenBuckets: number | null };

export type Attribution =
  /** The service measured this resource itself. */
  | { state: 'direct' }
  /** Measured for a whole account or zone. No share of it belongs to a resource until someone decides so. */
  | { state: 'shared'; across: string };

export type Provenance = {
  template: string;
  dataset: string;
  /** Digest of the request without identifiers, so two reads can be compared. */
  requestDigest: Sha256Digest;
  responseDigest: Sha256Digest | null;
  requests: number;
  /** `mock-only` until a real account has been read under its own approval. */
  verification: 'mock-only';
  documentation: string;
};
export type Freshness = { readAt: string; windowEnd: string; staleAt: string };

export type Observation = {
  schemaVersion: typeof OBSERVATION_SCHEMA;
  id: string;
  signal: string;
  metric: string;
  resource: ResourceRef;
  /** Closed labels such as `status=exceededResources`. Never free text from the service. */
  labels: Readonly<Record<string, string>>;
  window: TimeWindow;
  value: Measured;
  unit: Unit;
  /** How the hours were joined. `max_of_buckets` for percentiles, which cannot be added or averaged. */
  aggregate: 'sum' | 'max_of_buckets' | 'latest';
  series: readonly { at: string; value: Measured }[];
  sampling: Sampling;
  completeness: Completeness;
  attribution: Attribution;
  provenance: Provenance;
  freshness: Freshness;
  /** Codes of known limits, for example `D1_MISSES_FAILURES_BEFORE_SQL`. */
  caveats: readonly string[];
};

export const observed = (value: number): Measured => ({ state: 'observed', value });
export const unknown = (reason: UnknownReason, lowerBound: number | null = null): Measured => ({ state: 'unknown', reason, lowerBound });
export const isStale = (o: Observation, clock: Clock): boolean => clock.nowMs() >= parseUtc(o.freshness.staleAt);
/** The number, or null. Use it where code must not forget that a value can be missing. */
export const valueOf = (o: Observation): number | null => (o.value.state === 'observed' ? o.value.value : null);

export type Draft = Omit<Observation, 'schemaVersion' | 'id'>;
type Named = Pick<Draft, 'signal' | 'metric' | 'resource' | 'labels' | 'window' | 'freshness'>;
export const environmentObservationId = ({ signal, metric, resource: r, labels, window, freshness }: Named): string => deriveId('obs', signal, metric, r.account, r.alias, r.environment, { ...labels }, window.from, window.to, freshness.readAt);
export const observationId = ({ signal, metric, resource: r, labels, window, freshness }: Named): string => deriveId('obs', OBSERVATION_SCHEMA, signal, metric, r.account, r.alias, r.environment, r.kind, { ...labels }, window.from, window.to, freshness.readAt);
export const seal = (draft: Draft): Observation => ({ ...draft, schemaVersion: OBSERVATION_SCHEMA, id: observationId(draft) });
export const freshness = (nowMs: number, windowEnd: string, staleAfterMs: number): Freshness => ({ readAt: toUtc(nowMs), windowEnd, staleAt: toUtc(nowMs + staleAfterMs) });
