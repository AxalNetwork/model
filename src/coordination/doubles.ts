/**
 * Offline stand-ins for Cloudflare services. They copy the documented behaviour that makes these
 * services hard to use safely, and the documented limits. They connect to nothing.
 */
import { AxalError, digestOf, sha256, type Clock } from '#shared';
import type { ObjectCreate } from './contracts.ts';
import type { ObjectPort } from './evidence.ts';
import type { Received } from './inbox.ts';
import type { QueuePort } from './outbox.ts';

const unavailable = (): never => { throw new AxalError('ADAPTER_UNAVAILABLE', 'the service is unavailable', { retryable: true }); };
/** 128 KB, less about 100 bytes of metadata. */
export const QUEUE_MAX_BYTES = 127_900;

type Queued = { id: string; body: string; attempts: number; sentAt: number; dueAt: number };
/**
 * Queues: at-least-once and unordered. Delivery is newest first, so any code that relies on order
 * fails here. `duplicate` delivers each message that many times.
 */
export class QueueDouble implements QueuePort {
  down = false;
  /** Accepts the message, then fails the call, like a connection that drops before the answer. */
  loseNextAnswer = false;
  duplicate = 1;
  messages: Queued[] = [];
  dead: Queued[] = [];
  readonly #clock: Clock;
  readonly #o: { maxRetries: number; retryDelayMs: number; retentionMs: number };
  constructor(clock: Clock, options: Partial<{ maxRetries: number; retryDelayMs: number; retentionMs: number }> = {}) {
    this.#clock = clock;
    this.#o = { maxRetries: 3, retryDelayMs: 30_000, retentionMs: 4 * 86_400_000, ...options };
  }
  async send(id: string, body: string): Promise<void> {
    if (this.down) unavailable();
    if (Buffer.byteLength(body) > QUEUE_MAX_BYTES) throw new AxalError('RECORD_TOO_LARGE', 'the message is too large');
    const at = this.#clock.nowMs();
    for (let i = 0; i < this.duplicate; i += 1) this.messages.push({ id, body, attempts: 0, sentAt: at, dueAt: at });
    if (this.loseNextAnswer) { this.loseNextAnswer = false; unavailable(); }
  }
  /** One round: everything due now, once. */
  deliver(receive: (body: string) => Received): string[] {
    if (this.down) return [];
    const at = this.#clock.nowMs();
    this.messages = this.messages.filter((m) => at - m.sentAt < this.#o.retentionMs);
    this.dead = this.dead.filter((m) => at - m.sentAt < this.#o.retentionMs);
    const due = this.messages.filter((m) => m.dueAt <= at).reverse();
    this.messages = this.messages.filter((m) => m.dueAt > at);
    return due.map((m) => {
      const result = receive(m.body);
      if (result.action === 'retry') {
        if (m.attempts >= this.#o.maxRetries) this.dead.push({ ...m, sentAt: at });
        else this.messages.push({ ...m, attempts: m.attempts + 1, dueAt: at + this.#o.retryDelayMs });
      }
      return result.code;
    });
  }
}

/** R2: create-only writes, no object versions, and bucket locks that refuse overwrite and delete. */
export class BucketDouble implements ObjectPort {
  down = false;
  loseNextAnswer = false;
  readonly objects = new Map<string, { bytes: Uint8Array; at: number }>();
  readonly #clock: Clock;
  readonly #lockMs: number;
  constructor(clock: Clock, lockMs = 0) { this.#clock = clock; this.#lockMs = lockMs; }
  async create(request: ObjectCreate, bytes: Uint8Array): Promise<'created' | 'exists'> {
    if (this.down) unavailable();
    if (sha256(bytes) !== request.contentDigest || !request.objectKey.endsWith(request.contentDigest.slice('sha256:'.length))) throw new AxalError('DIGEST_MISMATCH', 'the key, digest and bytes disagree');
    if (this.objects.has(request.objectKey)) return 'exists';
    this.objects.set(request.objectKey, { bytes, at: this.#clock.nowMs() });
    if (this.loseNextAnswer) { this.loseNextAnswer = false; unavailable(); }
    return 'created';
  }
  async get(key: string): Promise<Uint8Array | null> { return this.down ? unavailable() : this.objects.get(key)?.bytes ?? null; }
  async delete(key: string): Promise<'deleted' | 'locked'> {
    if (this.down) unavailable();
    const object = this.objects.get(key);
    if (object && this.#clock.nowMs() - object.at < this.#lockMs) return 'locked';
    this.objects.delete(key);
    return 'deleted';
  }
  async list(prefix: string): Promise<string[]> { return this.down ? unavailable() : [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort(); }
}

/** A Durable Object as a fence: one instance per resource, one call at a time, numbers that only rise. */
export class FenceDouble {
  readonly #grants = new Map<string, { fence: number; expiresAt: number }>();
  readonly #clock: Clock;
  constructor(clock: Clock) { this.#clock = clock; }
  grant(resource: string, ttlMs: number): number {
    const last = this.#grants.get(resource);
    if (last && last.expiresAt > this.#clock.nowMs()) throw new AxalError('LEASE_HELD', 'the resource is leased', { retryable: true });
    const fence = (last?.fence ?? 0) + 1;
    this.#grants.set(resource, { fence, expiresAt: this.#clock.nowMs() + ttlMs });
    return fence;
  }
  refusal(resource: string, fence: number): 'STALE_FENCE' | 'LEASE_EXPIRED' | null {
    const last = this.#grants.get(resource);
    if (last?.fence !== fence) return 'STALE_FENCE';
    return last.expiresAt > this.#clock.nowMs() ? null : 'LEASE_EXPIRED';
  }
}

/**
 * Workflows as checkpoints: a finished step is not repeated, an unfinished one is, and state is
 * deleted after the retention period. Started again after that, it would repeat every effect, so it
 * refuses instead.
 */
export class CheckpointDouble {
  readonly #instances = new Map<string, { steps: Map<string, { input: string; output: unknown }>; startedAt: number }>();
  readonly #clock: Clock;
  readonly #retentionMs: number;
  constructor(clock: Clock, retentionMs = 7 * 86_400_000) { this.#clock = clock; this.#retentionMs = retentionMs; }
  start(id: string): 'started' | 'resumed' {
    const known = this.#instances.get(id);
    if (known) return this.#clock.nowMs() - known.startedAt < this.#retentionMs ? 'resumed' : this.#expired();
    this.#instances.set(id, { steps: new Map(), startedAt: this.#clock.nowMs() });
    return 'started';
  }
  async step<T>(id: string, name: string, input: unknown, work: () => Promise<T>): Promise<T> {
    if (this.start(id) === 'started') { this.#instances.delete(id); throw new AxalError('NOT_FOUND', 'start the instance first'); }
    const steps = this.#instances.get(id)?.steps as Map<string, { input: string; output: unknown }>;
    const done = steps.get(name);
    if (done) {
      if (done.input !== digestOf(input)) throw new AxalError('DIGEST_CONFLICT', 'this step already ran with other input');
      return done.output as T;
    }
    const output = await work();
    steps.set(name, { input: digestOf(input), output });
    return output;
  }
  #expired(): never { throw new AxalError('CHECKPOINT_EXPIRED', 'the saved steps are gone; reconcile before running again'); }
}
