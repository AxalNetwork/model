/**
 * What the ways to offer tools cost a small local model, for the public questions of the tool-choice test. No model
 * is called, so this says which tools a client could see and not whether a model picks the right one.
 *
 *   node packages/cloudflare-connector/tools/small-model-bench.ts
 *
 * Bytes, requests and shares are the same on every computer, and a test keeps the table in docs/mcp.md equal to them.
 */
import { readFileSync } from 'node:fs';
import type { Connector } from '../architecture/types.ts';
import { McpSession, type McpOptions } from '../mcp/server.ts';
import { functionTools, TASKS, toolName, toolsOf, type Task, type ToolChoice } from '../mcp/tools.ts';
import { ConnectorWorld, registry } from '../testing/world.ts';

type Label = { kind: string; family: string; want: { tool: string }[] };
/** One question that needs one tool, from `eval/connector`. */
export type Question = { family: string; tool: string };
const EXACT = new Set(registry.operations.filter((o) => o.approval === 'exact').map((o) => toolName(o.id)));
/** Reads of a schema need an approval of their own, and no standing list shows them. */
export const questionsOf = (labels: readonly Label[]): { standing: Question[]; exact: number } => {
  const all = labels.filter((l) => l.kind === 'tool' && l.want.length === 1).map((l) => ({ family: l.family, tool: String(l.want[0]?.tool) }));
  return { standing: all.filter((q) => !EXACT.has(q.tool)), exact: all.filter((q) => EXACT.has(q.tool)).length };
};
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
type Setting = { name: string; maxBytes?: number; choice?: ToolChoice; /** Made from the labels: the tools that the questions of one family need. No host can know them, so this is a bound and not a way to offer tools. */ profile?: true; way?: 'functions' };
const SETTINGS: readonly Setting[] = [
  { name: 'whole list' },
  { name: 'pages of 16 kB', maxBytes: 16_000 },
  { name: 'pages of 8 kB', maxBytes: 8000 },
  { name: 'short output schemas', choice: { outputSchemas: 'compact' } },
  { name: 'no output schemas', choice: { outputSchemas: false } },
  { name: 'no output schemas, pages of 8 kB', choice: { outputSchemas: false }, maxBytes: 8000 },
  { name: 'upper bound: only the right tools, no output schemas', choice: { outputSchemas: false }, profile: true },
  { name: 'upper bound: only the right tools, function tools', profile: true, way: 'functions' },
];
export type Cost = {
  name: string;
  /** What the model has to hold when the client gives it every tool: bytes of the definitions, the largest of all profiles. */
  context: number;
  /** The largest single answer. A client that asks one thing at a time makes the server hold no more than this. */
  largest: number;
  /** Requests for the whole list, and until the right tool was there: on average and at most. */
  requests: number; untilMean: number; untilMost: number;
  /** Bytes read until the right tool was there, on average. */
  bytesMean: number;
  /** Share of the questions whose tool a client sees that follows the pages, and one that reads only the first. */
  covered: number; coveredFirst: number;
  /** Requests for a right list when a tool is withdrawn after the first page. The old cursor fails, and the list starts again. */
  afterChange: number;
  msMean: number;
};
type Page = { names: string[]; bytes: number; ms: number; catalogueDigest: string };
type Rpc = { result?: { tools: { name: string }[]; nextCursor?: string; _meta: Record<string, string> }; error?: { code: number; data?: { code?: string } } };

export async function pagesOf(connector: Connector, options: McpOptions, change?: () => void): Promise<{ pages: Page[]; requests: number }> {
  const session = new McpSession(connector, options);
  let pages: Page[] = [], requests = 0, cursor: string | undefined, restarted = false;
  const cursors = new Set<string>();
  const start = performance.now();
  for (;;) {
    const answer = await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { ...(cursor ? { cursor } : {}), _meta: META } }) as Rpc;
    requests += 1;
    if (!answer.result) {
      if (cursor === undefined || restarted || answer.error?.data?.code !== 'CURSOR_INVALID') throw new Error(JSON.stringify(answer.error));
      restarted = true; pages = []; cursor = undefined; cursors.clear(); continue;
    }
    pages.push({ names: answer.result.tools.map((t) => t.name), bytes: Buffer.byteLength(JSON.stringify(answer)), ms: performance.now() - start, catalogueDigest: String(answer.result._meta['vc.axal/toolsDigest']) });
    if (pages.length > 1 && pages[0]?.catalogueDigest !== pages.at(-1)?.catalogueDigest) throw new Error('the catalogue digest changed between pages');
    if (requests === 1) change?.();
    cursor = answer.result.nextCursor;
    if (cursor === undefined) return { pages, requests };
    if (cursors.has(cursor)) throw new Error('the server repeated a discovery cursor');
    cursors.add(cursor);
  }
}
const mean = (v: readonly number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
export async function costs(labels: readonly Label[]): Promise<Cost[]> {
  const { standing } = questionsOf(labels), families = [...new Set(standing.map((q) => q.family))];
  const w = new ConnectorWorld(), { connector } = w.connect(), out: Cost[] = [];
  for (const s of SETTINGS) {
    const runs = [];
    for (const family of s.profile ? families : [null]) {
      const questions = standing.filter((q) => family === null || q.family === family);
      const choice: ToolChoice = { ...s.choice, ...(family === null ? {} : { tools: [...new Set(questions.map((q) => q.tool))] }) };
      if (s.way === 'functions') {
        const start = performance.now(), tools = functionTools(connector, choice), bytes = Buffer.byteLength(JSON.stringify(tools));
        runs.push({ questions, context: bytes, requests: 0, afterChange: 0, pages: [{ names: tools.map((t) => t.function.name), bytes, ms: performance.now() - start }] });
        continue;
      }
      const options: McpOptions = { ...choice, ...(s.maxBytes ? { discovery: { clock: w.clock, maxBytes: s.maxBytes } } : {}) };
      const { pages, requests } = await pagesOf(connector, options);
      // The last tool goes away after the first answer.
      let less = false;
      const last = pages.at(-1)?.names.at(-1);
      const changing: Connector = { ...connector, discover: (wanted) => connector.discover(wanted).filter((d) => !less || toolName(d.operation.id) !== last) };
      const again = await pagesOf(changing, options, () => { less = true; });
      if (again.pages.length > 1 && again.pages.some((p) => p.names.includes(String(last)))) throw new Error('a withdrawn tool is in a finished list');
      runs.push({ questions, context: Buffer.byteLength(JSON.stringify(toolsOf(connector, choice))), requests, afterChange: again.requests, pages });
    }
    const found = runs.flatMap((r) => r.questions.map((q) => { const at = r.pages.findIndex((p) => p.names.includes(q.tool)); return { at, bytes: at < 0 ? 0 : r.pages.slice(0, at + 1).reduce((n, p) => n + p.bytes, 0), ms: r.pages[at]?.ms ?? 0 }; }));
    const seen = found.filter((f) => f.at >= 0), asks = s.way === 'functions' ? 0 : 1;
    out.push({
      name: s.name, context: Math.max(...runs.map((r) => r.context)), largest: Math.max(...runs.flatMap((r) => r.pages.map((p) => p.bytes))), requests: Math.max(...runs.map((r) => r.requests)),
      untilMean: mean(seen.map((f) => f.at + asks)), untilMost: Math.max(...seen.map((f) => f.at + asks)), bytesMean: mean(seen.map((f) => f.bytes)),
      covered: seen.length / found.length, coveredFirst: found.filter((f) => f.at === 0).length / found.length, afterChange: Math.max(...runs.map((r) => r.afterChange)), msMean: mean(seen.map((f) => f.ms)),
    });
  }
  return out;
}
/** What each task takes, in the three forms of its tools. */
export function taskTable(): string {
  const { connector } = new ConnectorWorld().connect(), size = (choice: ToolChoice): number => Buffer.byteLength(JSON.stringify(toolsOf(connector, choice)));
  const row = (name: string, choice: ToolChoice): string => `| ${name} | ${toolsOf(connector, choice).length} | ${([true, 'compact', false] as const).map((outputSchemas) => n(size({ ...choice, outputSchemas }))).join(' | ')} |`;
  return ['| Task | Tools | Bytes with output schemas | With short ones | Without |', '| --- | --- | --- | --- | --- |', ...(Object.keys(TASKS) as Task[]).map((t) => row(`\`${t}\``, { tasks: [t] })), row('all', {})].join('\n');
}
const n = (v: number, digits = 0): string => v.toLocaleString('en-US', { maximumFractionDigits: digits }), share = (v: number): string => `${Math.round(v * 100)}%`;
/** JSON schemas take roughly three to four bytes for one token. That is a guess, and each model has its own tokenizer. */
const tokens = (bytes: number): string => `${n(Math.round(bytes / 400) * 100)} to ${n(Math.round(bytes / 300) * 100)}`;
export const costTable = (rows: readonly Cost[]): string => [
  '| Way | Definitions, bytes | Tokens, a guess | Largest answer, bytes | Requests for all | Until the right tool: requests, mean and most | Bytes, mean | Right tool shown | On the first page | Requests when a tool is withdrawn |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.name} | ${n(r.context)} | ${tokens(r.context)} | ${n(r.largest)} | ${r.requests} | ${n(r.untilMean, 1)} and ${r.untilMost} | ${n(r.bytesMean)} | ${share(r.covered)} | ${share(r.coveredFirst)} | ${r.afterChange} |`),
].join('\n');
export const readLabels = (): Label[] => JSON.parse(readFileSync(new URL('../../../eval/connector/cases/labels.json', import.meta.url), 'utf8')) as Label[];

if (import.meta.main) {
  const labels = readLabels(), { standing, exact } = questionsOf(labels), rows = await costs(labels);
  console.log(`${standing.length} questions. ${exact} more need an approval for one exact read and are left out.\n\n${costTable(rows)}\n\n${taskTable()}\n\nTime until the right tool, on Node ${process.versions.node}:`);
  for (const r of rows) console.log(`${r.name}: ${r.msMean.toFixed(0)} ms`);
}
