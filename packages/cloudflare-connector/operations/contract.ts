/** Typed plans for Cloudflare changes (#34). A plan is data. It holds no command, script or credential. */
import type { Environment } from '../observations/index.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** What runs: a build, named by its content and its commit. */
export type Artifact = { digest: string; commitSha: string };
export type Binding = { type: 'd1' | 'kv' | 'r2' | 'queue' | 'secret_ref' | 'text' | 'ai'; /** Alias of the resource, or the text itself. */ value: string };
export type QueueSettings = { batchSize: number; maxRetries: number; retryDelaySeconds: number; deadLetterQueue: string | null };

/** The configuration of one Worker and what hangs on it. Aliases only. */
export type WorkerState = {
  /** Versions that can be deployed, newest first. Cloudflare keeps the newest 100. */
  versions: { artifact: Artifact; bindings: Record<string, Binding>; durableObjectTag: string | null }[];
  live: { artifact: Artifact; percentage: number }[];
  routes: string[];
  queues: Record<string, QueueSettings>;
  storage: string[];
};

export type Change =
  | { kind: 'worker.deploy'; artifact: Artifact; bindings?: Record<string, Binding>; durableObjectTag?: string | null; routes?: string[]; queues?: Record<string, QueueSettings> }
  | { kind: 'worker.promote'; artifactDigest: string }
  | { kind: 'worker.rollback'; artifactDigest: string }
  | { kind: 'binding.set'; name: string; binding: Binding; artifact: Artifact }
  | { kind: 'route.set'; routes: string[]; customDomain: boolean }
  | { kind: 'queue.set'; queue: string; settings: QueueSettings }
  | { kind: 'storage.create'; name: string }
  /** Below: planned and previewed, never executed. */
  | { kind: 'database.migrate'; files: { name: string; digest: string; additive: boolean }[]; oldCodeCompatible: 'yes' | 'no' | 'unknown' }
  | { kind: 'database.restore'; to: string }
  | { kind: 'dns.set'; host: string; record: string; proxied: boolean }
  | { kind: 'access.set'; host: string; policy: 'allow' | 'deny' | 'bypass' | 'non_identity' }
  | { kind: 'waf.set'; phase: string; action: string }
  | { kind: 'secret.set'; name: string }
  | { kind: 'resource.delete'; name: string };
export type ChangeKind = Change['kind'];

export type Step =
  | { action: 'upload_version'; artifact: Artifact; bindings: Record<string, Binding>; durableObjectTag: string | null }
  | { action: 'deploy_version'; artifactDigest: string }
  | { action: 'set_routes'; routes: string[] }
  | { action: 'set_queue'; queue: string; settings: QueueSettings | null }
  | { action: 'create_storage'; name: string };
export type PlannedStep = { do: Step; /** Null when nothing may undo it: the leftover is reported. */ undo: Step | null; /** Digest of the live state that must exist after this step. */ after: string };

export type Target = { account: string; environment: Environment; resource: string };
export type Difference = { path: string; before: Json; after: Json };
export type Recovery = { mode: 'rollback' | 'compensate' | 'stop'; note: string };
export type Postcondition = 'live_state_matches' | 'artifact_serves' | 'health_ok';
export type Execution = { mode: 'mock' } | { mode: 'disabled'; reasons: string[] };

export type Plan = {
  schemaVersion: 'axal.cloudflare.plan/1'; kind: 'Artifact'; id: string; digest: string; project: string;
  change: Change; target: Target; owner: string; createdAt: string; requestedBy: string;
  impact: 'low' | 'high' | 'irreversible';
  previous: { digest: string; observedAt: string };
  desired: { digest: string };
  difference: Difference[];
  artifact: Artifact | null;
  preconditions: string[]; steps: PlannedStep[]; postconditions: Postcondition[]; recovery: Recovery;
  approval: { action: string; maxAgeMs: number };
  execution: Execution;
  handoff: Handoff | null;
};
/** Production goes through StudioOS's own release. This says what to give it and starts nothing. */
export type Handoff = { repository: string; workflow: string; environment: string; commitSha: string; requiredChecks: string[]; mergeChecks: string[]; notes: string[] };

export type StateRead = { state: WorkerState; observedAt: string };
export type Applied = { outcome: 'applied' } | { outcome: 'refused'; code: string };
/**
 * Changes a synthetic account. `kind` is the literal `mock` on purpose: there is no type for a live
 * executor, and adding one needs its own issue and review. `apply` throws when the outcome is not known.
 */
export interface MockExecutor {
  readonly kind: 'mock';
  read(target: Target): Promise<StateRead>;
  apply(target: Target, step: Step, key: string): Promise<Applied>;
  probe(target: Target): Promise<{ artifactDigest: string | null; healthy: boolean | null }>;
}
