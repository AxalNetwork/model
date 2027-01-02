import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { bindVersion, type ReleaseHistory, type VersionBinding, type UnknownReason } from '../observations/index.ts';
import { historyIsAbout, resourceKey, type Verdict } from './detect.ts';

/**
 * One judgement about one resource, `axal.resource-observation/1` (#29). Session 03 owns the record in
 * `src/incidents/resource.ts`. This package cannot import that, so it repeats the fields that it fills in,
 * and a test in the root repository gives them to the real validator and the real engine.
 */
export type ResourceObservation = {
  schemaVersion: 'axal.resource-observation/1';
  project: string; account: string; resource: string; resourceKind: string; environment: Verdict['environment'];
  signal: ResourceSignal; comparison: Exclude<Verdict['kind'], 'drop'>; status: 'normal' | 'anomaly' | 'unknown';
  value: number | null; lowerBound: number | null; threshold: number | null; /** Stored rows behind the value. Null when the source does not say. */ samples: number | null;
  windowFrom: string; windowTo: string; receivedAt: string; staleAt: string;
  ruleDigest: string; evidenceDigest: Sha256Digest; completeness: 'complete' | 'partial'; gap: ResourceGap | null; attribution: 'direct' | 'shared'; source: 'cloudflare-metric' | 'cloudflare-billing';
  /** A link and never part of the identity. Null unless a deployment record shows that this commit had all the traffic. */
  release: ReleaseLink | null;
};
export type ReleaseLink = { repository: string; releaseSha: string; evidenceDigest: string };
export const RESOURCE_SIGNALS = ['worker-errors', 'worker-exceeded-resources', 'worker-cpu-us', 'http-server-errors', 'queue-dead-letters', 'queue-backlog', 'queue-oldest-message-age-ms', 'database-latency-ms', 'ai-cost-usd-micros', 'build-failures', 'billed-cost-usd-micros', 'workflow-failures', 'storage-bytes'] as const;
/** Signals of the shared record that this package cannot fill, and why. Nobody may read their absence as zero. */
export const UNFILLED_SIGNALS: Readonly<Record<string, string>> = { 'database-errors': 'd1.failed_queries' };
export type ResourceSignal = (typeof RESOURCE_SIGNALS)[number];
export type ResourceGap = 'access-lost' | 'rate-limited' | 'transport-error' | 'malformed' | 'partial-read' | 'outside-retention' | 'not-collected' | 'sampled-out' | 'result-unusable' | 'stale';
const SIGNAL: Readonly<Record<string, ResourceSignal>> = {
  'worker.error_share': 'worker-errors', 'worker.exceeded_resources': 'worker-exceeded-resources', 'worker.cpu': 'worker-cpu-us', 'http.server_errors': 'http-server-errors', 'queue.dead_letters': 'queue-dead-letters', 'queue.backlog_age': 'queue-oldest-message-age-ms', 'd1.slow': 'database-latency-ms', 'ai.cost': 'ai-cost-usd-micros', 'build.failed': 'build-failures', 'billing.cost': 'billed-cost-usd-micros', 'queue.backlog_size': 'queue-backlog', 'workflow.failed': 'workflow-failures', 'storage.growth': 'storage-bytes',
};
const GAP: Readonly<Record<Uppercase<UnknownReason> | 'STALE' | 'WINDOW_TOO_OLD' | 'SAMPLE_TOO_SMALL' | 'TOTAL_UNKNOWN' | 'TOO_LITTLE_HISTORY' | 'CONFLICTING', ResourceGap>> = {
  NO_ROWS: 'not-collected', GAPS: 'partial-read', UNSETTLED: 'partial-read', NOT_ELIGIBLE: 'not-collected', OUT_OF_RETENTION: 'outside-retention', RATE_LIMITED: 'rate-limited', BUDGET_EXHAUSTED: 'rate-limited', PERMISSION_DENIED: 'access-lost', TRUNCATED: 'partial-read', MALFORMED: 'malformed', INCONSISTENT: 'result-unusable', FOREIGN_ROWS: 'malformed', TRANSPORT_FAILED: 'transport-error', COST_NOT_AVAILABLE: 'not-collected', NOT_APPLICABLE: 'not-collected',
  // The number exists, and it says nothing about now.
  STALE: 'stale', WINDOW_TOO_OLD: 'stale', SAMPLE_TOO_SMALL: 'sampled-out', TOTAL_UNKNOWN: 'partial-read', TOO_LITTLE_HISTORY: 'not-collected', CONFLICTING: 'result-unusable',
};

/** What is known about deployments: the history of a Worker, and which commit each version was built from. */
export type ReleaseContext = { releases: Readonly<Record<string, ReleaseHistory>>; /** By version reference. Only from a verified deployment record. */ commits: Readonly<Record<string, ReleaseLink>> };

/** Null when the rule has no place in the record. Nothing else is dropped: development, shared and unbound resources have one here. */
export function toResourceObservation(v: Verdict, project: string, context: ReleaseContext): ResourceObservation | null {
  const signal = Object.hasOwn(SIGNAL, v.rule) ? SIGNAL[v.rule] : undefined; const [now] = v.evidence;
  // The shared record has no comparison for a drop, so `traffic.lost` stays here and is counted as `no-signal`.
  if (!signal || !now || v.kind === 'drop') return null;
  const status = v.contested.length > 0 ? 'unknown' : v.state;
  const gap = v.contested.length > 0 ? 'result-unusable' : status === 'unknown' ? GAP[v.reason as keyof typeof GAP] ?? 'result-unusable' : now.value.state === 'unknown' ? GAP[now.value.reason.toUpperCase() as keyof typeof GAP] : null;
  return {
    schemaVersion: 'axal.resource-observation/1', project, account: v.account, resource: v.resource, resourceKind: v.resourceKind, environment: v.environment, signal, comparison: v.kind, status,
    // A number that decides nothing is not passed on as if it did.
    value: status !== 'unknown' && now.value.state === 'observed' ? now.value.value : null, lowerBound: now.value.state === 'unknown' ? now.value.lowerBound : null, threshold: v.threshold,
    samples: storedRows(now),
    windowFrom: v.window.from, windowTo: v.window.to, receivedAt: now.freshness.readAt, staleAt: v.evidence.map((o) => o.freshness.staleAt).sort()[0] ?? now.freshness.staleAt,
    ruleDigest: v.ruleDigest, evidenceDigest: digestOf(v.evidence), completeness: gap === null ? 'complete' : 'partial', gap, attribution: v.evidence.some((o) => o.attribution.state === 'shared') ? 'shared' : 'direct', source: now.signal === 'account.billing' ? 'cloudflare-billing' : 'cloudflare-metric', release: linkOf(v, context),
  };
}
/** Only a count from sampled rows tells how many rows there were. A time, a cost or an exact number does not. */
function storedRows({ value, sampling, unit }: Verdict['evidence'][number]): number | null {
  if (value.state !== 'observed' || sampling.state !== 'sampled' || !['requests', 'errors', 'messages'].includes(unit)) return null;
  return Math.round(value.value / sampling.interval) || null;
}
/** Only a Worker has versions. A queue, a database or a bill is never given a release, however close in time one was. */
function bindingOf(v: Verdict, releases: ReleaseContext['releases']): VersionBinding | null {
  if (v.resourceKind !== 'worker') return null;
  const key = resourceKey(v);
  const history = Object.hasOwn(releases, key) ? releases[key] : undefined;
  return history && historyIsAbout(history, v) === 'yes' ? bindVersion(v.window, history) : { state: 'unbound', reason: 'history_unknown' };
}
function linkOf(v: Verdict, { releases, commits }: ReleaseContext): ReleaseLink | null {
  const bound = bindingOf(v, releases);
  return bound?.state === 'bound' && Object.hasOwn(commits, bound.ref) ? commits[bound.ref] ?? null : null;
}

/** What this module needs from the incident engine of #29: a check at its door. `admit` throws an error with a code when the record is refused. */
export interface ResourceObservationPort { admit(observation: ResourceObservation): void }
export type Handover = { sent: ResourceObservation[]; dropped: Record<string, number>; refused: Record<string, number>; /** Sent records of Workers without a release, by reason. The shared record has no field for it. */ unlinked: Record<string, number> };
/** Every verdict is sent, or counted with its reason. Nothing disappears. */
export function handOver(verdicts: readonly Verdict[], project: string, context: ReleaseContext, port: ResourceObservationPort): Handover {
  const out: Handover = { sent: [], dropped: {}, refused: {}, unlinked: {} }; const count = (of: Record<string, number>, code: string): void => { of[code] = (of[code] ?? 0) + 1; };
  for (const v of verdicts) {
    const o = toResourceObservation(v, project, context);
    if (!o) { count(out.dropped, v.evidence.length === 0 ? 'no-evidence' : 'no-signal'); continue; }
    try { port.admit(o); out.sent.push(o); if (v.resourceKind === 'worker' && o.release === null) { const b = bindingOf(v, context.releases); count(out.unlinked, b?.state === 'unbound' ? b.reason : 'commit_unknown'); } } catch (error) { count(out.refused, error instanceof AxalError ? error.code : 'UNKNOWN'); }
  }
  return out;
}
