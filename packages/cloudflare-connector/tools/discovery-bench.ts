/**
 * Compares the whole tool list with pages of it, on synthetic grants. It sends nothing to Cloudflare.
 *
 *   node packages/cloudflare-connector/tools/discovery-bench.ts
 *
 * Bytes and requests are the same on every computer, and a test keeps the table in docs/mcp.md equal to
 * them. Times are only printed.
 */
import { McpSession, type McpOptions } from '../mcp/server.ts';
import { digestOf } from '../contracts.ts';
import { toolsOf } from '../mcp/tools.ts';
import { ConnectorWorld } from '../testing/world.ts';

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const GRANTS: Record<string, readonly string[] | undefined> = { full: undefined, small: ['account.get', 'workers.list', 'workers.settings.get', 'workers.schedules.list', 'workers.deployments.list'] };
const SETTINGS: readonly { name: string; maxTools?: number; maxBytes?: number; outputSchemas?: false }[] = [
  { name: 'one list' }, { name: '10 tools', maxTools: 10 }, { name: '16 kB', maxBytes: 16_000 }, { name: '8 kB', maxBytes: 8000 }, { name: 'one list, no output schemas', outputSchemas: false }, { name: '8 kB, no output schemas', maxBytes: 8000, outputSchemas: false },
];
export type Row = { grant: string; setting: string; maxBytes: number | null; tools: number; requests: number; total: number; largest: number; /** The pages are the exact list of what is allowed. */ complete: boolean; medianMs: number };

export async function measure(rounds: number): Promise<Row[]> {
  const rows: Row[] = [];
  for (const [grant, operations] of Object.entries(GRANTS)) {
    const w = new ConnectorWorld();
    const { connector } = w.connect(operations ? { operations } : {});
    for (const { name, maxTools, maxBytes, outputSchemas } of SETTINGS) {
      const choice: McpOptions = outputSchemas === undefined ? {} : { outputSchemas };
      const session = new McpSession(connector, maxTools || maxBytes ? { ...choice, discovery: { clock: w.clock, ...(maxTools ? { maxTools } : {}), ...(maxBytes ? { maxBytes } : {}) } } : choice);
      const times: number[] = [];
      let sizes: number[] = [], tools: unknown[] = [];
      for (let i = 0; i < rounds; i += 1) {
        sizes = []; tools = [];
        const start = performance.now();
        for (let cursor: string | undefined; ;) {
          const answer = await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { ...(cursor ? { cursor } : {}), _meta: META } }) as { result: { tools: unknown[]; nextCursor?: string } };
          sizes.push(Buffer.byteLength(JSON.stringify(answer))); tools.push(...answer.result.tools);
          cursor = answer.result.nextCursor;
          if (cursor === undefined) break;
        }
        times.push(performance.now() - start);
      }
      rows.push({ grant, setting: name, maxBytes: maxBytes ?? null, tools: tools.length, requests: sizes.length, total: sizes.reduce((a, b) => a + b, 0), largest: Math.max(...sizes), complete: digestOf(tools) === digestOf(toolsOf(connector, choice)), medianMs: times.sort((a, b) => a - b)[Math.floor(rounds / 2)] ?? 0 });
    }
  }
  return rows;
}
const n = (v: number): string => v.toLocaleString('en-US');
export const table = (rows: readonly Row[]): string => ['| Grant | Setting | Tools | Requests | Largest answer, bytes | All answers, bytes |', '| --- | --- | --- | --- | --- | --- |', ...rows.map((r) => `| ${r.grant} | ${r.setting} | ${r.tools} | ${r.requests} | ${n(r.largest)} | ${n(r.total)} |`)].join('\n');

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const rows = await measure(25);
  console.log(table(rows));
  console.log(`\nMedian of 25 full lists, on Node ${process.versions.node}:`);
  for (const r of rows) console.log(`${r.grant}, ${r.setting}: ${r.medianMs.toFixed(1)} ms${r.complete ? '' : ' INCOMPLETE'}`);
}
