/** Orders by score, highest first. With equal scores the lower number comes first, so the order never depends on how rows were read. */
const before = (a: readonly [number, number], b: readonly [number, number]) => b[1] - a[1] || a[0] - b[0];

/**
 * Keeps the best `size` of any number of scored rows, and no more than that in memory. The result is what sorting everything and cutting would give.
 * It is a heap whose first element is the worst one kept.
 */
export class Top {
  readonly #size: number; readonly #heap: [number, number][] = [];
  constructor(size: number) { this.#size = size; }
  add(id: number, score: number): void {
    const h = this.#heap;
    if (h.length < this.#size) {
      let i = h.push([id, score]) - 1;
      while (i > 0) { const up = (i - 1) >> 1; if (before(h[up]!, h[i]!) > 0) break; [h[up], h[i]] = [h[i]!, h[up]!]; i = up; }
      return;
    }
    const worst = h[0];
    // Most rows end here, so nothing is allocated for them.
    if (!worst || score < worst[1] || (score === worst[1] && id > worst[0])) return;
    h[0] = [id, score];
    for (let i = 0; ;) {
      const l = 2 * i + 1, r = l + 1; let w = i;
      if (l < h.length && before(h[l]!, h[w]!) > 0) w = l;
      if (r < h.length && before(h[r]!, h[w]!) > 0) w = r;
      if (w === i) return;
      [h[w], h[i]] = [h[i]!, h[w]!]; i = w;
    }
  }
  sorted(): [number, number][] { return [...this.#heap].sort(before); }
}
