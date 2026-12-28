/** Remembers which runtimes keep failing, so that a broken one is not asked again and again. */
export type HealthState = { modelId: string; healthy: boolean; failuresInARow: number; lastCode: string | null };
/** Failures of the runtime itself. A wrong answer or a refused request says nothing about its health. */
const RUNTIME_FAILURES: readonly string[] = ['ADAPTER_UNAVAILABLE', 'ADAPTER_PROTOCOL', 'TIMEOUT'];

export class HealthBook {
  readonly #now: () => number;
  readonly #limit: number;
  readonly #pauseMs: number;
  readonly #state = new Map<string, { failures: number; code: string; until: number; probe: boolean }>();
  constructor(now: () => number, options: { failures?: number; pauseMs?: number } = {}) { this.#now = now; this.#limit = options.failures ?? 3; this.#pauseMs = options.pauseMs ?? 60_000; }

  worked(modelId: string): void { this.#state.delete(modelId); }
  /** An answered probe only ends a pause that probes caused. A server can answer and still fail to generate. */
  reachable(modelId: string): void { if (this.#state.get(modelId)?.probe) this.#state.delete(modelId); }
  /** After the pause one more try is allowed. If that fails too, the pause starts again. */
  failed(modelId: string, code: string, probe = false): void {
    if (!RUNTIME_FAILURES.includes(code)) return;
    const before = this.#state.get(modelId);
    const failures = (before?.failures ?? 0) + 1;
    this.#state.set(modelId, { failures, code, probe: probe && (before?.probe ?? true), until: failures >= this.#limit ? this.#now() + this.#pauseMs : 0 });
  }
  /** Lets a call through. After a pause only one gets it, and the others wait until that one worked or the next pause is over. */
  claim(modelId: string): boolean {
    const s = this.#state.get(modelId);
    if (!s || s.failures < this.#limit) return true;
    if (s.until > this.#now()) return false;
    s.until = this.#now() + this.#pauseMs;
    return true;
  }
  healthy(modelId: string): boolean { return (this.#state.get(modelId)?.until ?? 0) <= this.#now(); }
  state(modelId: string): HealthState { const s = this.#state.get(modelId); return { modelId, healthy: this.healthy(modelId), failuresInARow: s?.failures ?? 0, lastCode: s?.code ?? null }; }
}
