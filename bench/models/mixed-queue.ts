/**
 * An experiment for #144 and no part of the gateway: a short queue in front of it, instead of the immediate refusal
 * that is in force. Nothing in `src/` uses it, and only measurements of a real machine can justify a change.
 */
import { AxalError } from '#shared';

export type Started = { status: string; code?: string; retryable?: boolean };
export type Waiting<R extends Started> = {
  id: string; /** Whose work it is. Every task gets its share. */ taskId: string;
  /** Latest useful end, and how long the work takes at least. Work that cannot end in time is not started. */ deadlineMs: number; expectedMs: number;
  /** Does it need memory that this machine has to free first? Work for a running server does not. */ needsRoom: boolean;
  /** Names the exact model and settings now. When that changed while the work waited, it is refused. Nothing takes another model instead. */ pin: () => string | null;
  /** Asks the gateway, which checks permission, rights, price and budget again. */ start: (signal: AbortSignal) => Promise<R>;
  signal: AbortSignal;
  /** For `ReserveQueue`. Somebody waits for `interactive` work. Without a lane, work is interactive. */ lane?: 'interactive' | 'background';
  /** For `ReserveQueue`. Work of one kind is taken to last as long as earlier work of it. */ kind?: string;
  /** For `ReserveQueue`. True when the interactive model still fits into the memory beside this work. */ spares?: () => boolean;
};
export type QueueLimits = { maxWaiting: number; maxPerTask: number; /** After this wait for memory, nothing else that needs memory starts before the oldest such work. Waiting for a busy model blocks nobody. */ patienceMs: number };
export type QueueCode = 'QUEUE_FULL' | 'TOO_LATE' | 'PIN_CHANGED' | 'CANCELLED';
export type QueueResult<R> = { by: 'gateway'; result: R; waitedMs: number } | { by: 'queue'; code: QueueCode; waitedMs: number };
type Item<R extends Started> = Waiting<R> & { seq: number; since: number; pinned: string | null; trying: boolean; short: boolean; done: (r: QueueResult<R>) => void; broke: (e: unknown) => void };

/** What a caller of either queue needs. */
export interface Admission<R extends Started> { submit(w: Waiting<R>): Promise<QueueResult<R>>; wake(): void; readonly longest: number }
const NO_ROOM = new Set(['MODEL_BUSY', 'INSUFFICIENT_MEMORY']);

export class MixedQueue<R extends Started> implements Admission<R> {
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

export type ReserveLimits = QueueLimits & {
  /** Background work that runs at once. Each such call slows an answer down, also when the memory is enough for both. */ backgroundSlots: number;
  /** The highest share of the time that background work may keep the interactive model out of the memory, in parts per million. */ exclusivePpm: number;
  /** After this wait, new answers that need memory stop starting until the oldest such work has started. */ drainAfterMs: number;
};
type Held<R extends Started> = Item<R> & { exclusive: boolean; /** The gateway had no room. It is asked again when something ended. */ bounced: boolean };
/** This many earlier durations of a kind are kept, and the work is taken to last as long as the third quarter of them. */
const KEPT = 32;

/**
 * The third way of #226, also an experiment only. Answers that somebody waits for start first. Background work gets few
 * places, and work that would push the interactive model out of the memory gets a share of the time: it starts after a
 * wait, when nobody waits for an answer, and then rests in proportion to how long it ran. Its wait has an end too,
 * because after `drainAfterMs` no new answer starts before it. A running call is never stopped, and the gateway checks
 * memory, permission, rights, price and budget of each start as always.
 */
export class ReserveQueue<R extends Started> implements Admission<R> {
  readonly #limits: ReserveLimits; readonly #now: () => number; readonly #at: (ms: number, run: () => void) => void;
  #items: Held<R>[] = []; #seq = 0; #planned = false; /** Before this time, no work starts that pushes the interactive model out. */ #restUntil = 0;
  readonly #served = new Map<string, number>(); readonly #took = new Map<string, number[]>();
  longest = 0;
  constructor(limits: ReserveLimits, now: () => number, at: (ms: number, run: () => void) => void) {
    if (!(limits.exclusivePpm > 0 && limits.exclusivePpm < 1e6) || limits.backgroundSlots < 1) throw new AxalError('CONFIG_INVALID', 'background work needs a place and a share between nothing and everything');
    this.#limits = limits; this.#now = now; this.#at = at;
  }

  submit(w: Waiting<R>): Promise<QueueResult<R>> {
    const { maxWaiting, maxPerTask, patienceMs, drainAfterMs } = this.#limits; const waiting = this.#items.filter((i) => !i.trying);
    // Background work may fill one half of the places, so a burst of it never closes the queue for an answer.
    const background = w.lane === 'background', most = background ? Math.ceil(maxWaiting / 2) : maxWaiting, same = background ? waiting.filter((i) => i.lane === 'background') : waiting;
    if (same.length >= most || waiting.length >= maxWaiting || waiting.filter((i) => i.taskId === w.taskId && i.lane === w.lane).length >= maxPerTask) return Promise.resolve({ by: 'queue', code: 'QUEUE_FULL', waitedMs: 0 });
    return new Promise((done, broke) => {
      const now = this.#now(), item: Held<R> = { ...w, seq: this.#seq += 1, since: now, pinned: w.pin(), trying: false, short: false, exclusive: false, bounced: false, done, broke };
      this.#items.push(item); this.longest = Math.max(this.longest, waiting.length + 1);
      w.signal.addEventListener('abort', () => { if (!item.trying) this.#leave(item, 'CANCELLED'); }, { once: true });
      this.#at(Math.max(now, w.deadlineMs - w.expectedMs + 1), () => this.#soon());
      if (background && w.needsRoom) for (const wait of [patienceMs, drainAfterMs]) this.#at(now + wait, () => this.wake());
      this.#soon();
    });
  }
  wake(): void { for (const i of this.#items) i.bounced = false; this.#soon(); }

  #soon(): void { if (this.#planned) return; this.#planned = true; this.#at(this.#now(), () => { this.#planned = false; this.#pump(); }); }
  #leave(item: Held<R>, code: QueueCode): void {
    if (!this.#items.includes(item)) return;
    this.#items = this.#items.filter((i) => i !== item);
    item.done({ by: 'queue', code, waitedMs: this.#now() - item.since });
    // It may have been the work that the others waited for.
    this.#soon();
  }
  /**
   * How long this work will take, going by earlier work of its kind. It is never taken to need more than half of the time
   * that it had at first. So fresh work always gets its try, and one slow hour cannot shut a kind out for good.
   */
  #expected(i: Held<R>): number {
    const took = [...(this.#took.get(i.kind ?? '') ?? [])].sort((a, b) => a - b);
    return took.length === 0 ? i.expectedMs : Math.max(i.expectedMs, Math.min(took[Math.floor(took.length * 0.75)]!, (i.deadlineMs - i.since) / 2));
  }
  #pump(): void {
    const now = this.#now(), { patienceMs, drainAfterMs, backgroundSlots } = this.#limits;
    for (const i of [...this.#items]) if (!i.trying) {
      if (i.signal.aborted) this.#leave(i, 'CANCELLED');
      else if (now + this.#expected(i) > i.deadlineMs) this.#leave(i, 'TOO_LATE');
      else if (i.pinned === null || i.pin() !== i.pinned) this.#leave(i, 'PIN_CHANGED');
    }
    // Running work, and work that comes earlier in the same task, counts as served already. So a task that asks twice at once does not get both places.
    const served = new Map(this.#served), turn = new Map<Held<R>, number>(), take = (i: Held<R>): void => { turn.set(i, served.get(i.taskId) ?? 0); served.set(i.taskId, turn.get(i)! + Math.max(1, this.#expected(i))); };
    for (const i of this.#items) if (i.trying) take(i);
    const waiting = this.#items.filter((i) => !i.trying && !i.bounced).sort((a, b) => a.deadlineMs - b.deadlineMs || a.seq - b.seq);
    for (const i of waiting) take(i);
    const order = waiting.sort((a, b) => turn.get(a)! - turn.get(b)! || a.deadlineMs - b.deadlineMs || a.seq - b.seq);
    const answers = order.filter((i) => i.lane !== 'background'), background = order.filter((i) => i.lane === 'background');
    const busy = (test: (i: Held<R>) => boolean): number => this.#items.filter((i) => i.trying && test(i)).length;
    const pushes = (i: Held<R>): boolean => i.needsRoom && i.spares?.() === false;

    // The oldest of these, so that no amount of younger work keeps it back.
    const next = background.filter(pushes).sort((a, b) => a.seq - b.seq)[0];
    const due = next && now >= this.#restUntil && now - next.since >= patienceMs && busy((i) => i.exclusive) === 0 ? next : null;
    const drain = due !== null && now - due.since >= drainAfterMs;
    if (!drain) for (const i of answers) void this.#try(i, false);
    else for (const i of answers) if (!i.needsRoom) void this.#try(i, false);
    if (due && busy((i) => i.lane !== 'background' && i.needsRoom) === 0) void this.#try(due, true);
    // Work that leaves the interactive model alone needs no turn, only a place.
    let free = backgroundSlots - busy((i) => i.lane === 'background');
    for (const i of background) { if (free <= 0) break; if (i.trying || pushes(i)) continue; free -= 1; void this.#try(i, false); }
  }
  async #try(item: Held<R>, exclusive: boolean): Promise<void> {
    item.trying = true; item.exclusive = exclusive; const began = this.#now();
    let result: R;
    try { result = await item.start(item.signal); } catch (error) { this.#items = this.#items.filter((i) => i !== item); this.#rest(item, began); item.broke(error); this.wake(); return; }
    item.trying = false;
    if (result.status === 'refused' && result.retryable === true && NO_ROOM.has(result.code ?? '') && !item.signal.aborted) {
      item.bounced = true;
      // There is no room although no answer is running, for example because a model does not end. Answers go on, and this tries again later.
      if (exclusive) { item.exclusive = false; this.#restFor(this.#limits.patienceMs); }
      // Its place is free for other work. A refusal of one busy model says nothing about the next one.
      this.#soon(); return;
    }
    const now = this.#now(), lasted = now - began;
    // Work that ran until its deadline counts as well. Without it, only the quick work would be remembered.
    if (result.status === 'completed' || (lasted > 0 && now >= item.deadlineMs)) this.#took.set(item.kind ?? '', [...(this.#took.get(item.kind ?? '') ?? []), lasted].slice(-KEPT));
    this.#rest(item, began);
    this.#served.set(item.taskId, (this.#served.get(item.taskId) ?? 0) + lasted);
    this.#items = this.#items.filter((i) => i !== item);
    item.done({ by: 'gateway', result, waitedMs: began - item.since });
    this.wake();
  }
  #rest(item: Held<R>, began: number): void { if (item.exclusive) this.#restFor(Math.ceil(((this.#now() - began) * (1e6 - this.#limits.exclusivePpm)) / this.#limits.exclusivePpm)); }
  #restFor(ms: number): void { this.#restUntil = Math.max(this.#restUntil, this.#now() + ms); this.#at(this.#restUntil, () => this.wake()); }
}
