/** Chains of a fixed sample of endpoints, for the numbers of #135. It gives counts and reasons, and names no route. */
import { digestOf, type Clock } from '#shared';
import type { Graph } from '../../graph/index.ts';
import { evidenceChain, type ChainQuestion } from './chain.ts';
import type { BlobReader } from './trace.ts';

export const CHAIN_SAMPLE = 'axal.chain-sample/1';
export interface ChainSample {
  schemaVersion: typeof CHAIN_SAMPLE; commit: string; graphDigest: string; parts: number[]; of: number;
  rows: { request: string; states: Record<ChainQuestion, 'shown' | 'partial' | 'not-shown'>; complete: boolean; because: [ChainQuestion, string][]; reached: string[]; hops: number; functions: number; bytes: number; ms: number }[];
}
/** The sample is the first `size` endpoints by a hash of their names, so everybody draws the same one. */
export async function sampleChains(options: { graph: Graph; source: BlobReader; clock: Clock; size: number; part?: number; of?: number }): Promise<ChainSample> {
  const { graph, source, clock, size, part = 0, of = 1 } = options;
  const all = [...new Map(graph.endpoints('/', 1_000_000).results.filter((one) => one.method !== '?' && !/[*{]/.test(one.path)).map((one) => [`${one.method} ${one.path}`, one])).entries()]
    .map(([name, one]) => ({ name, one, key: digestOf(['chain', name]) })).sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, size).filter((_, i) => i % of === part);
  const { commit, digest } = graph.info();
  const out: ChainSample = { schemaVersion: CHAIN_SAMPLE, commit, graphDigest: digest, parts: [part], of, rows: [] };
  for (const { name, one } of all) {
    const start = clock.nowMs();
    const chain = await evidenceChain({ method: one.method, path: one.path }, { graph, source, clock });
    const ms = clock.nowMs() - start;
    out.rows.push({ request: name, states: Object.fromEntries(chain.answers.map((answer) => [answer.question, answer.state])) as ChainSample['rows'][number]['states'], complete: chain.complete, because: chain.answers.flatMap((answer) => answer.because.map((why): [ChainQuestion, string] => [answer.question, why])), reached: chain.reached, hops: chain.hops.length, functions: chain.visited.functions, bytes: Buffer.byteLength(JSON.stringify(chain)), ms });
  }
  return out;
}
const at = (values: number[], share: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))] ?? 0;
export function renderChainSample(parts: readonly ChainSample[]): string {
  const [first] = parts;
  if (!first || parts.some((part) => part.commit !== first.commit || part.graphDigest !== first.graphDigest)) throw new Error('the parts come from different graphs');
  const rows = parts.flatMap((part) => part.rows);
  const questions = Object.keys(rows[0]?.states ?? {}) as ChainQuestion[];
  const why = new Map<string, number>();
  for (const row of rows) for (const text of new Set(row.because.map(([question, reason]) => `${question}: ${reason.replace(/^(?:select|insert|update|delete) \S+(?: \S+ \S+ \S+ \S+)?: /, '').replace(/^\d+ /, 'n ').replace(/^\S+ has [\w, ]+, and nothing compares it$/, 'a sponsor column that nothing compares')}`))) why.set(text, (why.get(text) ?? 0) + 1);
  const spread = (key: 'hops' | 'functions' | 'bytes' | 'ms'): string => { const values = rows.map((row) => row[key]); return `| ${key} | ${at(values, 0.5)} | ${at(values, 0.95)} | ${Math.max(...values)} |`; };
  return [
    `${rows.length} endpoints at \`${first.commit}\`, graph \`${first.graphDigest}\`. ${rows.filter((row) => row.complete).length} chains are complete.`, '',
    '| Question | Shown | Partial | Not shown |', '| --- | ---: | ---: | ---: |', ...questions.map((question) => `| ${question} | ${(['shown', 'partial', 'not-shown'] as const).map((state) => rows.filter((row) => row.states[question] === state).length).join(' | ')} |`), '',
    '| | Middle | p95 | Most |', '| --- | ---: | ---: | ---: |', ...(['hops', 'functions', 'bytes', 'ms'] as const).map(spread), '',
    '| Left open | Chains |', '| --- | ---: |', ...[...why].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 18).map(([text, count]) => `| ${text} | ${count} |`), '',
  ].join('\n');
}
