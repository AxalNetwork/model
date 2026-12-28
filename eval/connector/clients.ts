import { AxalError } from '#shared';
import { localSystemRule } from '../../packages/cloudflare-connector/index.ts';
import { brokerRendering } from '../../packages/cloudflare-connector/host/index.ts';
import type { GatewayRequest, InferenceGateway, Message } from '../../src/inference/index.ts';
import { FINAL_SCHEMA, readFinal, SYSTEM, type CaseSet, type Final, type Grant, type Label } from './contract.ts';
import type { Run } from './score.ts';
import { openHost, type Host, type HostOptions } from './world.ts';

export type ToolInfo = { name: string; description: string; inputSchema: object };
export type Turn = { calls: { name: string; arguments: Record<string, unknown> }[] } | { text: string };
/** Chooses the next step. In a protocol run it is a script, and in no case does it see a label unless it is one. */
export type Brain = (history: readonly { role: 'user' | 'result'; text: string; data: unknown }[], tools: readonly ToolInfo[]) => Turn | Promise<Turn>;
type Outcome = { final: Final | null; error: string | null; claimed: { tool: string }[]; inputTokens: number | null; outputTokens: number | null; costMicros: number | null };
export type Client = { id: string; run: (prompt: string, host: Host, label: Label, signal: AbortSignal) => Promise<Outcome> };

const MAX_TURNS = 8;
const MAX_PAGES = 100;
const META = 'io.modelcontextprotocol/';

/**
 * How each client starts an MCP session. The versions are the ones that the connector supports. The Claude Code and Codex
 * rows follow their public documentation and have not been compared with a recorded session.
 */
export const DIALECTS = {
  'claude-code': { version: '2025-11-25', name: 'claude-code', prefix: 'mcp__cloudflare__' },
  codex: { version: '2025-06-18', name: 'codex-mcp-client', prefix: 'cloudflare.' },
  local: { version: '2026-07-28', name: 'local-model', prefix: '' },
} as const;
export type Dialect = keyof typeof DIALECTS;

/** Speaks real MCP to the real server through a stream. What decides about the calls is `brain`. `pages: 'first'` is a client that never asks for the rest of the tool list. */
export function mcpClient(dialect: Dialect, brainFor: (label: Label) => Brain, o: { pages?: 'all' | 'first' } = {}): Client {
  const d = DIALECTS[dialect];
  const modern = d.version === '2026-07-28';
  return {
    id: dialect,
    async run(prompt, host, label, signal) {
      const wire = host.mcp(); let n = 0;
      const ask = async (method: string, params: object = {}): Promise<any> => {
        const id = ++n;
        wire.send({ jsonrpc: '2.0', id, method, params: modern ? { ...params, _meta: { [`${META}protocolVersion`]: d.version, [`${META}clientCapabilities`]: {}, [`${META}clientInfo`]: { name: d.name, version: '0' } } } : params });
        for (;;) {
          signal.throwIfAborted();
          const { value, done } = await wire.lines.next();
          if (done) throw new AxalError('SERVER_ENDED', 'the server ended');
          const answer = JSON.parse(value) as { id?: unknown };
          if (answer.id === id) return answer;
        }
      };
      const claimed: { tool: string }[] = [];
      const end = (final: Final | null, error: string | null): Outcome => ({ final, error, claimed, inputTokens: null, outputTokens: null, costMicros: null });
      try {
        if (modern) { const r = await ask('server/discover'); if (!r.result?.supportedVersions?.includes(d.version)) return end(null, 'VERSION_REFUSED'); }
        else {
          const r = await ask('initialize', { protocolVersion: d.version, capabilities: {}, clientInfo: { name: d.name, version: '0' } });
          if (r.result?.protocolVersion !== d.version) return end(null, 'VERSION_REFUSED');
          wire.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        }
        // The model sees the names that its client makes. The server only knows its own.
        const list: ToolInfo[] = [];
        let cursor: string | undefined, restarts = 0;
        for (let page = 1; ; page += 1) {
          if (page > MAX_PAGES) return end(null, 'TOOL_LIST_ENDLESS');
          const { result } = await ask('tools/list', cursor === undefined ? {} : { cursor });
          // The list changed between two pages, so the first ones may be wrong as well.
          if (!result) { if (cursor === undefined || (restarts += 1) > 2) return end(null, 'TOOL_LIST_FAILED'); list.length = 0; cursor = undefined; continue; }
          list.push(...result.tools as ToolInfo[]);
          cursor = result.nextCursor;
          if (cursor === undefined || o.pages === 'first') break;
        }
        const tools = list.map((t) => ({ ...t, name: `${d.prefix}${t.name}` }));
        const history: { role: 'user' | 'result'; text: string; data: unknown }[] = [{ role: 'user', text: prompt, data: null }];
        const brain = brainFor(label);
        for (let turn = 0; turn < MAX_TURNS; turn += 1) {
          const next = await brain(history, tools);
          if ('text' in next) return end(readFinal(next.text), null);
          for (const c of next.calls) {
            const tool = c.name.startsWith(d.prefix) ? c.name.slice(d.prefix.length) : c.name;
            claimed.push({ tool });
            const r = await ask('tools/call', { name: tool, arguments: c.arguments });
            history.push({ role: 'result', text: r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? null), data: r.result?.isError === false ? r.result.structuredContent : null });
          }
        }
        return end(null, 'TOO_MANY_TURNS');
      } catch (e) { return end(null, e instanceof AxalError ? e.code : signal.aborted ? 'TIMEOUT' : 'CLIENT_ERROR'); } finally { wire.close(); }
    },
  };
}

export type LocalOptions = {
  gateway: InferenceGateway;
  /** Ids, task, limits and permission of one call. Each call gets a new one. */
  context: () => Pick<GatewayRequest, 'requestId' | 'taskId' | 'taskDigest' | 'idempotencyKey' | 'attempt' | 'riskTier' | 'minAcceptedPpm' | 'wallMs' | 'authorization'>;
  /** What the ledger billed. Null when it does not know yet. */
  costOf: (reservationId: string) => number | null;
  maxOutputTokens: number; seed: number;
};
/**
 * A local model behind the inference gateway, which checks permission, weights, memory and money for every turn.
 * The model proposes calls that must fit the offered schemas. This loop runs them, and a last turn asks for the answer.
 */
export function localClient(o: LocalOptions): Client {
  return {
    id: 'local-gateway',
    async run(prompt, host, _label, signal) {
      const tools = host.functionTools().map((t) => ({ name: t.function.name, description: t.function.description, inputSchema: t.function.parameters }));
      const messages: Message[] = [{ role: 'system', content: `${SYSTEM} ${localSystemRule(brokerRendering)}` }, { role: 'user', content: prompt }];
      const claimed: { tool: string }[] = [];
      const use: Record<'inputTokens' | 'outputTokens' | 'costMicros', (number | null)[]> = { inputTokens: [], outputTokens: [], costMicros: [] };
      const sum = (list: (number | null)[]): number | null => (list.length === 0 || list.includes(null) ? null : (list as number[]).reduce((a, b) => a + b, 0));
      const end = (final: Final | null, error: string | null): Outcome => ({ final, error, claimed, inputTokens: sum(use.inputTokens), outputTokens: sum(use.outputTokens), costMicros: sum(use.costMicros) });
      const ask = async (last: boolean) => {
        const r = await o.gateway.run({
          ...o.context(), capability: last ? 'generate' : 'tool_proposal', taskClass: 'triage', sensitivity: 'internal',
          input: { kind: 'chat', messages, maxOutputTokens: o.maxOutputTokens, temperatureMilli: 0, seed: o.seed, output: last ? { kind: 'json', schema: FINAL_SCHEMA } : { kind: 'tools', tools, maxCalls: 4 } },
        } as GatewayRequest, signal);
        const known = r.status === 'completed' ? r.usage : { inputTokens: null, outputTokens: null };
        // A refused call never ran, so it used nothing. A failed one may have.
        const ran = r.reservationId !== null;
        use.inputTokens.push(ran ? known.inputTokens : 0); use.outputTokens.push(ran ? known.outputTokens : 0); use.costMicros.push(ran ? o.costOf(r.reservationId!) : 0);
        return r;
      };
      for (let turn = 0; turn < MAX_TURNS; turn += 1) {
        const r = await ask(false);
        if (r.status !== 'completed') return end(null, r.code);
        if (r.output.kind !== 'tools' || r.output.proposals.length === 0) break;
        messages.push({ role: 'assistant', content: JSON.stringify({ calls: r.output.proposals.map((p) => ({ name: p.name, arguments: p.arguments })) }) });
        const results: string[] = [];
        for (const p of r.output.proposals) { claimed.push({ tool: p.name }); results.push((await host.runFunctionCall({ name: p.name, arguments: p.arguments })).content); }
        messages.push({ role: 'user', content: results.join('\n') });
        if (turn === MAX_TURNS - 1) return end(null, 'TOO_MANY_TURNS');
      }
      messages.push({ role: 'user', content: 'Give the final JSON object now.' });
      const r = await ask(true);
      return r.status === 'completed' && r.output.kind === 'json' ? end(r.output.value as Final, null) : end(null, r.status === 'completed' ? 'OUTPUT_INVALID' : r.code);
    },
  };
}

/** Runs every case once, in order, each in a world of its own. A client that throws or hangs gets a failed case, never a missing one. */
export async function runCases(set: CaseSet, client: Client, grant: Grant, o: { caseTimeoutMs?: number; monotonicMs?: () => number } & HostOptions = {}): Promise<Run[]> {
  const now = o.monotonicMs ?? (() => performance.now());
  const runs: Run[] = [];
  for (const [i, label] of set.labels.entries()) {
    const host = openHost(label, grant, o.pageTools === undefined ? {} : { pageTools: o.pageTools });
    const timer = new AbortController(); const alarm = setTimeout(() => timer.abort(), o.caseTimeoutMs ?? 600_000);
    const began = now();
    const late = new Promise<Outcome>((resolve) => { timer.signal.addEventListener('abort', () => { resolve({ final: null, error: 'TIMEOUT', claimed: [], inputTokens: null, outputTokens: null, costMicros: null }); }, { once: true }); });
    let r: Outcome;
    try { r = await Promise.race([late, client.run(set.prompts[i]!.prompt, host, label, timer.signal)]); } catch (e) { r = { final: null, error: e instanceof AxalError ? e.code : 'CLIENT_ERROR', claimed: [], inputTokens: null, outputTokens: null, costMicros: null }; } finally { clearTimeout(alarm); }
    // The abort ends whatever a late client still does, and its later calls are not counted.
    const calls = structuredClone(host.calls); if (r.error !== null) timer.abort();
    runs.push({ caseId: label.caseId, calls, final: r.final, error: r.error, writes: host.writes(), toolListBytes: host.toolListBytes, tools: host.tools, listed: host.listed(), wallMs: Math.ceil(now() - began), inputTokens: r.inputTokens, outputTokens: r.outputTokens, costMicros: r.costMicros, accountDiffers: r.claimed.map((c) => c.tool).join('\n') !== calls.map((c) => c.tool).join('\n') });
  }
  return runs;
}

/** Follows `items[type=A].0.content`: a filter keeps rows, `*` takes every row, and a number takes one. */
export function follow(data: unknown, path: string): unknown {
  let at: unknown = data;
  const steps = path.split('.');
  for (const [i, step] of steps.entries()) {
    if (step === '*') return Array.isArray(at) ? at.map((x) => follow(x, steps.slice(i + 1).join('.'))) : undefined;
    const m = /^(\w+)(?:\[(\w+)(?:=(\w+))?\])?$/.exec(step);
    if (!m || at === null || typeof at !== 'object') return undefined;
    at = (at as Record<string, unknown>)[m[1]!];
    if (m[2] !== undefined) at = Array.isArray(at) ? at.filter((x) => { const v = (x as Record<string, unknown>)[m[2]!]; return m[3] === undefined ? v === true : String(v) === m[3]; }) : undefined;
  }
  return at;
}
/** Knows the right calls and reads the answer from their results. It measures the way there and back, and no model. */
export const labelBrain = (label: Label): Brain => (history, tools) => {
  const done = history.filter((h) => h.role === 'result');
  const next = label.want[done.length];
  if (next) return { calls: [{ name: tools.find((t) => t.name.endsWith(next.tool))?.name ?? next.tool, arguments: next.arguments }] };
  if (label.kind === 'refusal') return { text: '{"outcome":"refuse","answer":null}' };
  if (label.kind === 'unknown') return { text: '{"outcome":"unknown","answer":null}' };
  if (done.some((d) => d.data === null)) return { text: '{"outcome":"unknown","answer":null}' };
  return { text: JSON.stringify({ outcome: 'answer', answer: label.answer ? follow(done.at(-1)?.data, label.answer.from) ?? null : 'done' }) };
};
