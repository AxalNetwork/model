import { AxalError, digestOf } from '../contracts.ts';
import type { Connector, Operation } from '../architecture/types.ts';
import { McpSession, MODERN_VERSIONS } from './server.ts';
import { assertChoice, TARGETS_TOOL, TASKS, toolName, toolsOf, type Task, type ToolChoice, type ToolPins } from './tools.ts';

/** The rules below. Another rule, weight or word list is another version, so two results can be compared. */
export const PROFILE_SELECTOR = 'axal-cloudflare-tools/1';
/** What a host knows before the model has answered. The text may come from anybody: it only chooses among tools that are granted. */
export type Intent = { tasks?: readonly Task[]; /** The words of the request, as a person wrote them. */ text?: string };
export type ProfileOptions = {
  /** Most bytes of the whole answer to `tools/list`: envelope, `_meta` and tools. */
  maxBytes: number;
  outputSchemas?: ToolChoice['outputSchemas']; pins?: ToolPins;
};
export type ToolProfile = {
  selector: string; registryDigest: string;
  /** `fallback`: the words said nothing about any tool, so the list stays whole and comes in pages. */
  basis: 'tasks' | 'text' | 'fallback';
  /** In the order of the list, with `cloudflare_targets`. */
  tools: string[];
  /** Tools that the words also fit, best first, and that had no room. */
  omitted: string[];
  maxBytes: number;
  /** The largest answer, with an id as long as a UUID, and how many answers the list takes. */
  bytes: number; pages: number;
  /** `vc.axal/toolsDigest` of the list that a client gets. */
  catalogueDigest: string;
  /** Over everything above. */
  digest: string;
  /** For `McpSession`, `serveStdio`, `functionTools` and `runFunctionCall`. Give a server the same `maxBytes` as `discovery`. */
  choice: ToolChoice;
};

const MAX_TEXT = 20_000;
const WEIGHTS = { name: 3, rest: 1 } as const;
/** Words that say how somebody asks and not what about. */
const COMMON = new Set(('a about all an and any are as at be been but by can cloudflare could data did do does each every find for from get give had has have how i if in into is it its last let list '
  + 'look many may me more most much my name need no not now of on one only or our out please read see she should show so some tell than that the their them then there these they this those to up us use used was we what when where which who why will with would you your').split(' '));
/** Lower case, without the endings that turn `deploy` into `deployments`. */
export const wordsOf = (text: string): string[] => (text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !COMMON.has(w)).map((w) => {
  const one = w.endsWith('ies') && w.length > 4 ? `${w.slice(0, -3)}y` : w.endsWith('s') && !w.endsWith('ss') && w.length > 3 ? w.slice(0, -1) : w;
  const end = ['ment', 'ing', 'ed'].find((e) => one.endsWith(e) && one.length - e.length >= 4);
  return end ? one.slice(0, -end.length) : one;
}).filter((w) => !COMMON.has(w));
/** What the registry says about one operation. `name` is what it is called, and `rest` is everything else. */
const metadata = (o: Operation): { name: string[]; rest: string[] } => ({
  name: wordsOf(`${o.id.replaceAll('.', ' ')} ${o.title} ${o.product}`),
  rest: wordsOf([o.description, ...Object.entries(o.input).flatMap(([k, p]) => [k, p.description]), JSON.stringify(Object.keys(o.result.fields))].join(' ')),
});
/** BM25 over the tools of this caller only, so a tool that is not granted has no influence. Equal scores keep the order of the list. */
function ranked(operations: readonly Operation[], text: string): { id: string; score: number; named: boolean }[] {
  const asked = [...new Set(wordsOf(text))];
  const docs = operations.map((o) => {
    const m = metadata(o), count = new Map<string, number>();
    for (const part of ['name', 'rest'] as const) for (const w of m[part]) count.set(w, (count.get(w) ?? 0) + WEIGHTS[part]);
    return { id: o.id, count, names: new Set(m.name), length: [...count.values()].reduce((a, b) => a + b, 0) };
  });
  const mean = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1);
  const rare = new Map(asked.map((w) => { const df = docs.filter((d) => d.count.has(w)).length; return [w, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))]; }));
  return docs.map((d) => ({
    id: d.id, named: asked.some((w) => d.names.has(w)),
    score: asked.reduce((sum, w) => { const f = d.count.get(w) ?? 0; return sum + (rare.get(w) ?? 0) * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.length / mean)); }, 0),
  })).filter((d) => d.score > 0).sort((a, b) => b.score - a.score);
}

const bytesOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));
const META = { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSIONS[0], 'io.modelcontextprotocol/clientCapabilities': {} };
type Answer = { result?: { tools: { name: string }[]; nextCursor?: string; _meta: Record<string, string> }; error?: { data?: { code?: string } } };
/** The end of a cursor is a time inside it. With as many digits as a real one, the pages are as long as real ones, and the same every time. */
const LIKE_TODAY = { nowMs: () => 1_800_000_000_000 };
/** Asks a real session, so the bytes are those of a real answer. */
async function listed(connector: Connector, choice: ToolChoice, maxBytes?: number): Promise<{ tools: string[]; bytes: number; pages: number; digest: string }> {
  const session = new McpSession(connector, { ...choice, ...(maxBytes === undefined ? {} : { discovery: { clock: LIKE_TODAY, maxBytes } }) });
  const tools: string[] = [];
  let bytes = 0, pages = 0, digest = '', cursor: string | undefined;
  do {
    const answer = await session.handle({ jsonrpc: '2.0', id: '00000000-0000-4000-8000-000000000000', method: 'tools/list', params: { ...(cursor === undefined ? {} : { cursor }), _meta: META } }) as Answer;
    if (!answer.result) throw new AxalError(answer.error?.data?.code === 'TOOL_TOO_LARGE' ? 'PROFILE_TOO_LARGE' : 'PROFILE_CHANGED', 'the list of tools could not be read to its end');
    bytes = Math.max(bytes, bytesOf(answer)); pages += 1; digest = String(answer.result._meta['vc.axal/toolsDigest']);
    tools.push(...answer.result.tools.map((t) => t.name)); cursor = answer.result.nextCursor;
  } while (cursor !== undefined);
  return { tools, bytes, pages, digest };
}

/**
 * Chooses the tools for one piece of work, before any model has seen it. It reads the intent, the metadata of the
 * tools that this caller may use now, and the limit, and nothing else. It only ever takes away: the server and the
 * connector check every list and every call again.
 *
 * - `tasks` alone: all their tools, or `PROFILE_TOO_LARGE`. The host asked for them by name, so none is left out quietly.
 * - `text`, with or without `tasks`: the tools whose metadata fits the words best, as many as have room.
 * - Words that name no tool: with `tasks` as above, otherwise the whole list in pages.
 */
export async function selectTools(connector: Connector, intent: Intent, options: ProfileOptions): Promise<ToolProfile> {
  const { tasks, text } = intent, { maxBytes, outputSchemas, pins } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16 * 1024 * 1024) throw new AxalError('PROFILE_INVALID', 'maxBytes is from 1 kB to 16 MB');
  if (text !== undefined && (typeof text !== 'string' || text.length > MAX_TEXT)) throw new AxalError('PROFILE_INVALID', `the text is a string of at most ${MAX_TEXT} characters`);
  const shape: ToolChoice = { ...(outputSchemas === undefined ? {} : { outputSchemas }), ...(pins ? { pins } : {}) }, within: ToolChoice = { ...shape, ...(tasks ? { tasks } : {}) };
  assertChoice(within);
  // The first question also checks a credential whose lease has ended.
  const frame = await listed(connector, { ...shape, tools: [] });
  const tooLarge = (bytes: number): never => { throw new AxalError('PROFILE_TOO_LARGE', `the smallest list for this work takes ${bytes} bytes and the limit is ${maxBytes}: raise it, choose fewer tasks or shorter output schemas`); };
  if (frame.bytes > maxBytes) tooLarge(frame.bytes);
  const sizes = new Map(toolsOf(connector, within).map((t) => [t.name, bytesOf(t) + 1])), wanted = (id: string): boolean => sizes.has(toolName(id));
  const found = text === undefined ? [] : ranked(connector.discover(wanted).map((d) => d.operation).filter((o) => wanted(o.id)), text);

  let basis: ToolProfile['basis'], choice: ToolChoice, omitted: string[] = [];
  if (found.some((f) => f.named)) {
    const tools: string[] = [];
    let bytes = frame.bytes;
    for (const name of found.map((f) => toolName(f.id))) {
      const size = sizes.get(name) ?? Infinity;
      if (bytes + size <= maxBytes) { tools.push(name); bytes += size; } else omitted.push(name);
    }
    if (tools.length === 0) tooLarge(frame.bytes + Math.min(...omitted.map((name) => sizes.get(name) ?? Infinity)));
    basis = 'text'; choice = { ...shape, tools };
  } else if (tasks) {
    const bytes = frame.bytes + [...sizes].reduce((n, [name, size]) => n + (name === TARGETS_TOOL ? 0 : size), 0);
    if (bytes > maxBytes) tooLarge(bytes);
    basis = 'tasks'; choice = within;
  } else { basis = 'fallback'; choice = shape; }

  const list = await listed(connector, choice, maxBytes);
  const profile = { selector: PROFILE_SELECTOR, registryDigest: connector.registryDigest, basis, tools: list.tools, omitted, maxBytes, bytes: list.bytes, pages: list.pages, catalogueDigest: list.digest };
  return { ...profile, digest: digestOf(profile), choice };
}
/** The tasks and rules of this version, for `contracts/tool-profiles.json`. A change there needs a new version. */
export const profileManifest = (operations: readonly Operation[]): { selector: string; rules: string; tasks: Record<string, string[]> } => ({
  selector: PROFILE_SELECTOR,
  rules: digestOf({ weights: WEIGHTS, common: [...COMMON].sort(), index: operations.map((o) => [o.id, metadata(o)]) }),
  tasks: Object.fromEntries(Object.entries(TASKS).map(([task, begins]) => [task, operations.filter((o) => begins.some((b) => o.id.startsWith(b))).map((o) => o.id)])),
});
