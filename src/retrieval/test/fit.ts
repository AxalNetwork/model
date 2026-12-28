import { fileURLToPath } from 'node:url';
import { filterOf } from '../ask.ts';
import { holds, needsOf } from '../evaluate.ts';
import { find, STRATEGIES } from '../find.ts';
import { featuresOf, RERANK, type Features } from '../rerank.ts';
import { questions, SETS, studio, type VentureName } from './venture.ts';

/**
 * How the weights of the second look were set: they make the passages that answer likely among the first twenty (a softmax over each question), and a
 * penalty keeps them small. The four published sets are the only input, so the figures below are development results.
 *
 *   node src/retrieval/test/fit.ts     the weights, and what they do on a set that was left out of the fit
 */
const NAMES = Object.keys(RERANK.weights) as (keyof Features)[];
/** One softmax step is worth this many points, so that distances keep about the size that later steps expect. */
export const SCALE = 2, PENALTY = 0.1;
/** Replaced documents whose notice was not yet recognized when the weights were set and measured. Leaving them in gives the same weights again. */
const THEN_CURRENT = new Set(['eng-01', 'cf-01', 'kf-042']);
type Row = { set: VentureName; x: number[][]; y: boolean[] };

export async function rows(): Promise<Row[]> {
  const out: Row[] = [];
  for (const set of SETS) {
    const o = studio(set).options, f = filterOf(o);
    for (const c of questions(set).cases) {
      const needs = needsOf(c);
      if (!needs.length) continue;
      const r = await find(c.question, f, { store: o.store, strategy: STRATEGIES.linked }, RERANK.topK), list = r.candidates.filter((x) => o.store.standing(x.hit) === 'current' || THEN_CURRENT.has(x.hit.sourceId));
      out.push({ set, x: featuresOf(c.question, list, r).map((v) => NAMES.map((n) => v[n])), y: list.map((x) => needs.some((n) => holds(n, x.hit, x.hit.text))) });
    }
  }
  return out;
}
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
/** Plain descent from zero with a fixed number of steps, so that it always gives the same figures. */
export function fit(all: readonly Row[], steps = 600): number[] {
  const use = all.filter((r) => r.y.some(Boolean)), flat = use.flatMap((r) => r.x), n = NAMES.length;
  const mean = NAMES.map((_, k) => flat.reduce((s, x) => s + x[k]!, 0) / flat.length), dev = NAMES.map((_, k) => Math.sqrt(flat.reduce((s, x) => s + (x[k]! - mean[k]!) ** 2, 0) / flat.length) || 1);
  const data = use.map((r) => ({ y: r.y, x: r.x.map((x) => x.map((v, k) => (v - mean[k]!) / dev[k]!)) }));
  let w = new Array<number>(n).fill(0);
  for (let t = 0; t < steps; t++) {
    const g = w.map((v) => PENALTY * v);
    for (const { x, y } of data) {
      const s = x.map((v) => dot(v, w)), top = Math.max(...s), e = s.map((v) => Math.exp(v - top)), sum = e.reduce((a, b) => a + b, 0), good = e.reduce((a, v, i) => a + (y[i] ? v : 0), 0);
      x.forEach((v, i) => { const d = (e[i]! / sum - (y[i] ? e[i]! / good : 0)) / data.length; if (d) for (let k = 0; k < n; k++) g[k]! += d * v[k]!; });
    }
    w = w.map((v, k) => v - 0.5 * g[k]!);
  }
  return w.map((v, k) => Math.round((SCALE * v * 100) / dev[k]!) / 100);
}
const ledBy = (r: Row, w: readonly number[] | null) => { let best = 0; if (w) r.x.forEach((x, i) => { if (dot(x, w) > dot(r.x[best]!, w)) best = i; }); return r.y[best] === true; };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const all = await rows(), show = (w: number[]) => Object.fromEntries(NAMES.map((n, i) => [n, w[i]]));
  for (const set of SETS) { const own = all.filter((r) => r.set === set), w = fit(all.filter((r) => r.set !== set)); console.log(`${set}: first ${own.filter((r) => ledBy(r, null)).length}, second look ${own.filter((r) => ledBy(r, w)).length} of ${own.length}, set left out`, JSON.stringify(show(w))); }
  console.log('weights', JSON.stringify(show(fit(all))));
}
