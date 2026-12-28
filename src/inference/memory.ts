import type { ModelAdapter } from './contract.ts';
import type { HostMemory, HostTicket } from './host-memory.ts';
import type { ModelEntry } from './registry.ts';

type Resident = { entry: ModelEntry; adapter: ModelAdapter; active: number; usedAt: number; closing: boolean; opening: boolean; /** A call has ended, so a reading of free memory already counts it. */ loaded: boolean; ticket: HostTicket | null; /** Calls that nobody waits for and that have not come back. */ given: Set<Release>; /** It was ended after its last call began. */ gone: boolean };

/** Ends one call. `false`: the call never reached the runtime. */
export type Release = (used?: boolean) => void;

/** Admits models into one machine's memory. Memory of another machine never counts. */
export class MemoryGovernor {
  readonly #capacity: number;
  readonly #resident = new Map<string, Resident>();
  #tick = 0;
  readonly #freeBytes: (() => number | null) | undefined;
  readonly #host: HostMemory | undefined;
  readonly #calls = new WeakMap<Release, Resident>();
  /**
   * `freeBytes` reads what the machine has left now. Without it, only the planned capacity counts. `host` is the account
   * of all programs on this machine. Without it, this governor knows only its own models.
   */
  constructor(capacityBytes: number, freeBytes?: () => number | null, host?: HostMemory) { this.#capacity = capacityBytes; this.#freeBytes = freeBytes; this.#host = host; }

  /** Other programs use memory too. A model that this process has to load needs its peak free now, and an unreadable machine has none. */
  #pressed(adapter: ModelAdapter): boolean {
    if (!this.#freeBytes || !adapter.managed) return false;
    let free: number | null = null;
    try { free = this.#freeBytes(); } catch { /* No reading. */ }
    const coming = [...this.#resident.values()].filter((r) => r.adapter.managed && !r.loaded).reduce((n, r) => n + r.entry.memory.peakBytes, 0);
    // `coming` holds this model as well.
    return !((free ?? -1) >= coming);
  }

  /**
   * Counts the full peak of every loaded model, idle or not. Closes idle managed models, oldest first,
   * when that makes room. Returns a release function, or the reason for refusal.
   */
  async acquire(entry: ModelEntry, adapter: ModelAdapter): Promise<Release | 'MODEL_BUSY' | 'INSUFFICIENT_MEMORY'> {
    let slot = this.#resident.get(entry.id);
    if (slot && (slot.closing || slot.opening || slot.active >= entry.parallel)) return 'MODEL_BUSY';
    if (!slot) {
      const others = [...this.#resident.values()];
      const evict: Resident[] = [];
      let used = others.reduce((n, r) => n + r.entry.memory.peakBytes, 0);
      const tickets = (): HostTicket[] => evict.flatMap((r) => r.ticket ?? []);
      const fits = (): boolean => used + entry.memory.peakBytes <= this.#capacity && (this.#host?.fits(entry, adapter, tickets()) ?? true);
      for (const r of others.filter((o) => o.active === 0 && !o.closing && o.adapter.managed && !this.#host?.shared(o.adapter)).sort((a, b) => a.usedAt - b.usedAt)) {
        if (fits()) break;
        evict.push(r);
        used -= r.entry.memory.peakBytes;
      }
      if (!fits()) return 'INSUFFICIENT_MEMORY';
      slot = { entry, adapter, active: 0, usedAt: 0, closing: false, opening: true, loaded: false, ticket: null, given: new Set(), gone: false };
      // Reserved before the first await, so a concurrent call sees both the new model and the old ones.
      this.#resident.set(entry.id, slot);
      slot.active += 1;
      const ended: Resident[] = [];
      for (const r of evict) r.closing = true;
      for (const r of evict) {
        try { await r.adapter.close(); } catch { slot.active -= 1; this.#resident.delete(entry.id); for (const e of evict) e.closing = false; for (const e of ended) e.ticket?.release(); return 'INSUFFICIENT_MEMORY'; }
        this.#resident.delete(r.entry.id);
        ended.push(r);
      }
      // Another program may have taken the room while the old models were ending.
      const ticket = this.#claim(entry, adapter, ended);
      if (ticket === 'INSUFFICIENT_MEMORY') { this.#resident.delete(entry.id); return ticket; }
      slot.ticket = ticket;
      if (this.#pressed(adapter)) { ticket?.release(); this.#resident.delete(entry.id); return 'INSUFFICIENT_MEMORY'; }
      // Until here the old models may still be in memory, so nobody else may use this one.
      slot.opening = false;
    } else slot.active += 1;
    const held = slot;
    held.usedAt = this.#tick += 1;
    held.gone = false;
    let released = false;
    const release = (used = true): void => {
      if (released) return;
      released = true; held.active -= 1; held.loaded ||= used; held.usedAt = this.#tick += 1; held.given.delete(release);
      if (held.gone) this.drop(held.entry.id); else void this.#endGiven(held);
    };
    this.#calls.set(release, held);
    return release;
  }
  /**
   * Nobody waits for this call any more. A runtime can ignore that, so it is ended, but never while somebody still waits
   * for another call in it. Then it ends after the last of those.
   */
  async abandon(release: Release): Promise<void> {
    const r = this.#calls.get(release);
    if (r && r.active > 0) { r.given.add(release); await this.#endGiven(r); }
  }
  /** The call was refused before it reached the runtime. A model that no call has started must not keep others out of the memory. */
  async unused(release: Release): Promise<void> {
    const r = this.#calls.get(release);
    if (r && !r.loaded) await this.abandon(release);
    release(false);
  }
  async #endGiven(r: Resident): Promise<void> {
    if (r.given.size === 0 || r.active > r.given.size || r.closing || !r.adapter.managed || this.#host?.shared(r.adapter)) return;
    r.closing = true;
    try { await r.adapter.close(); r.gone = true; r.given.clear(); } catch { /* It may still be there, so it stays charged. */ }
    r.closing = false;
    if (r.gone) this.drop(r.entry.id);
  }
  /** Forgets a model whose process is known to be gone. */
  drop(modelId: string): void { const r = this.#resident.get(modelId); if (!r || r.active > 0) return; try { r.ticket?.release(); this.#resident.delete(modelId); } catch { /* The account cannot be written now, so the memory stays charged. */ } }
  /** Ends every managed model that nobody uses, so that another program can have the memory. Returns those that did not end. */
  async unloadIdle(): Promise<string[]> {
    const idle = [...this.#resident.values()].filter((r) => r.active === 0 && !r.closing && r.adapter.managed && !this.#host?.shared(r.adapter));
    for (const r of idle) r.closing = true;
    const stuck: string[] = [];
    for (const r of idle) {
      try { await r.adapter.close(); r.ticket?.release(); this.#resident.delete(r.entry.id); } catch { r.closing = false; stuck.push(r.entry.id); }
    }
    return stuck;
  }
  /** A failure leaves no half slot behind: the model did not start, and the ended ones are gone. */
  #claim(entry: ModelEntry, adapter: ModelAdapter, ended: readonly Resident[]): HostTicket | null | 'INSUFFICIENT_MEMORY' {
    if (!this.#host) return null;
    try { return this.#host.claim(entry, adapter, ended.flatMap((r) => r.ticket ?? [])); } catch (error) { this.#resident.delete(entry.id); throw error; }
  }
  residentBytes(): number { return [...this.#resident.values()].reduce((n, r) => n + r.entry.memory.peakBytes, 0); }
}
