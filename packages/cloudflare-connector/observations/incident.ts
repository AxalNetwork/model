import { digestOf, type Sha256Digest } from '../contracts.ts';
import { requireCurrent } from './identity.ts';
import type { Observation, UnknownReason } from './observation.ts';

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
  if (environment === 'development' || environment === 'shared') return null;
  const metric = o.signal === 'worker.invocations' && o.metric === 'errors' ? 'error-rate' : o.signal === 'queue.backlog' && o.metric === 'backlog_messages' ? 'queue-backlog' : o.signal === 'queue.backlog' && o.metric === 'oldest_message_age' ? 'oldest-message-age-ms' : null;
  if (metric === null) return null;
  let value: number | null = null; let gap: Gap | null = null; let samples = 1;
  if (o.value.state === 'unknown') gap = GAPS[o.value.reason];
  else if (metric !== 'error-rate') value = o.value.value;
  else if (!requests || requests.metric !== 'requests' || requests.window.from !== o.window.from || requests.window.to !== o.window.to || requests.resource.alias !== o.resource.alias || Object.keys(requests.labels).length > 0) gap = 'result-unusable';
  else if (requests.value.state === 'unknown') gap = GAPS[requests.value.reason];
  else if (requests.value.value === 0) gap = 'not-collected';
  else if (o.value.value > requests.value.value) gap = 'result-unusable'; // the two counters contradict each other
  else { value = o.value.value / requests.value.value; samples = Math.max(1, Math.round(requests.value.value / (requests.sampling.state === 'sampled' ? requests.sampling.interval : 1))); }
  if (value !== null && facts.servedSha === null) { value = null; gap = 'result-unusable'; }
  const seconds = Math.max(1, Math.round((Date.parse(o.window.to) - Date.parse(o.window.from)) / 1_000));
  return {
    schemaVersion: 'axal.operational-observation/1', ...facts, environment, deploymentVersion: null, runId: null, attempt: null, jobId: null, work: null, stage: 'health', kind: 'verification',
    status: value === null ? 'unknown' : value > threshold ? 'failed' : 'passed', reason: null, startedAt: o.window.from, observedAt: o.window.to, receivedAt: o.freshness.readAt, source: 'cloudflare-metric', evidenceDigest: digestOf(o),
    completeness: gap === null ? 'complete' : 'partial', gap, measure: { metric, value, threshold, samples: value === null ? 0 : samples, windowSeconds: Math.min(604_800, seconds) },
  };
}

export type ReadingInput = { observation: Observation; facts: ReleaseFacts; threshold: number; requests?: Observation };
/** Every input is either a reading or counted: `environment` is development or shared, `metric` has no place in the record. */
export function toReadings(inputs: readonly ReadingInput[]): { readings: OperationalReading[]; dropped: { environment: number; metric: number } } {
  const readings: OperationalReading[] = []; const dropped = { environment: 0, metric: 0 };
  for (const { observation, facts, threshold, requests } of inputs) {
    const reading = toReading(observation, facts, threshold, requests);
    if (reading) readings.push(reading);
    else if (['development', 'shared'].includes(observation.resource.environment)) dropped.environment += 1;
    else dropped.metric += 1;
  }
  return { readings, dropped };
}
