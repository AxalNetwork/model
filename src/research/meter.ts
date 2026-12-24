import type { Budget } from '#shared';
import { refuse } from './error.ts';

export type Use = { costMicros: number; inputTokens: number; outputTokens: number };
export const NONE: Use = { costMicros: 0, inputTokens: 0, outputTokens: 0 };
export const plus = (a: Use, b: Use): Use => ({ costMicros: a.costMicros + b.costMicros, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens });

/**
 * One reader's slice. The most a step can use is held before it runs, and settled to what it did use. A step
 * that never settles keeps its hold, because its charge is unknown and unknown is not zero.
 */
export class Meter {
  readonly #limit: Use; #settled: Use = NONE; readonly #held = new Map<number, Use>(); #next = 1; #closed = false;
  constructor(slice: Budget) { this.#limit = { costMicros: slice.maxCostMicros, inputTokens: slice.maxInputTokens, outputTokens: slice.maxOutputTokens }; }
  /** Settled use plus everything still held. */
  get spent(): Use { return [...this.#held.values()].reduce(plus, this.#settled); }
  get unresolved(): number { return this.#held.size; }
  hold(most: Use): (actual: Use) => void {
    if (this.#closed) refuse('READER_CLOSED', 'this reader has been stopped');
    const after = plus(this.spent, check(most));
    if (after.costMicros > this.#limit.costMicros || after.inputTokens > this.#limit.inputTokens || after.outputTokens > this.#limit.outputTokens) refuse('BUDGET_EXHAUSTED', 'the step does not fit in this reader’s slice');
    const id = this.#next++;
    this.#held.set(id, most);
    return (actual) => {
      if (!this.#held.has(id)) return;
      check(actual);
      if (actual.costMicros > most.costMicros || actual.inputTokens > most.inputTokens || actual.outputTokens > most.outputTokens) refuse('BUDGET_EXHAUSTED', 'the step used more than it held');
      this.#held.delete(id); this.#settled = plus(this.#settled, actual);
    };
  }
  /** After this, nothing new can be spent. A step already running can still settle. */
  close(): void { this.#closed = true; }
}
function check(u: Use): Use {
  if (Object.values(u).some((n) => !Number.isSafeInteger(n) || n < 0)) refuse('BUDGET_EXHAUSTED', 'use must be whole and not negative');
  return { costMicros: u.costMicros, inputTokens: u.inputTokens, outputTokens: u.outputTokens };
}
