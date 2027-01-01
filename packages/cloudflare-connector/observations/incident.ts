import { digestOf, parseUtc, type Sha256Digest } from '../contracts.ts';
import { examineReadings } from './conflicts.ts';
import { pairProblem } from './coverage.ts';
import { requireCurrent } from './identity.ts';
import { OBSERVATION_SCHEMA, type Observation, type UnknownReason } from './observation.ts';

/**
 * One reading in the record of the incident engine, `axal.operational-observation/1` (#29, PR #69).
 * The type is a copy of the fields used here, because #69 is not merged yet. Import its `observe`
 * instead once it is. Its own validator accepts what these functions return.
 */
export type OperationalReading = {
  schemaVersion: 'axal.operational-observation/1'; repository: string; service: string; environment: 'preview' | 'staging' | 'production'; host: string; releaseSha: string; servedSha: string | null;
  deploymentVersion: null; runId: null; attempt: null; jobId: null; work: null; stage: 'health'; kind: 'verification'; status: 'passed' | 'failed' | 'unknown'; reason: null; startedAt: string; observedAt: string; receivedAt: string;
  source: 'cloudflare-metric'; evidenceDigest: Sha256Digest; completeness: 'complete' | 'partial'; gap: Gap | null; measure: { metric: 'error-rate' | 'queue-backlog' | 'oldest-message-age-ms'; value: number | null; threshold: number; samples: number; windowSeconds: number };
};
type Gap = 'access-lost' | 'rate-limited' | 'transport-error' | 'malformed' | 'partial-read' | 'outside-retention' | 'not-collected' | 'sampled-out' | 'result-unusable';
const GAPS: Record<UnknownReason, Gap> = {
  no_rows: 'not-collected', gaps: 'partial-read', unsettled: 'partial-read', not_eligible: 'not-collected', out_of_retention: 'outside-retention', rate_limited: 'rate-limited', budget_exhausted: 'rate-limited', permission_denied: 'access-lost',
  truncated: 'partial-read', malformed: 'malformed', inconsistent: 'result-unusable', foreign_rows: 'malformed', transport_failed: 'transport-error', cost_not_available: 'not-collected', not_applicable: 'not-collected',
};
/** Which release the reading is about. `servedSha` is the commit that had all traffic, or null when that is not known. */
export type ReleaseFacts = { repository: string; service: string; host: string; releaseSha: string; servedSha: string | null };

/**
 * Null for a development resource, because the incident record has no such environment. An unknown
 * value stays unknown and names its gap. A reading about a mixed or unknown version is unknown as well.
 */
export function toReading(o: Observation, facts: ReleaseFacts, threshold: number, requests?: Observation): OperationalReading | null {
  requireCurrent(requests ? [o, requests] : [o]); const { environment } = o.resource;
  if (environment !== 'preview' && environment !== 'staging' && environment !== 'production') return null;
  const metric = o.signal === 'worker.invocations' && o.metric === 'errors' ? 'error-rate' : o.signal === 'queue.backlog' && o.metric === 'backlog_messages' ? 'queue-backlog' : o.signal === 'queue.backlog' && o.metric === 'oldest_message_age' ? 'oldest-message-age-ms' : null;
  if (metric === null) return null;
  const gapOf = (reading: Observation): Gap | null => {
    if (reading.value.state === 'unknown') return GAPS[reading.value.reason];
    if (reading.schemaVersion !== OBSERVATION_SCHEMA || reading.completeness?.state !== 'complete') return 'partial-read';
    if (!Number.isFinite(reading.value.value) || reading.value.value < 0 || reading.attribution?.state !== 'direct') return 'result-unusable';
    if (!reading.sampling || reading.sampling.state === 'unknown') return 'sampled-out';
    return reading.sampling.state === 'sampled' && (!Number.isFinite(reading.sampling.interval) || reading.sampling.interval < 1) ? 'malformed' : null;
  };
  let value: number | null = null; let samples = 1;
  let gap = gapOf(o);
  const from = parseUtc(o.window.from); const to = parseUtc(o.window.to); const readAt = parseUtc(o.freshness.readAt);
  if (from >= to || readAt < to || !Number.isFinite(threshold) || threshold < 0) gap = 'result-unusable';
  if (gap === null && o.value.state === 'observed') {
    if (metric !== 'error-rate') {
      if (o.sampling.state === 'sampled') gap = 'sampled-out';
      else value = o.value.value;
    } else if (!requests || requests.metric !== 'requests' || pairProblem(o, requests) !== null) gap = 'result-unusable';
    else {
      gap = gapOf(requests);
      if (gap === null && requests.value.state === 'observed') {
        const numeratorInterval = o.sampling.state === 'sampled' ? o.sampling.interval : 1;
        const denominatorInterval = requests.sampling.state === 'sampled' ? requests.sampling.interval : 1;
        const total = requests.value.value;
        samples = Math.floor(total / denominatorInterval);
        if (total === 0) gap = 'not-collected';
        else if (numeratorInterval !== denominatorInterval || o.value.value > total) gap = 'result-unusable';
        else if (denominatorInterval > 1 && samples < 10) gap = 'sampled-out';
        else value = o.value.value / total;
      }
    }
  }
  if (value !== null && facts.servedSha === null) { value = null; gap = 'result-unusable'; }
  const seconds = Math.max(1, Math.round((to - from) / 1_000));
  const evidenceDigest = metric === 'error-rate' && requests ? digestOf({ numerator: o, denominator: requests }) : digestOf(o);
  return {
    schemaVersion: 'axal.operational-observation/1', ...facts, environment, deploymentVersion: null, runId: null, attempt: null, jobId: null, work: null, stage: 'health', kind: 'verification',
    status: value === null ? 'unknown' : value > threshold ? 'failed' : 'passed', reason: null, startedAt: o.window.from, observedAt: o.window.to, receivedAt: o.freshness.readAt, source: 'cloudflare-metric', evidenceDigest,
    completeness: gap === null ? 'complete' : 'partial', gap, measure: { metric, value, threshold, samples: value === null ? 0 : samples, windowSeconds: Math.min(604_800, seconds) },
  };
}

export type ReadingInput = { observation: Observation; facts: ReleaseFacts; threshold: number; requests?: Observation };
/** Every input is either a reading or counted: `environment` is development or shared, `metric` has no place in the record. */
export function toReadings(inputs: readonly ReadingInput[]): { readings: OperationalReading[]; dropped: { environment: number; metric: number } } {
  const observations = inputs.flatMap(({ observation, requests }) => requests ? [observation, requests] : [observation]);
  requireCurrent(observations);
  const comparable = observations.filter((o) => o.schemaVersion === OBSERVATION_SCHEMA && o.provenance && o.sampling && o.completeness);
  const contested = new Set(examineReadings(comparable).conflicts.filter((c) => c.certainty === 'contradiction').flatMap((c) => c.observations));
  const readings = new Map<string, OperationalReading>(); const dropped = { environment: 0, metric: 0 };
  for (const { observation, facts, threshold, requests } of inputs) {
    const reading = toReading(observation, facts, threshold, requests);
    if (!reading) {
      if (['development', 'shared'].includes(observation.resource.environment)) dropped.environment += 1;
      else dropped.metric += 1;
      continue;
    }
    if (contested.has(observation.id) || (requests && contested.has(requests.id))) {
      reading.status = 'unknown'; reading.gap = 'result-unusable'; reading.completeness = 'partial';
      reading.measure = { ...reading.measure, value: null, samples: 0 };
    }
    readings.set(digestOf(reading), reading);
  }
  return { readings: [...readings].sort(([a], [b]) => a < b ? -1 : 1).map(([, reading]) => reading), dropped };
}
