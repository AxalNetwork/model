import type { ModelAdapter } from './contract.ts';
import type { ModelEntry } from './registry.ts';

type Resident = { entry: ModelEntry; adapter: ModelAdapter; active: number; usedAt: number; closing: boolean; opening: boolean; /** A call has ended, so a reading of free memory already counts it. */ loaded: boolean };

/** Admits models into one machine's memory. Memory of another machine never counts. */
export class MemoryGovernor {
  readonly #capacity: number;
  readonly #resident = new Map<string, Resident>();
  #tick = 0;
  readonly #freeBytes: (() => number | null) | undefined;
  /** `freeBytes` reads what the machine has left now. Without it, only the planned capacity counts. */
  constructor(capacityBytes: number, freeBytes?: () => number | null) { this.#capacity = capacityBytes; this.#freeBytes = freeBytes; }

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
  async acquire(entry: ModelEntry, adapter: ModelAdapter): Promise<(() => void) | 'MODEL_BUSY' | 'INSUFFICIENT_MEMORY'> {
    let slot = this.#resident.get(entry.id);
    if (slot && (slot.closing || slot.opening || slot.active >= entry.parallel)) return 'MODEL_BUSY';
    if (!slot) {
      const others = [...this.#resident.values()];
      const evict: Resident[] = [];
      let used = others.reduce((n, r) => n + r.entry.memory.peakBytes, 0);
      for (const r of others.filter((o) => o.active === 0 && !o.closing && o.adapter.managed).sort((a, b) => a.usedAt - b.usedAt)) {
        if (used + entry.memory.peakBytes <= this.#capacity) break;
        evict.push(r);
        used -= r.entry.memory.peakBytes;
      }
      if (used + entry.memory.peakBytes > this.#capacity) return 'INSUFFICIENT_MEMORY';
      slot = { entry, adapter, active: 0, usedAt: 0, closing: false, opening: true, loaded: false };
      // Reserved before the first await, so a concurrent call sees both the new model and the old ones.
      this.#resident.set(entry.id, slot);
      slot.active += 1;
      for (const r of evict) r.closing = true;
      for (const r of evict) {
        try { await r.adapter.close(); } catch { slot.active -= 1; this.#resident.delete(entry.id); for (const e of evict) e.closing = false; return 'INSUFFICIENT_MEMORY'; }
        this.#resident.delete(r.entry.id);
      }
      if (this.#pressed(adapter)) { this.#resident.delete(entry.id); return 'INSUFFICIENT_MEMORY'; }
      // Until here the old models may still be in memory, so nobody else may use this one.
      slot.opening = false;
    } else slot.active += 1;
    const held = slot;
    held.usedAt = this.#tick += 1;
    let released = false;
    return () => { if (!released) { released = true; held.active -= 1; held.loaded = true; held.usedAt = this.#tick += 1; } };
  }
  /** Forgets a model whose process is known to be gone. */
  drop(modelId: string): void { const r = this.#resident.get(modelId); if (r && r.active === 0) this.#resident.delete(modelId); }
  residentBytes(): number { return [...this.#resident.values()].reduce((n, r) => n + r.entry.memory.peakBytes, 0); }
}
