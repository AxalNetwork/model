/**
 * Runs real MCP clients that are installed on this computer against the offline demonstration. It downloads nothing,
 * calls no model and needs no account. CI has none of these clients, so a person runs it and copies the table.
 *
 *   node packages/cloudflare-connector/tools/client-check.ts [--sdk folder] [--mcp-python python] [--codex file] [--claude file]
 *
 * `--sdk` is a folder with `node_modules/@modelcontextprotocol/sdk`, and `--mcp-python` a Python that has the package
 * `mcp`. The client of this repository is always checked, with `python3`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEMO = fileURLToPath(new URL('../mcp/demo.ts', import.meta.url)), EXAMPLES = fileURLToPath(new URL('../examples', import.meta.url));
const server = (...more: string[]): string[] => [process.execPath, '--disable-warning=ExperimentalWarning', DEMO, '--project', 'project-a', ...more];
const PAGES = server('--page-tools', '10', '--short-output-schemas');
/** Each client does the same: all pages, a read, a read that the server gives up, and one that the client gives up. */
const HANGS = server('--hang', '--call-ms', '700'), WAITS = server('--hang');
type Seen = { client: string; tools?: number; pages?: number; read?: string; 'server gives up'?: string; 'client gives up'?: string; 'then reads'?: string; error?: string };

const COLUMNS = ['tools', 'pages', 'read', 'server gives up', 'client gives up', 'then reads'] as const;

const work = mkdtempSync(join(tmpdir(), 'connector-clients-')), running = new Set<ChildProcess>();
/** Runs a program with its own empty home and nothing else from this environment. */
function run(command: string, args: string[], { env = {}, cwd = work, first }: { env?: Record<string, string>; cwd?: string; first?: object } = {}, onLine?: (line: string, child: ChildProcess) => void): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env: { PATH: process.env['PATH'] ?? '', HOME: work, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    running.add(child);
    let out = '', errors = '', left = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`no result in time: ${out.slice(-200)}${errors.slice(-200)}`)); }, 40_000);
    child.stdout.on('data', (d) => { out += String(d); left += String(d); const lines = left.split('\n'); left = lines.pop() ?? ''; for (const l of lines) onLine?.(l, child); });
    child.stderr.on('data', (d) => { errors += String(d); });
    child.on('error', fail);
    child.on('close', () => { clearTimeout(timer); running.delete(child); if (out === '') fail(new Error(errors.slice(-400))); else done(out); });
    child.stdin.on('error', () => {});
    if (first) child.stdin.write(`${JSON.stringify(first)}\n`); else child.stdin.end();
  });
}

const sdkScript = `
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const open = async ([command, ...args]) => { const c = new Client({ name: 'check', version: '1' }, { capabilities: {} }); await c.connect(new StdioClientTransport({ command, args, stderr: 'ignore' })); return c; };
const { pages, hangs, waits } = JSON.parse(process.argv.at(-1)), call = (name) => ({ name, arguments: { target: 'main' } });
const code = (r) => r.isError ? JSON.parse(r.content[0].text).code : 'OK';
const a = await open(pages), names = new Set(); let cursor, n = 0;
do { const r = await a.listTools(cursor ? { cursor } : undefined); for (const t of r.tools) names.add(t.name); cursor = r.nextCursor; n += 1; } while (cursor);
const read = code(await a.callTool(call('cloudflare_workers_list'))); await a.close();
const b = await open(hangs), gone = code(await b.callTool(call('cloudflare_workers_list'))); await b.close();
const c = await open(waits); let own = 'no'; try { await c.callTool(call('cloudflare_workers_list'), undefined, { timeout: 500 }); } catch (e) { own = 'error ' + e.code; }
const after = code(await c.callTool(call('cloudflare_kv_list'))); await c.close();
console.log(JSON.stringify({ tools: names.size, pages: n, read, 'server gives up': gone, 'client gives up': own, 'then reads': after }));`;
const pythonSdk = `
import asyncio, json, sys
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
import mcp.types as types
cfg = json.loads(sys.argv[1]); out = {}
code = lambda r: json.loads(r.content[0].text)["code"] if getattr(r, "is_error", getattr(r, "isError", False)) else "OK"
def opened(command): return stdio_client(StdioServerParameters(command=command[0], args=command[1:]))
async def main():
    async with opened(cfg["pages"]) as (r, w), ClientSession(r, w) as s:
        await s.initialize()
        names, cursor, n = set(), None, 0
        while True:
            page = await s.list_tools(params=types.PaginatedRequestParams(cursor=cursor) if cursor else None)
            names |= {t.name for t in page.tools}; n += 1
            cursor = getattr(page, "next_cursor", getattr(page, "nextCursor", None))
            if not cursor: break
        out.update(tools=len(names), pages=n, read=code(await s.call_tool("cloudflare_workers_list", {"target": "main"})))
    async with opened(cfg["hangs"]) as (r, w), ClientSession(r, w) as s:
        await s.initialize(); out["server gives up"] = code(await s.call_tool("cloudflare_workers_list", {"target": "main"}))
    async with opened(cfg["waits"]) as (r, w), ClientSession(r, w) as s:
        await s.initialize()
        try:
            await s.call_tool("cloudflare_workers_list", {"target": "main"}, read_timeout_seconds=0.5); out["client gives up"] = "no"
        except Exception as e: out["client gives up"] = "error " + type(e).__name__
        out["then reads"] = code(await s.call_tool("cloudflare_kv_list", {"target": "main"}))
    print(json.dumps(out))
asyncio.run(main())`;
const ownPython = `
import json, sys
sys.path.insert(0, sys.argv[2]); sys.dont_write_bytecode = True
from stdio_client import StdioClient
cfg = json.loads(sys.argv[1]); READ = ("cloudflare_workers_list", {"target": "main"})
code = lambda m: "OK" if m["content"].startswith("BEGIN_UNTRUSTED") else json.loads(m["content"]).get("code") or json.loads(m["content"])["error"]
with StdioClient(cfg["pages"]) as c: out = {"tools": len(c.function_tools()), "read": code(c.call(*READ))}
with StdioClient(cfg["hangs"]) as c: out["server gives up"] = code(c.call(*READ))
with StdioClient(cfg["waits"]) as c:
    c._timeout = 0.5
    out["client gives up"] = code(c.call(*READ))
    c._timeout = 60; out["then reads"] = code(c.call("cloudflare_kv_list", {"target": "main"}))
print(json.dumps(out))`;

const plan = JSON.stringify({ pages: PAGES, hangs: HANGS, waits: WAITS });
const last = (out: string): object => JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as object;
async function codex(file: string): Promise<object> {
  const home = join(work, 'codex'); mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), `[mcp_servers.cloudflare]\ncommand = ${JSON.stringify(PAGES[0])}\nargs = ${JSON.stringify(PAGES.slice(1))}\n`);
  let found: object = {};
  await run(file, ['app-server'], { env: { CODEX_HOME: home }, first: { id: 1, method: 'initialize', params: { clientInfo: { name: 'check', version: '1' } } } }, (line, child) => {
    const m = JSON.parse(line) as { id?: number; result?: { data?: { name: string; tools?: object }[] } }, send = (o: object): void => { child.stdin?.write(`${JSON.stringify(o)}\n`); };
    if (m.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'mcpServerStatus/list', params: { detail: 'full' } }); }
    if (m.id === 2) { found = { tools: Object.keys(m.result?.data?.find((x) => x.name === 'cloudflare')?.tools ?? {}).length }; child.kill(); }
  });
  return found;
}
async function claude(file: string): Promise<object> {
  const home = join(work, 'claude'); mkdirSync(home);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { cloudflare: { type: 'stdio', command: PAGES[0], args: PAGES.slice(1) } } }));
  const out = await run(file, ['mcp', 'list'], { env: { CLAUDE_CONFIG_DIR: home } });
  // This command checks the connection and does not say which tools it saw.
  return { read: /cloudflare:.*Connected/.test(out) ? 'connects' : `does not connect: ${out.slice(-200)}` };
}

const { values: v } = parseArgs({ options: { sdk: { type: 'string' }, 'mcp-python': { type: 'string' }, codex: { type: 'string' }, claude: { type: 'string' } } });
const checks: [string, () => Promise<object>][] = [['stdio_client.py, this repository', async () => last(await run('python3', ['-c', ownPython, plan, EXAMPLES]))]];
if (v.sdk) checks.push(['official TypeScript SDK', async () => last(await run(process.execPath, ['--input-type=module', '-e', sdkScript, '--', 'x', plan], { cwd: resolve(String(v.sdk)) }))]);
if (v['mcp-python']) checks.push(['official Python SDK', async () => last(await run(String(v['mcp-python']), ['-c', pythonSdk, plan]))]);
if (v.codex) checks.push(['Codex, status of its servers', () => codex(String(v.codex))]);
if (v.claude) checks.push(['Claude Code, claude mcp list', () => claude(String(v.claude))]);
try {
  const seen: Seen[] = [];
  for (const [client, check] of checks) seen.push({ client, ...await check().catch((e: unknown) => ({ error: String((e as Error).message) })) });
  console.log(`| Client | ${COLUMNS.join(' | ')} |\n| --- | ${COLUMNS.map(() => '---').join(' | ')} |`);
  for (const s of seen) console.log(s.error ? `| ${s.client} | failed: ${s.error.replaceAll(/\s+/g, ' ')} |` : `| ${s.client} | ${COLUMNS.map((c) => s[c] ?? 'not measured').join(' | ')} |`);
  if (seen.some((s) => s.error)) process.exitCode = 1;
} finally { for (const c of running) c.kill('SIGKILL'); rmSync(work, { recursive: true, force: true }); }
