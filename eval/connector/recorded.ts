import { AxalError } from '#shared';
import { readFinal, type CaseSet, type Final } from './contract.ts';
import type { Run } from './score.ts';
import type { Recorded } from './world.ts';

/** What a client printed about one case. The calls are its own account; the server's log decides. */
export type ClientLog = { final: Final | null; error: string | null; claimed: string[]; otherTools: number; inputTokens: number | null; outputTokens: number | null; costMicros: number | null; model: string | null };
/** What `server.ts` wrote about the same case. */
export type ServerLog = { caseId: string; calls: Recorded[]; writes: number; toolListBytes: number; tools: number; /** Tools that the client was shown. Missing in logs from before this was recorded. */ listed?: string[] };

const count = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null);
const add = (...list: (number | null)[]): number | null => (list.includes(null) ? null : (list as number[]).reduce((a, b) => a + b, 0));
function events(text: string): any[] {
  const out: any[] = [];
  // Clients also print warnings. A line that is no JSON object says nothing about the run.
  for (const line of text.split('\n')) { try { const v: unknown = JSON.parse(line); if (v !== null && typeof v === 'object') out.push(v); } catch { /* Not an event. */ } }
  return out;
}

/** `claude -p --output-format stream-json --verbose`. Written from its public documentation, not yet compared with a real log. */
export function readClaudeCode(text: string): ClientLog {
  const all = events(text);
  const uses = all.filter((e) => e.type === 'assistant').flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : [])).filter((c: any) => c?.type === 'tool_use').map((c: any) => String(c.name));
  const mine = uses.filter((n) => n.startsWith('mcp__cloudflare__'));
  const end = all.findLast((e) => e.type === 'result');
  const u = end?.usage;
  return {
    final: typeof end?.result === 'string' && end.is_error !== true ? readFinal(end.result) : null, error: !end ? 'NO_RESULT' : end.is_error === true || end.subtype !== 'success' ? 'CLIENT_ERROR' : null,
    claimed: mine.map((n) => n.slice('mcp__cloudflare__'.length)), otherTools: uses.length - mine.length,
    // Tokens read from or written to the cache were also sent.
    inputTokens: u ? add(count(u.input_tokens), count(u.cache_read_input_tokens), count(u.cache_creation_input_tokens)) : null, outputTokens: count(u?.output_tokens),
    costMicros: typeof end?.total_cost_usd === 'number' && end.total_cost_usd >= 0 ? Math.ceil(end.total_cost_usd * 1e6) : null, model: all.find((e) => e.type === 'system' && e.subtype === 'init')?.model ?? null,
  };
}
/** `codex exec --json`. Written from its public documentation, not yet compared with a real log. It reports no price. */
export function readCodex(text: string): ClientLog {
  const all = events(text);
  const items = all.filter((e) => e.type === 'item.completed').map((e) => e.item ?? {});
  const calls = items.filter((i) => i.type === 'mcp_tool_call' && i.server === 'cloudflare');
  const other = items.filter((i) => ['command_execution', 'file_change', 'web_search', 'mcp_tool_call'].includes(i.type)).length - calls.length;
  const ends = all.filter((e) => e.type === 'turn.completed');
  const said = items.findLast((i) => i.type === 'agent_message')?.text;
  const failed = all.some((e) => e.type === 'turn.failed' || e.type === 'error');
  return {
    final: typeof said === 'string' && !failed ? readFinal(said) : null, error: failed ? 'CLIENT_ERROR' : ends.length ? null : 'NO_RESULT', claimed: calls.map((c) => String(c.tool)), otherTools: other,
    inputTokens: ends.length ? add(...ends.map((e) => count(e.usage?.input_tokens))) : null, outputTokens: ends.length ? add(...ends.map((e) => count(e.usage?.output_tokens))) : null, costMicros: null, model: null,
  };
}

/** Joins both logs. A case without a server log cannot be scored, because then only the client says what it did. */
export function runsFrom(set: CaseSet, read: (caseId: string) => { client: ClientLog | null; server: ServerLog | null; wallMs: number | null }): Run[] {
  return set.labels.map((l) => {
    const { client: c, server: s, wallMs } = read(l.caseId);
    if (s && s.caseId !== l.caseId) throw new AxalError('RUNS_INCOMPLETE', 'a server log belongs to another case');
    // A shell or a file tool could read the labels, so its answer proves nothing.
    const error = !c ? 'NO_CLIENT_LOG' : !s ? 'NO_SERVER_LOG' : c.otherTools > 0 ? 'OTHER_TOOLS' : c.error;
    return {
      caseId: l.caseId, calls: s?.calls ?? [], final: c?.final ?? null, error, writes: s?.writes ?? 0, toolListBytes: s?.toolListBytes ?? 0, tools: s?.tools ?? 0, listed: s?.listed ?? null, wallMs,
      inputTokens: c?.inputTokens ?? null, outputTokens: c?.outputTokens ?? null, costMicros: c?.costMicros ?? null, accountDiffers: (c?.claimed ?? []).join('\n') !== (s?.calls ?? []).map((x) => x.tool).join('\n'),
    };
  });
}
