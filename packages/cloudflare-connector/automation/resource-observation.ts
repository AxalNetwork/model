import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { bindVersion, type ReleaseHistory, type UnknownReason } from '../observations/index.ts';
import { resourceKey, type Verdict } from './detect.ts';

/**
 * One judgement about one resource, `axal.resource-observation/1`, as agreed with Session 03 (#29).
 * Session 03 owns the record. This is a copy of its fields until it is published, then import it.
 */
export type ResourceObservation = {
  schemaVersion: 'axal.resource-observation/1';
  project: string; account: string; resource: string; resourceKind: string; environment: Verdict['environment'];
  signal: ResourceSignal; comparison: Verdict['kind']; status: 'normal' | 'anomaly' | 'unknown';
  value: number | null; lowerBound: number | null; threshold: number | null; samples: number;
  windowFrom: string; windowTo: string; receivedAt: string; staleAt: string;
  ruleDigest: string; evidenceDigest: Sha256Digest; completeness: 'complete' | 'partial'; gap: ResourceGap | null; attribution: 'direct' | 'shared'; source: 'cloudflare-metric';
  /** A link and never part of the identity. Null unless a deployment record shows that this commit had all the traffic. */
  release: ReleaseLink | null;
};
export type ReleaseLink = { repository: string; releaseSha: string; evidenceDigest: string };
export const RESOURCE_SIGNALS = ['worker-error-share', 'worker-exceeded-resources', 'worker-cpu', 'http-server-errors', 'queue-dead-letters', 'queue-backlog-age', 'database-slow', 'ai-cost', 'build-failed', 'billing-cost'] as const;
export type ResourceSignal = (typeof RESOURCE_SIGNALS)[number];
export type ResourceGap = 'access-lost' | 'rate-limited' | 'transport-error' | 'malformed' | 'partial-read' | 'outside-retention' | 'not-collected' | 'sampled-out' | 'result-unusable' | 'stale';
const SIGNAL: Readonly<Record<string, ResourceSignal>> = {
  'worker.error_share': 'worker-error-share', 'worker.exceeded_resources': 'worker-exceeded-resources', 'worker.cpu': 'worker-cpu', 'http.server_errors': 'http-server-errors', 'queue.dead_letters': 'queue-dead-letters', 'queue.backlog_age': 'queue-backlog-age', 'd1.slow': 'database-slow', 'ai.cost': 'ai-cost', 'build.failed': 'build-failed', 'billing.cost': 'billing-cost',
};
const GAP: Readonly<Record<Uppercase<UnknownReason> | 'STALE' | 'WINDOW_TOO_OLD' | 'SAMPLE_TOO_SMALL' | 'TOTAL_UNKNOWN' | 'TOO_LITTLE_HISTORY', ResourceGap>> = {
  NO_ROWS: 'not-collected', GAPS: 'partial-read', UNSETTLED: 'partial-read', NOT_ELIGIBLE: 'not-collected', OUT_OF_RETENTION: 'outside-retention', RATE_LIMITED: 'rate-limited', BUDGET_EXHAUSTED: 'rate-limited', PERMISSION_DENIED: 'access-lost', TRUNCATED: 'partial-read', MALFORMED: 'malformed', INCONSISTENT: 'result-unusable', FOREIGN_ROWS: 'malformed', TRANSPORT_FAILED: 'transport-error', COST_NOT_AVAILABLE: 'not-collected', NOT_APPLICABLE: 'not-collected',
  STALE: 'stale', WINDOW_TOO_OLD: 'stale', SAMPLE_TOO_SMALL: 'sampled-out', TOTAL_UNKNOWN: 'partial-read', TOO_LITTLE_HISTORY: 'not-collected',
};

/** What is known about deployments: the history of a Worker, and which commit each version was built from. */
export type ReleaseContext = { releases: Readonly<Record<string, ReleaseHistory>>; /** By version reference. Only from a verified deployment record. */ commits: Readonly<Record<string, ReleaseLink>> };

/** Null when the rule has no place in the record. Nothing else is dropped: development, shared and unbound resources have one here. */
export function toResourceObservation(v: Verdict, project: string, context: ReleaseContext): ResourceObservation | null {
  const signal = Object.hasOwn(SIGNAL, v.rule) ? SIGNAL[v.rule] : undefined; const [now] = v.evidence;
  if (!signal || !now) return null;
  const gap = v.state === 'unknown' ? GAP[v.reason as keyof typeof GAP] ?? 'result-unusable' : now.value.state === 'unknown' ? GAP[now.value.reason.toUpperCase() as keyof typeof GAP] : null;
  return {
    schemaVersion: 'axal.resource-observation/1', project, account: v.account, resource: v.resource, resourceKind: v.resourceKind, environment: v.environment, signal, comparison: v.kind, status: v.state,
    // A number that decides nothing is not passed on as if it did.
    value: v.state !== 'unknown' && now.value.state === 'observed' ? now.value.value : null, lowerBound: now.value.state === 'unknown' ? now.value.lowerBound : null, threshold: v.threshold,
    samples: now.value.state !== 'observed' ? 0 : now.sampling.state === 'sampled' ? Math.max(1, Math.round(now.value.value / now.sampling.interval)) : Math.max(1, Math.round(now.completeness.seenBuckets ?? 1)),
    windowFrom: v.window.from, windowTo: v.window.to, receivedAt: now.freshness.readAt, staleAt: v.evidence.map((o) => o.freshness.staleAt).sort()[0] ?? now.freshness.staleAt,
    ruleDigest: v.ruleDigest, evidenceDigest: digestOf(v.evidence), completeness: gap === null ? 'complete' : 'partial', gap, attribution: v.evidence.some((o) => o.attribution.state === 'shared') ? 'shared' : 'direct', source: 'cloudflare-metric', release: linkOf(v, context),
  };
}
/** Only a Worker has versions. A queue, a database or a bill is never given a release, however close in time one was. */
function linkOf(v: Verdict, { releases, commits }: ReleaseContext): ReleaseLink | null {
  const key = resourceKey(v); const history = v.resourceKind === 'worker' && Object.hasOwn(releases, key) ? releases[key] : undefined;
  const bound = history ? bindVersion(v.window, history) : null;
  return bound?.state === 'bound' && Object.hasOwn(commits, bound.ref) ? commits[bound.ref] ?? null : null;
}

/** What this module needs from the incident engine of #29: a check at its door. `admit` throws an error with a code when the record is refused. */
export interface ResourceObservationPort { admit(observation: ResourceObservation): void }
export type Handover = { sent: ResourceObservation[]; dropped: Record<string, number>; refused: Record<string, number> };
/** Every verdict is sent, or counted with its reason. Nothing disappears. */
export function handOver(verdicts: readonly Verdict[], project: string, context: ReleaseContext, port: ResourceObservationPort): Handover {
  const out: Handover = { sent: [], dropped: {}, refused: {} }; const count = (of: Record<string, number>, code: string): void => { of[code] = (of[code] ?? 0) + 1; };
  for (const v of verdicts) {
    const o = toResourceObservation(v, project, context);
    if (!o) { count(out.dropped, v.evidence.length === 0 ? 'no-evidence' : 'no-signal'); continue; }
    try { port.admit(o); out.sent.push(o); } catch (error) { count(out.refused, error instanceof AxalError ? error.code : 'UNKNOWN'); }
  }
  return out;
}
