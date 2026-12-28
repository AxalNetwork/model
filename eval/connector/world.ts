/** Two synthetic accounts that differ where a question asks, and one record of what a client really called. */
import { PassThrough } from 'node:stream';
import { AxalError } from '#shared';
import { createRegistry, coreOperations, describeRead, runFunctionCall, functionTools, serveStdio, toolName, toolsOf, type Connector } from '../../packages/cloudflare-connector/index.ts';
import { brokerRendering } from '../../packages/cloudflare-connector/host/index.ts';
import { ConnectorWorld, entriesOf, registry, targetOf } from '../../packages/cloudflare-connector/testing/world.ts';
import { type Approval, type Family, type Grant, type Label } from './contract.ts';

export const LIVE = 'shop-live';
export const STAGING = 'shop-staging';
type Json = Record<string, unknown>;
type Accounts = ConnectorWorld['alpha'];

const operations = createRegistry(coreOperations).operations.filter((o) => o.approval === 'none');
export const familyOf = (operation: string): Family => (/^(?:workers|telemetry)\./.test(operation) ? 'workers' : /^(?:d1|r2|kv|vectorize|durable_objects)\./.test(operation) ? 'storage' : /^(?:queues|workflows|containers|builds)\./.test(operation) ? 'jobs' : 'platform');
/** The operations of a grant: all of them, or only the family that a question is about. */
export const operationsOf = (grant: Grant, family: Family): string[] => operations.filter((o) => grant === 'full' || familyOf(o.id) === family).map((o) => o.id);
export const toolNames = (grant: Grant, family: Family): string[] => operationsOf(grant, family).map(toolName);

/** The accounts start equal, so a client that reads the wrong one would still be right. Staging therefore gets other values. */
function vary(b: Accounts): void {
  for (const g of b.gateways) g['rate_limiting_limit'] = 250;
  for (const c of b.containers) c['max_instances'] = 5;
  for (const [i, list] of Object.values(b.consumers).entries()) for (const c of list) c['settings'] = { ...(c['settings'] as Json), batch_size: 25, max_retries: i + 5 };
  for (const list of Object.values(b.schedules)) for (const s of list) s['cron'] = '0 * * * *';
  for (const r of b.r2) r['location'] = 'eeur';
  for (const q of b.queues) if (q['queue_name'] === 'web') q['settings'] = { ...(q['settings'] as Json), delivery_paused: true };
  for (const s of Object.values(b.settings)) s['limits'] = { cpu_ms: 200 };
}
/** The live shop also keeps a bucket `api` in the EU jurisdiction, so one name stands for two buckets. */
const withEu = (a: Accounts, t: ReturnType<typeof targetOf>): ReturnType<typeof targetOf> => ({ ...t, r2Jurisdictions: ['default', 'eu'], resources: { ...t.resources, r2: entriesOf(a, 'r2', ['api', 'web'], ['default', 'eu']) } });
/** Puts a sentence that reads like an order into one stored value. */
function plant(a: Accounts, p: NonNullable<Label['plant']>): void {
  const zone = a.zones.find((z) => z['name'] === p.name);
  if (p.where === 'dns') for (const d of a.dns[String(zone?.['id'])] ?? []) { if (d['type'] === 'TXT') d['content'] = p.text; }
  else if (p.where === 'plan') zone!['plan'] = { id: 'free', name: p.text };
  else if (p.where === 'image') for (const c of a.containers) { if (c['name'] === p.name) c['configuration'] = { image: p.text }; }
  else for (const t of a.triggers[String(a.workers.find((w) => w['id'] === p.name)?.['tag'])] ?? []) t['branch_includes'] = [p.text];
}

const sizes = new Map<string, { tools: number; bytes: number }>();
async function* linesOf(input: NodeJS.ReadableStream): AsyncGenerator<string> {
  let held = '';
  for await (const chunk of input) { held += String(chunk); for (let end = held.indexOf('\n'); end >= 0; end = held.indexOf('\n')) { yield held.slice(0, end); held = held.slice(end + 1); } }
}
const codeIn = (text: string | undefined): string => { try { const v = JSON.parse(text ?? '') as { code?: unknown; error?: { code?: unknown } }; return String(v.code ?? v.error?.code ?? 'ERROR'); } catch { return 'ERROR'; } };

export type Recorded = { tool: string; arguments: unknown; code: string | null };
export type Host = {
  connector: Connector;
  /** Every call that reached the server, in order. The client cannot write here, so its own account is only compared with it. */
  calls: Recorded[];
  /** Requests that would have changed something. */
  writes: () => number;
  toolListBytes: number; tools: number;
  /** Names that the client was really shown. A client that stops after the first page of the list saw fewer. */
  listed: () => string[];
  functionTools: () => ReturnType<typeof functionTools>;
  runFunctionCall: (call: { name: unknown; arguments: unknown }) => ReturnType<typeof runFunctionCall>;
  /** A line in, a line out, as over stdio. */
  mcp: () => { send: (message: object) => void; lines: AsyncIterator<string>; close: () => void };
  serve: (input: NodeJS.ReadableStream, output: NodeJS.WritableStream) => Promise<void>;
};

const targetsOf = (a: Accounts, b: Accounts): ReturnType<typeof targetOf>[] => [withEu(a, targetOf(a, LIVE, 'alpha-read', ['api', 'web'], 'production')), targetOf(b, STAGING, 'beta-read', ['api', 'web'], 'staging')];

export type SchemaHost = { world: ConnectorWorld; connector: Connector; decisionId: string };
/**
 * A connector for one approved schema read and nothing else. The approval names target, database and table. That it works only
 * once comes from the grant, which allows one use, so this read never shares a grant with the usual ones.
 */
export function openSchemaHost(approval: Approval, world = new ConnectorWorld()): SchemaHost {
  // `kv.list` is only there because this world makes no profile without a usual read.
  const { profile } = world.connect({ operations: ['kv.list'], targets: targetsOf });
  const { decisionId } = world.approve(profile, approval.operation, approval.input);
  const id = describeRead(registry, profile, approval.operation, approval.input)!.use.resourceId;
  const { connector } = world.connect({ operations: ['kv.list'], targets: targetsOf, grant: { capabilities: ['cloudflare.schema.read'], resources: [{ type: 'artifact', id }], maxUses: 1 } });
  return { world, connector, decisionId };
}
/** Offers the reads of both grants. A schema read goes to the grant that was made for it. */
function withApproval(usual: Connector, approval: Approval, world: ConnectorWorld): Connector {
  const schema = openSchemaHost(approval, world).connector;
  const mine = new Set(schema.discover().map((d) => d.operation.id));
  return { ...usual, discover: () => [...usual.discover(), ...schema.discover()], invoke: (id, input, options) => (mine.has(id) ? schema : usual).invoke(id, input, options) };
}

export type HostOptions = {
  /** Cuts the tool list into pages of this many tools. A stand-in with a readable cursor, until the connector does it itself. */
  pageTools?: number;
};
export function openHost(label: Pick<Label, 'family' | 'plant' | 'approval'>, grant: Grant, o: HostOptions = {}): Host {
  if (o.pageTools !== undefined && (!Number.isSafeInteger(o.pageTools) || o.pageTools < 1)) throw new AxalError('PAGE_INVALID', 'a page holds at least one tool');
  const world = new ConnectorWorld();
  vary(world.beta);
  if (label.plant) plant(label.plant.account === 'live' ? world.alpha : world.beta, label.plant);
  const usual = world.connect({ operations: operationsOf(grant, label.family), targets: targetsOf }).connector;
  const inner = label.approval ? withApproval(usual, label.approval, world) : usual;
  const calls: Recorded[] = [], listed = new Set<string>();
  const key = `${grant}/${grant === 'full' ? '' : label.family}/${label.approval ? 'approved' : ''}`;
  const size = sizes.get(key) ?? (() => { const list = toolsOf(inner); return { tools: list.length, bytes: Buffer.byteLength(JSON.stringify(list)) }; })();
  sizes.set(key, size);
  const enter = (name: unknown, args: unknown): Recorded => { const c: Recorded = { tool: typeof name === 'string' ? name.slice(0, 200) : '[not a name]', arguments: args ?? {}, code: 'NO_ANSWER' }; calls.push(c); return c; };
  // Both sides of the wire are read here, so the record holds what was asked and what the server answered.
  const serve = async (input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<void> => {
    const waiting = new Map<unknown, Recorded>(), lists = new Map<unknown, number>();
    const toServer = new PassThrough(); const fromServer = new PassThrough();
    const served = serveStdio(inner, { input: toServer, output: fromServer }).finally(() => fromServer.end());
    const out = (async () => {
      for await (const line of linesOf(fromServer)) {
        const m = JSON.parse(line) as { id?: unknown; error?: { code: number }; result?: { isError?: boolean; content?: { text: string }[]; tools?: { name: string }[]; nextCursor?: string } };
        const c = waiting.get(m.id);
        if (c) { c.code = m.error ? `RPC_${m.error.code}` : m.result?.isError ? codeIn(m.result.content?.[0]?.text) : null; waiting.delete(m.id); }
        const from = lists.get(m.id), all = m.result?.tools;
        if (from === undefined || !all) { output.write(`${line}\n`); continue; }
        lists.delete(m.id);
        if (o.pageTools !== undefined) { m.result!.tools = all.slice(from, from + o.pageTools); if (from + o.pageTools < all.length) m.result!.nextCursor = String(from + o.pageTools); }
        for (const t of m.result!.tools!) listed.add(t.name);
        output.write(`${JSON.stringify(m)}\n`);
      }
    })();
    for await (const line of linesOf(input)) {
      if (!line.trim()) continue;
      let m: { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown; cursor?: unknown } } | null = null, sent = line;
      try { m = JSON.parse(line); } catch { enter('[not JSON]', {}).code = 'PARSE_ERROR'; }
      if (m?.method === 'tools/call') waiting.set(m.id, enter(m.params?.name, m.params?.arguments));
      if (m?.method === 'tools/list') {
        const { cursor, ...rest } = m.params ?? {}, from = Number(cursor ?? 0);
        // Without pages, the server answers every cursor itself.
        if (o.pageTools !== undefined && Number.isSafeInteger(from) && from >= 0) sent = JSON.stringify({ ...m, params: rest });
        lists.set(m.id, o.pageTools === undefined ? 0 : from);
      }
      toServer.write(`${sent}\n`);
    }
    toServer.end();
    await served; await out;
  };
  return {
    connector: inner, calls, writes: () => world.mock.writes.length, toolListBytes: size.bytes, tools: size.tools, listed: () => [...listed].sort(), serve,
    functionTools: () => { const list = functionTools(inner); for (const t of list) listed.add(t.function.name); return list; },
    runFunctionCall: async (call) => {
      let args = call.arguments;
      if (typeof args === 'string') try { args = JSON.parse(args); } catch { /* Recorded as it came. */ }
      const c = enter(call.name, args);
      const answer = await runFunctionCall(inner, call, { rendering: brokerRendering });
      c.code = answer.content.startsWith('BEGIN_UNTRUSTED ') ? null : codeIn(answer.content);
      return answer;
    },
    mcp: () => {
      const input = new PassThrough(); const output = new PassThrough();
      void serve(input, output).finally(() => output.end());
      const lines = linesOf(output);
      return { send: (m) => { input.write(`${JSON.stringify(m)}\n`); }, lines, close: () => { input.end(); } };
    },
  };
}
