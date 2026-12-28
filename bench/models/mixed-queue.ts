/**
 * An experiment for #144 and no part of the gateway: a short queue in front of it, instead of the immediate refusal
 * that is in force. Nothing in `src/` uses it, and only measurements of a real machine can justify a change.
 */
export type Started = { status: string; code?: string; retryable?: boolean };
export type Waiting<R extends Started> = {
  id: string; /** Whose work it is. Every task gets its share. */ taskId: string;
  /** Latest useful end, and how long the work takes at least. Work that cannot end in time is not started. */ deadlineMs: number; expectedMs: number;
  /** Does it need memory that this machine has to free first? Work for a running server does not. */ needsRoom: boolean;
  /** Names the exact model and settings now. When that changed while the work waited, it is refused. Nothing takes another model instead. */ pin: () => string | null;
  /** Asks the gateway, which checks permission, rights, price and budget again. */ start: (signal: AbortSignal) => Promise<R>;
  signal: AbortSignal;
};
export type QueueLimits = { maxWaiting: number; maxPerTask: number; /** After this wait for memory, nothing else that needs memory starts before the oldest such work. Waiting for a busy model blocks nobody. */ patienceMs: number };
export type QueueCode = 'QUEUE_FULL' | 'TOO_LATE' | 'PIN_CHANGED' | 'CANCELLED';
export type QueueResult<R> = { by: 'gateway'; result: R; waitedMs: number } | { by: 'queue'; code: QueueCode; waitedMs: number };
type Item<R extends Started> = Waiting<R> & { seq: number; since: number; pinned: string | null; trying: boolean; short: boolean; done: (r: QueueResult<R>) => void; broke: (e: unknown) => void };

const NO_ROOM = new Set(['MODEL_BUSY', 'INSUFFICIENT_MEMORY']);

export class MixedQueue<R extends Started> {
  readonly #limits: QueueLimits; readonly #now: () => number; readonly #at: (ms: number, run: () => void) => void;
  #items: Item<R>[] = []; #seq = 0; #planned = false;
  /** Time that each task got. The task with the least goes first, so a long one cannot push out the others. */
  readonly #served = new Map<string, number>();
  longest = 0;
  /** `at` runs something at a time of the same clock as `now`. */
  constructor(limits: QueueLimits, now: () => number, at: (ms: number, run: () => void) => void) { this.#limits = limits; this.#now = now; this.#at = at; }

  submit(w: Waiting<R>): Promise<QueueResult<R>> {
    const { maxWaiting, maxPerTask } = this.#limits;
    if (this.#items.length >= maxWaiting || this.#items.filter((i) => i.taskId === w.taskId).length >= maxPerTask) return Promise.resolve({ by: 'queue', code: 'QUEUE_FULL', waitedMs: 0 });
    return new Promise((done, broke) => {
      const item: Item<R> = { ...w, seq: this.#seq += 1, since: this.#now(), pinned: w.pin(), trying: false, short: false, done, broke };
      this.#items.push(item); this.longest = Math.max(this.longest, this.#items.length);
      w.signal.addEventListener('abort', () => { if (!item.trying) this.#leave(item, 'CANCELLED'); }, { once: true });
      // It is told as soon as it is too late, and not when the next work ends.
      this.#at(Math.max(this.#now(), w.deadlineMs - w.expectedMs + 1), () => this.#soon());
      this.#soon();
    });
  }
  /** Something ended, so there may be room. The host calls it too when a model was unloaded elsewhere. */
  wake(): void { this.#soon(); }

  #soon(): void { if (this.#planned) return; this.#planned = true; this.#at(this.#now(), () => { this.#planned = false; this.#pump(); }); }
  #leave(item: Item<R>, code: QueueCode): void {
    if (!this.#items.includes(item)) return;
    this.#items = this.#items.filter((i) => i !== item);
    item.done({ by: 'queue', code, waitedMs: this.#now() - item.since });
  }
  #pump(): void {
    const now = this.#now();
    for (const i of [...this.#items]) if (!i.trying) {
      if (i.signal.aborted) this.#leave(i, 'CANCELLED');
      else if (now + i.expectedMs > i.deadlineMs) this.#leave(i, 'TOO_LATE');
      else if (i.pinned === null || i.pin() !== i.pinned) this.#leave(i, 'PIN_CHANGED');
    }
    const served = (i: Item<R>): number => this.#served.get(i.taskId) ?? 0;
    const order = this.#items.filter((i) => !i.trying).sort((a, b) => served(a) - served(b) || a.deadlineMs - b.deadlineMs || a.seq - b.seq);
    const oldest = order.filter((i) => i.needsRoom && i.short).sort((a, b) => a.seq - b.seq)[0];
    const blocked = oldest && now - oldest.since >= this.#limits.patienceMs ? oldest : null;
    for (const i of order) if (!blocked || i === blocked || !i.needsRoom) void this.#try(i);
  }
  async #try(item: Item<R>): Promise<void> {
    item.trying = true; const began = this.#now();
    let result: R;
    try { result = await item.start(item.signal); } catch (error) { this.#items = this.#items.filter((i) => i !== item); item.broke(error); this.#soon(); return; }
    item.trying = false;
    // The gateway refused before it reserved anything, so the work can wait on.
    if (result.status === 'refused' && result.retryable === true && NO_ROOM.has(result.code ?? '') && !item.signal.aborted) { item.short = result.code === 'INSUFFICIENT_MEMORY'; return; }
    this.#served.set(item.taskId, (this.#served.get(item.taskId) ?? 0) + this.#now() - began);
    this.#items = this.#items.filter((i) => i !== item);
    item.done({ by: 'gateway', result, waitedMs: began - item.since });
    this.#soon();
  }
}
