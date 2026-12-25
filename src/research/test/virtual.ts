import { AxalError, ManualClock } from '#shared';
import type { Timer } from '../index.ts';

/** Time that moves only when everything is waiting for it, so a run gives the same times on every machine. */
export class VirtualTimer extends ManualClock implements Timer {
  #waiting: { at: number; n: number; go: () => void }[] = []; #n = 0;
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const w = { at: this.nowMs() + ms, n: this.#n++, go: () => { signal?.removeEventListener('abort', off); resolve(); } };
      const off = () => { this.#waiting = this.#waiting.filter((x) => x !== w); reject(new AxalError('CANCELLED', 'the wait was cancelled')); };
      if (signal?.aborted) return off();
      signal?.addEventListener('abort', off, { once: true });
      this.#waiting.push(w);
    });
  }
  async run<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const end = work.finally(() => { done = true; });
    end.catch(() => {});
    while (!done) {
      // Lets every promise that can move without time do so.
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
      if (done) break;
      const next = this.#waiting.sort((a, b) => a.at - b.at || a.n - b.n).shift();
      if (!next) throw new Error('everything is waiting and no time is left to pass');
      this.advance(Math.max(0, next.at - this.nowMs()));
      next.go();
    }
    return end;
  }
}
