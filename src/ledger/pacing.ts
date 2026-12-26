import type { Clock } from '#shared';

/**
 * Capacity pacing: smooths load on one machine. It is advice about when to run, never permission to
 * spend. It holds no durable state and forgets everything on restart, which is why it cannot be a limit.
 */
export class Pacer {
  readonly #clock: Clock; readonly #perMinute: number; readonly #burst: number;
  #tokens: number; #at: number;
  constructor(clock: Clock, perMinute: number, burst: number) {
    if (!(perMinute > 0) || !(burst >= 1)) throw new RangeError('a pacer needs a positive rate and burst');
    this.#clock = clock; this.#perMinute = perMinute; this.#burst = burst; this.#tokens = burst; this.#at = clock.nowMs();
  }
  /** Milliseconds to wait before the next call. Zero takes a slot. */
  delayMs(): number {
    const now = this.#clock.nowMs();
    this.#tokens = Math.min(this.#burst, this.#tokens + (Math.max(0, now - this.#at) * this.#perMinute) / 60_000);
    this.#at = now;
    if (this.#tokens >= 1) { this.#tokens -= 1; return 0; }
    return Math.ceil(((1 - this.#tokens) * 60_000) / this.#perMinute);
  }
}
