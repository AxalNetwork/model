/**
 * Compares taking passages in order with whole chains of evidence, on invented questions. No model runs.
 *   node test/integration/context-bench.ts [--json] [--only="best order"]
 */
import { fileURLToPath } from 'node:url';
import { selectContext, type ContextSelection, type SelectionStrategy } from '../../src/planner/index.ts';
import { makeCase, TOKENIZER, VARIANTS, type Case, type Variant } from './context-cases.ts';

export type Line = { window: number; counted: string; strategy: SelectionStrategy; questions: number; supported: number; answerable: number; meanInputTokens: number; peakTotalTokens: number; perThousandTokens: number; partOnly: number; hiddenConflicts: number; requiredComplete: number; refused: number; wrongState: number; overflow: number; p95Ms: number; mostConsidered: number };
/** What a careful reader could say from the passages that were chosen, whatever the selection says about itself. */
export function judged(c: Case, s: ContextSelection): { supported: string[]; partOnly: string[]; hidden: string[] } {
  const has = new Set(s.evidenceIds.map((id) => (id === 'copy-of-fact' ? 'fact-1-0' : id))), known = new Set(c.input.candidates.map((x) => x.id));
  const supported: string[] = [], partOnly: string[] = [], hidden: string[] = [];
  for (const g of c.input.groups) {
    const got = g.needs.filter((id) => has.has(id)).length;
    const other = c.input.contradictions.flatMap(({ a, b }) => (g.needs.includes(a) ? [b] : g.needs.includes(b) ? [a] : [])).filter((id) => known.has(id) && !has.has(id));
    if (got && other.length) hidden.push(g.id);
    if (got === g.needs.length && !other.length) supported.push(g.id); else if (got) partOnly.push(g.id);
  }
  return { supported, partOnly, hidden };
}

export async function compare(windows: readonly number[], seeds: number, variants: readonly Variant[] = VARIANTS): Promise<Line[]> {
  const lines: Line[] = [];
  for (const window of windows) for (const tokenizer of [undefined, TOKENIZER]) for (const strategy of ['first-fit', 'packed'] as const) {
    const l = { window, counted: tokenizer ? 'tokenizer' : 'bound', strategy, questions: 0, supported: 0, answerable: 0, peakTotalTokens: 0, partOnly: 0, hiddenConflicts: 0, requiredComplete: 0, refused: 0, wrongState: 0, overflow: 0, mostConsidered: 0 };
    let tokens = 0; const times: number[] = [];
    for (const variant of variants) for (let seed = 1; seed <= seeds; seed += 1) {
      const c = makeCase(variant, window, seed, tokenizer), began = performance.now();
      const s = await selectContext({ ...c.input, strategy });
      times.push(performance.now() - began);
      const j = judged(c, s), required = c.input.groups.filter((g) => g.mandatory).every((g) => j.supported.includes(g.id));
      l.questions += 1; l.supported += j.supported.length; l.answerable += c.answerable.length; l.partOnly += j.partOnly.length; l.hiddenConflicts += j.hidden.length;
      l.requiredComplete += Number(required); l.refused += Number(s.state === 'insufficient'); l.wrongState += Number((s.state === 'complete') !== (required && !c.hasGap));
      l.overflow += Number(s.usage.total > window); l.mostConsidered = Math.max(l.mostConsidered, s.candidates.considered);
      l.peakTotalTokens = Math.max(l.peakTotalTokens, s.usage.total);
      tokens += s.usage.total - s.usage.output;
    }
    times.sort((a, b) => a - b);
    lines.push({ ...l, meanInputTokens: Math.round(tokens / l.questions), perThousandTokens: Math.round((l.supported / tokens) * 1e5) / 100, p95Ms: Math.round(times[Math.floor(times.length * 0.95)]! * 10) / 10 });
  }
  return lines;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
  const lines = await compare([4096, 8192, 32768], 20, VARIANTS.filter((v) => only === undefined || v === only));
  if (process.argv.includes('--json')) console.log(JSON.stringify(lines, null, 2)); else console.table(lines);
}
