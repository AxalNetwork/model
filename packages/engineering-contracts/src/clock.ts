/** Time is always injected, so tests and replays are deterministic. */
export interface Clock { nowMs(): number }

export const systemClock: Clock = { nowMs: () => Date.now() };

export class ManualClock implements Clock {
  #now: number;
  constructor(start: string | number) { this.#now = typeof start === 'number' ? start : parseUtc(start); }
  nowMs(): number { return this.#now; }
  advance(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('a clock only moves forward by whole milliseconds');
    this.#now += ms;
  }
}

export const toUtc = (ms: number): string => new Date(ms).toISOString();
export const nowUtc = (clock: Clock): string => toUtc(clock.nowMs());

export const isUtc = (value: string): boolean => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
};

export function parseUtc(value: string): number {
  if (!isUtc(value)) throw new RangeError('expected a UTC timestamp with milliseconds');
  return Date.parse(value);
}
