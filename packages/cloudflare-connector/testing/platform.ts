/** A synthetic development account that can be changed. It has its own rules and shares no code with the planner. */
import { sha256, toUtc, type Clock, type Decision, type Draft } from '#shared';
import type { Rules } from '../../../src/coordination/index.ts';
import { actor, decision, POLICY, PROJECT } from '#test-support/records';
import type { Applied, Artifact, Change, MockExecutor, Plan, QueueSettings, StateRead, Step, Target, WorkerState } from '../operations/index.ts';

export type Fault =
  | 'refuse' // a clear no
  | 'lost_before' // the request never arrived
  | 'lost_after' // it worked, and the answer was lost
  | 'silent' // it says yes and does nothing
  | 'late' // it arrives after the caller has given up
  | 'crash_before' | 'crash_after'; // our own process dies
export const TARGET: Target = { account: 'dev-account', environment: 'development', resource: 'site-dev' };
export const QUEUE: QueueSettings = { batchSize: 10, maxRetries: 3, retryDelaySeconds: 30, deadLetterQueue: 'jobs-dlq' };

/** Stands for a build: the digest comes from the content, so the same source gives the same artifact. */
export const buildArtifact = (source: string): Artifact => ({ digest: sha256(`bundle\n${source}`), commitSha: sha256(`commit\n${source}`).slice(7, 47) });

export class MockPlatform implements MockExecutor {
  readonly kind = 'mock' as const;
  readonly #clock: Clock;
  state: WorkerState;
  /** Artifacts that start, answer, and fail their health check. */
  readonly unhealthy = new Set<string>();
  healthKnown = true;
  readonly applied: string[] = [];
  reads = 0;
  calls = 0;
  /** Fault for the nth call to `apply`, counted from 1. */
  faults = new Map<number, Fault>();
  /** Runs before the nth read, counted from 1. */
  beforeRead = new Map<number, () => void>();
  crashAtRead = 0;
  crashed: Promise<void>;
  #crash: () => void = () => {};
  #late: { due: number; step: Step; key: string }[] = [];
  constructor(clock: Clock) {
    this.#clock = clock;
    const first = buildArtifact('v0');
    this.state = { versions: [{ artifact: first, bindings: { DB: { type: 'd1', value: 'dev-db' }, JOBS: { type: 'queue', value: 'jobs' } }, durableObjectTag: 'v1' }], live: [{ artifact: first, percentage: 100 }], routes: ['dev.example.test/*'], queues: { jobs: QUEUE }, storage: ['uploads'] };
    this.crashed = this.#arm();
  }
  #arm(): Promise<void> { return new Promise((resolve) => { this.#crash = resolve; }); }
  /** A process that starts again. What the service holds stays. */
  restart(): void { this.crashed = this.#arm(); this.crashAtRead = 0; this.faults.clear(); }
  #die(): Promise<never> { this.#crash(); return new Promise<never>(() => {}); }

  async read(_target: Target): Promise<StateRead> {
    this.reads += 1;
    if (this.reads === this.crashAtRead) return this.#die();
    this.beforeRead.get(this.reads)?.();
    this.#arrive();
    return { state: structuredClone(this.state), observedAt: toUtc(this.#clock.nowMs()) };
  }
  async apply(_target: Target, step: Step, key: string): Promise<Applied> {
    this.calls += 1;
    this.#arrive();
    const fault = this.faults.get(this.calls);
    if (fault === 'refuse') return { outcome: 'refused', code: 'SERVICE_REFUSED' };
    if (fault === 'silent') return { outcome: 'applied' };
    if (fault === 'crash_before') return this.#die();
    if (fault === 'lost_before') throw new Error('connection refused');
    if (fault === 'late') { this.#late.push({ due: this.#clock.nowMs() + 90_000, step, key }); throw new Error('timeout'); }
    this.#do(step, key);
    if (fault === 'crash_after') return this.#die();
    if (fault === 'lost_after') throw new Error('connection reset');
    return { outcome: 'applied' };
  }
  async probe(_target: Target): Promise<{ artifactDigest: string | null; healthy: boolean | null }> {
    const [only, ...more] = this.state.live;
    const digest = only && more.length === 0 ? only.artifact.digest : null;
    return { artifactDigest: digest, healthy: this.healthKnown ? digest !== null && !this.unhealthy.has(digest) : null };
  }
  #arrive(): void { const now = this.#clock.nowMs(); const due = this.#late.filter((l) => l.due <= now); this.#late = this.#late.filter((l) => l.due > now); for (const l of due) this.#do(l.step, l.key); }
  #do(step: Step, key: string): void {
    this.applied.push(key);
    const s = this.state;
    if (step.action === 'upload_version') s.versions.unshift({ artifact: { ...step.artifact }, bindings: structuredClone(step.bindings), durableObjectTag: step.durableObjectTag });
    else if (step.action === 'deploy_version') { const v = s.versions.find((x) => x.artifact.digest === step.artifactDigest); if (!v) throw new Error('unknown version'); s.live = [{ artifact: { ...v.artifact }, percentage: 100 }]; }
    else if (step.action === 'set_routes') s.routes = step.routes.slice();
    else if (step.action === 'set_queue') { if (step.settings) s.queues[step.queue] = { ...step.settings }; else delete s.queues[step.queue]; }
    else s.storage.push(step.name);
  }
}

/** Decisions that count as signed in tests, and that can be revoked. */
export function people(clock: Clock): { rules: Rules; approve: (plan: { id: string; digest: string }, action: string, over?: Partial<Draft<'Decision'>>) => Decision; revoked: Set<string> } {
  const signed = new Set<string>(); const revoked = new Set<string>();
  const rules: Rules = { clock, policyVersion: POLICY, deciders: { mayDecide: (id) => id.startsWith('human:'), isAuthentic: (d) => signed.has(d.digest) && !revoked.has(d.digest) } };
  const approve = (plan: { id: string; digest: string }, action: string, over: Partial<Draft<'Decision'>> = {}): Decision => {
    const d = decision({ project: PROJECT, id: `dec_${sha256(`${plan.digest}${clock.nowMs()}`).slice(7, 39)}`, createdAt: toUtc(clock.nowMs()), actor: actor('human', 'approver-1'), subject: { rel: 'subject', kind: 'Artifact', id: plan.id, digest: plan.digest }, actions: [action], expiresAt: toUtc(clock.nowMs() + 86_400_000), requestedBy: 'agent:planner-1', ...over });
    signed.add(d.digest); return d;
  };
  return { rules, approve, revoked };
}
export const approvalOf = (p: ReturnType<typeof people>, plan: Plan, over: Partial<Draft<'Decision'>> = {}): Decision => p.approve(plan, plan.approval.action, over);
export const fullChange = (source: string): Change => ({ kind: 'worker.deploy', artifact: buildArtifact(source), routes: ['dev.example.test/*', 'dev-2.example.test/*'], queues: { jobs: { ...QUEUE, batchSize: 25 } } });
