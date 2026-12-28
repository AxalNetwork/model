/**
 * Evidence of one read that another person can check without an account: the requests and answers with
 * every name, id and value replaced, and what the connector made of them. `verify` runs the same
 * connector on the evidence again. It sends nothing, and it does not show that Cloudflare gave the answers.
 */
import { createHmac } from 'node:crypto';
import { compileSchema, digestOf, ManualClock, scanValue } from '../contracts.ts';
import { createConnector, createHostReader } from '../architecture/connector.ts';
import { createHostRegistry, createRegistry } from '../architecture/define.ts';
import type { HostReader } from '../architecture/host-records.ts';
import { hostOperations } from '../architecture/host-operations.ts';
import { coreOperations } from '../architecture/operations.ts';
import { INTERFACE_VERSION, JURISDICTIONS, type AuthorizationPort, type Connector, type Field, type GraphqlRequest, type GraphqlTransport, type Item, type JsonTemplate, type Operation, type ProjectProfile, type ProviderResponse, type RestRequest, type RestTransport, type ScopeEntry, type TransportOptions, type Use } from '../architecture/types.ts';
import { parseRatePolicy, RATE_DEFAULTS } from '../security/policy.ts';
import { RequestQuota } from '../security/quota.ts';
import { MemoryRate } from '../security/rate.ts';
import { at, isObject } from '../security/response.ts';

type Json = Record<string, unknown>;
type AnyRequest = RestRequest | GraphqlRequest;
/** What a transport saw, in memory only. `body` is undefined when the answer was no JSON object, and `response` is null when none came. */
type Raw = { request: AnyRequest; response: { status: number; headers: Record<string, string>; body: Json | undefined } | null };
/** One call of the operation. `next` goes on with the cursor of the call before it. */
export type Step = { input: Item; next: boolean };
export type Seen = { ok: boolean; code: string | null; items: number; complete: boolean | null; outside: boolean; /** Digest of which field of which item is present, and its type. */ shape: string | null; requests: number };
export type Bundle = {
  schemaVersion: '1.0.0'; kind: 'CloudflareReplayBundle'; synthetic: boolean; operation: string; operationDigest: string; interfaceVersion: string;
  profile: ProjectProfile; steps: Step[]; exchanges: { request: Json; response: { status: number; headers: Record<string, string>; body: Json | null } | null }[]; seen: Seen[];
};
export class ReplayError extends Error { readonly code: string; constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; } }
const fail = (code: string, message: string): never => { throw new ReplayError(code, message); };

const client = createRegistry(coreOperations), host = createHostRegistry(hostOperations);
export const operationOf = (id: string): { op: Operation; digest: string } => { const r = client.get(id) ? client : host, op = r.get(id); return op ? { op, digest: r.digestOf(id) } : fail('OPERATION_UNKNOWN', 'this version has no such operation'); };

/** Passes requests on and keeps what was said. It never sees the credential in what it keeps. */
export class Recorder implements RestTransport, GraphqlTransport {
  readonly raw: Raw[] = [];
  readonly #inner: RestTransport & GraphqlTransport;
  constructor(inner: RestTransport & GraphqlTransport) { this.#inner = inner; }
  async #keep(request: AnyRequest, send: () => Promise<ProviderResponse>): Promise<ProviderResponse> {
    const entry: Raw = { request: structuredClone(request), response: null };
    this.raw.push(entry);
    const answer = await send();
    let body: Json | undefined;
    try { const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(answer.body)) as unknown; if (isObject(v)) body = v; } catch { /* It stays undefined. */ }
    entry.response = { status: answer.status, headers: { ...answer.headers }, body };
    return answer;
  }
  send(request: RestRequest, how: TransportOptions): Promise<ProviderResponse> { return this.#keep(request, () => this.#inner.send(request, how)); }
  query(request: GraphqlRequest, how: TransportOptions): Promise<ProviderResponse> { return this.#keep(request, () => this.#inner.query(request, how)); }
}

const HEX = /^[0-9a-f]{32}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
/** The same value always gets the same stand-in with one key. Without the key nobody can try out names. */
class Masks {
  readonly #key: Uint8Array;
  readonly known = new Set<string>();
  constructor(key: Uint8Array) { if (key.byteLength < 32) fail('KEY_INVALID', 'the key for the stand-ins needs 32 bytes'); this.#key = key; }
  of(value: string): string {
    if (value === '') return value;
    if (value.length >= 3) this.known.add(value);
    const h = createHmac('sha256', this.#key).update(value).digest('hex');
    if (HEX.test(value)) return h.slice(0, 32);
    if (UUID.test(value)) return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join('-');
    return `x${h.slice(0, 16)}`;
  }
}
/** Keeps the type of a value and nothing else, so that the wrong type is still wrong. */
const typeOnly = (v: unknown, m: Masks): unknown => (typeof v === 'string' ? m.of(v) : typeof v === 'number' ? (v === 0 ? 0 : Number.isSafeInteger(v) ? 1 : 1.5) : typeof v === 'boolean' ? true : Array.isArray(v) ? [] : v === null || v === undefined ? v : {});
function put(into: Json, path: string, value: unknown): void {
  const parts = path.split('.'), last = String(parts.pop());
  let o = into;
  for (const p of parts) { if (!isObject(o[p]) && !Array.isArray(o[p])) o[p] = {}; o = o[p] as Json; }
  if (value !== undefined && !(isObject(o[last]) && isObject(value))) o[last] = value;
}
/** Only what the connector reads. Anything else in the answer is left out, and so never in the evidence. */
function maskItem(fields: Record<string, Field>, extra: readonly string[], item: unknown, m: Masks): unknown {
  if (!isObject(item)) return typeOnly(item, m);
  const out: Json = {};
  for (const path of extra) put(out, path, typeOnly(at(item, path), m));
  for (const f of Object.values(fields)) {
    const v = at(item, f.from);
    if (f.type === 'ref') {
      // Which kind a binding is, and where a bucket lies, decide how the connector reads the field.
      if (f.when) { const kind = at(item, f.when.from); put(out, f.when.from, kind === f.when.equals ? kind : at(out, f.when.from) ?? typeOnly(kind, m)); }
      if (f.jurisdictionFrom) { const place = at(item, f.jurisdictionFrom); put(out, f.jurisdictionFrom, (JURISDICTIONS as readonly unknown[]).includes(place) ? place : typeOnly(place, m)); }
    }
    if (f.type === 'param') put(out, f.from, (JURISDICTIONS as readonly unknown[]).includes(v) ? v : typeOnly(v, m));
    else if (f.type === 'list' && Array.isArray(v)) put(out, f.from, v.map((x) => maskItem(f.fields, [], x, m)));
    else if (f.type === 'strings' && Array.isArray(v)) put(out, f.from, v.map((x) => typeOnly(x, m)));
    // A sibling may have kept this path already, because its value is a known word.
    else if (at(out, f.from) === undefined) put(out, f.from, typeOnly(v, m));
  }
  return out;
}
/** Text of an error is dropped. Only the two meanings that the connector tells apart stay. */
const maskError = (e: unknown): Json => ({ ...(Number.isSafeInteger(at(e, 'code')) ? { code: at(e, 'code') } : {}), ...(at(e, 'extensions.code') === 'budget' ? { extensions: { code: 'budget' } } : {}), message: /does not have access|not authorized/i.test(String(at(e, 'message'))) ? 'not authorized' : '' });
function maskBody(op: Operation, body: Json, m: Masks): Json {
  const out: Json = {}, key = op.result.key?.from, extra = [...(key ? [key] : []), ...(op.result.account ? [op.result.account] : [])];
  if ('success' in body) out['success'] = typeof body['success'] === 'boolean' ? body['success'] : typeOnly(body['success'], m);
  if ('errors' in body) out['errors'] = Array.isArray(body['errors']) ? body['errors'].map(maskError) : typeOnly(body['errors'], m);
  const p = op.pagination;
  // The numbers of the pages stay. Without them nobody could check where the list ends.
  if (p.style === 'page') for (const n of ['result_info.page', 'result_info.total_count']) { const v = at(body, n); put(out, n, typeof v === 'number' ? v : typeOnly(v, m)); }
  if (p.style === 'cursor') put(out, p.next, typeOnly(at(body, p.next), m));
  const found = at(body, op.result.at);
  const data = op.result.shape === 'list' && Array.isArray(found) ? found.map((x) => maskItem(op.result.fields, extra, x, m)) : op.result.shape === 'one' ? maskItem(op.result.fields, extra, found, m) : typeOnly(found, m);
  if (op.result.at.startsWith('data.')) {
    // GraphQL puts rows into lists, and the path to them names a position.
    const parts = op.result.at.split('.'), build = (i: number): unknown => (i === parts.length ? data : parts[i] === '0' ? [build(i + 1)] : { [String(parts[i])]: build(i + 1) });
    if (found !== undefined) Object.assign(out, build(0)); else if ('data' in body) out['data'] = isObject(body['data']) ? {} : typeOnly(body['data'], m);
  } else put(out, op.result.at, data);
  return out;
}
/** A string of a request: fixed text of the operation stays, and what was filled in is replaced. */
function maskText(template: string | undefined, value: string, m: Masks, encoded = false): string {
  if (template === undefined) return fail('REQUEST_UNEXPECTED', 'the request has a part that the operation does not have');
  const names: string[] = [];
  const pattern = template.split(/(\{[a-z_]+\})/).map((s) => (/^\{[a-z_]+\}$/.test(s) ? (names.push(s), '(.+?)') : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  const hit = new RegExp(`^${pattern}$`, 's').exec(value);
  if (!hit) return fail('REQUEST_UNEXPECTED', 'the request is not the one of the operation');
  let i = 0;
  return template.replace(/\{[a-z_]+\}/g, () => { const v = String(hit[++i]); return encoded ? encodeURIComponent(maskFilled(decodeURIComponent(v), m)) : maskFilled(v, m); });
}
/** Times, numbers and fixed words of an input stay. They name nothing. */
const words = new Set([...coreOperations, ...hostOperations].flatMap((o) => Object.values(o.input).flatMap((p) => (p.type === 'choice' || p.type === 'enum' ? p.values : []))));
const maskFilled = (v: string, m: Masks): string => (TIME.test(v) || /^\d{1,16}$/.test(v) || words.has(v) || (JURISDICTIONS as readonly string[]).includes(v) ? v : m.of(v));
function maskRequest(op: Operation, r: AnyRequest, m: Masks): Json {
  const q = op.request;
  if (r.protocol === 'graphql') return q.protocol === 'graphql' && r.document === q.document ? { protocol: 'graphql', document: digestOf(r.document), variables: Object.fromEntries(Object.entries(r.variables).map(([k, v]) => [k, maskText(q.variables[k], v, m)])) } : fail('REQUEST_UNEXPECTED', 'another query was sent');
  if (q.protocol !== 'rest' || r.method !== q.method) return fail('REQUEST_UNEXPECTED', 'another kind of request was sent');
  const fixed: Record<string, string> = q.method === 'GET' ? q.query ?? {} : {}, own = new Map(Object.values(op.input).flatMap((p) => (p.type === 'enum' ? [[p.query, p.values] as const] : []))), p = op.pagination;
  const query = Object.fromEntries(Object.entries(r.query).map(([k, v]) => [k, own.get(k)?.includes(v) || (p.style !== 'none' && (k === 'per_page' || (p.style === 'page' && k === 'page')) && /^\d+$/.test(v)) ? v : p.style === 'cursor' && k === p.query ? m.of(v) : maskText(fixed[k], v, m)]));
  const body = (t: JsonTemplate | undefined, v: unknown): unknown => {
    if (typeof t === 'string') return typeof v === 'string' ? maskText(t, v, m) : /^\{[a-z_]+\}$/.test(t) && typeof v === 'number' ? v : fail('REQUEST_UNEXPECTED', 'the body is not the one of the operation');
    if (Array.isArray(t)) return Array.isArray(v) && v.length === t.length ? v.map((x, i) => body(t[i] as JsonTemplate, x)) : fail('REQUEST_UNEXPECTED', 'the body is not the one of the operation');
    if (t !== null && typeof t === 'object') return isObject(v) && Object.keys(v).length === Object.keys(t).length ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, body((t as Record<string, JsonTemplate>)[k], x)])) : fail('REQUEST_UNEXPECTED', 'the body is not the one of the operation');
    return t === v ? v : fail('REQUEST_UNEXPECTED', 'the body is not the one of the operation');
  };
  const place = r.headers?.['cf-r2-jurisdiction'];
  return { protocol: 'rest', method: r.method, path: maskText(q.path, r.path, m, true), query, body: r.body === null ? null : body(q.method === 'POST' ? q.body : undefined, r.body), ...(place === undefined ? {} : { jurisdiction: place }) };
}

function maskProfile(p: ProjectProfile, m: Masks): ProjectProfile {
  return { schemaVersion: '1.0.0', kind: 'CloudflareProjectProfile', project: 'project', revision: 1, targets: p.targets.map((t, i) => ({
    alias: `target-${i + 1}`, accountId: m.of(t.accountId), environment: t.environment, credentialRef: `credential-${i + 1}`, ...(t.r2Jurisdictions ? { r2Jurisdictions: [...t.r2Jurisdictions] } : {}), ...(t.accountWide ? { accountWide: true as const } : {}),
    resources: Object.fromEntries(Object.entries(t.resources).map(([kind, list]) => [kind, list === '*' ? list : (list as readonly ScopeEntry[]).map((e) => ({ name: m.of(e.name), id: m.of(e.id), ...(e.jurisdiction ? { jurisdiction: e.jurisdiction } : {}) }))])),
  })) };
}
function maskInput(op: Operation, input: Item, p: ProjectProfile, m: Masks): Item {
  return Object.fromEntries(Object.entries(input).map(([name, v]) => {
    if (name === 'target') return [name, `target-${p.targets.findIndex((t) => t.alias === v) + 1}`];
    return [name, typeof v === 'string' && (name === 'zone' || ['resource', 'pattern'].includes(String(op.input[name]?.type))) ? maskFilled(v, m) : v];
  }));
}

const textsOf = (v: unknown): string[] => (typeof v === 'string' ? [v] : v !== null && typeof v === 'object' ? Object.values(v).flatMap(textsOf) : []);
/** Free JSON is empty in the evidence, so only its kind counts. */
const shapeOf = (op: Operation, items: readonly Item[]): string => digestOf(items.map((i) => Object.fromEntries(Object.entries(i).map(([k, v]) => [k, v === null ? 'null' : !Array.isArray(v) ? typeof v : op.result.fields[k]?.type === 'json' ? 'array' : v.length]))));
type Outcome = { seen: Omit<Seen, 'requests'>; cursor: string | null };
type Call = (operation: string, input: Item) => Promise<Outcome>;
/** The two kinds of reader, seen alike. The records of a host-only read stay inside `use`. */
export function callerOf(reader: Connector | HostReader): Call {
  const seenOf = (id: string, ok: { page: { nextCursor: string | null; complete: boolean }; flags: string[] }, items: Item[]): Outcome => ({ cursor: ok.page.nextCursor, seen: { ok: true, code: null, items: items.length, complete: ok.page.complete, outside: ok.flags.includes('OUTSIDE_REFERENCE'), shape: shapeOf(operationOf(id).op, items) } });
  const no = (code: string): Outcome => ({ cursor: null, seen: { ok: false, code, items: 0, complete: null, outside: false, shape: null } });
  if ('read' in reader) return async (id, input) => { const a = await reader.read(id, input); return a.ok ? seenOf(id, a, a.records.use((items) => items)) : no(a.code); };
  return async (id, input) => { const a = await reader.invoke(id, input); return a.ok ? seenOf(id, a.data, a.data.items) : no(a.code); };
}
async function runSteps(op: Operation, steps: readonly Step[], call: Call, sent: () => number): Promise<Seen[]> {
  const seen: Seen[] = [];
  let cursor: string | null = null;
  for (const s of steps) {
    // The account has too few resources. The evidence says so, and paging stays unproven for this operation.
    if (s.next && cursor === null) { seen.push({ ok: true, code: 'NO_SECOND_PAGE', items: 0, complete: null, outside: false, shape: null, requests: 0 }); continue; }
    const before = sent(), a: Outcome = await call(op.id, s.next ? { ...s.input, cursor } : s.input);
    cursor = a.cursor;
    seen.push({ ...a.seen, requests: sent() - before });
    if (!a.seen.ok) break;
  }
  return seen;
}

/** Yes to exactly one operation. It decides nothing about real data, because there is none behind it. */
const replayAuthority = (op: Operation): AuthorizationPort => ({ project: 'project', binding: digestOf(['replay', op.id]), authorize: (u: Use) => (u.operationId === op.id ? { allowed: true, receipt: digestOf(u) } : { allowed: false, code: 'CAPABILITY_DENIED' }), recheck: () => null, visible: (u: Use) => u.operationId === op.id, record: (e) => digestOf(e) });

/** Runs the connector on the evidence. Each request must be the recorded one, in the same order, and all have to be used. */
async function rerun(b: Pick<Bundle, 'operation' | 'profile' | 'steps' | 'exchanges'>): Promise<Seen[]> {
  const { op } = operationOf(b.operation), clock = new ManualClock('2027-01-01T00:00:00.000Z');
  let used = 0;
  let wrong = false;
  // The recorded request has its values replaced already, so here they are compared as they are.
  const plain = (r: AnyRequest): Json => (r.protocol === 'graphql' ? { protocol: 'graphql', document: digestOf(r.document), variables: r.variables } : { protocol: 'rest', method: r.method, path: r.path, query: r.query, body: r.body, ...(r.headers ? { jurisdiction: r.headers['cf-r2-jurisdiction'] } : {}) });
  const answer = async (r: AnyRequest): Promise<ProviderResponse> => {
    const x = b.exchanges[used++];
    if (!x || digestOf(plain(r)) !== digestOf(x.request)) { wrong = true; throw new Error('another request'); }
    if (x.response === null) throw new Error('no answer');
    return { status: x.response.status, headers: x.response.headers, body: Buffer.from(x.response.body === null ? '' : JSON.stringify(x.response.body)) };
  };
  const quota = new RequestQuota(':memory:', clock), authorization = replayAuthority(op);
  try {
    for (const t of b.profile.targets) quota.open({ project: 'project', accountId: t.accountId, environment: t.environment, binding: authorization.binding }, Math.max(1, b.exchanges.length));
    const policies = [...new Set(b.profile.targets.map((t) => t.accountId))].map((accountId, i) => parseRatePolicy({ schemaVersion: '1.0.0', kind: 'CloudflareRatePolicy', rateGroup: `replay-${i}`, revision: 1, ...RATE_DEFAULTS, scopes: [...new Set(b.profile.targets.filter((t) => t.accountId === accountId).map((t) => t.environment))].map((environment) => ({ accountId, environment })) }));
    const claims = new Map(b.profile.targets.map((t) => [t.credentialRef, { accountId: t.accountId, permissionGroups: [String(op.permission.anyOf[0])], expiresAt: null, active: true }]));
    const isHost = op.exposure === 'host', call = callerOf((isHost ? createHostReader : createConnector)({
      registry: isHost ? host : client, profile: b.profile, authorization, budget: quota, rate: new MemoryRate(clock, policies), clock, cursorKey: Buffer.alloc(32, 7), rest: { send: answer }, graphql: { query: answer }, rendering: { rule: '', flags: () => [], render: () => '' },
      credentials: { describe: (ref) => claims.get(ref) ?? null, withCredential: (_, use) => use('replay-has-no-credential') },
    }));
    const seen = await runSteps(op, b.steps, call, () => used);
    if (wrong || used !== b.exchanges.length) return fail('REPLAY_DIFFERS', 'the connector does not send the recorded requests');
    return seen;
  } finally { quota.dispose(); }
}

/**
 * Makes one observation and the evidence of it. `open` builds the reader of the host on the transport that
 * it gets, which keeps what passes. Nothing in this repository calls it with a real account.
 */
export async function observe(operation: string, steps: readonly Step[], on: { profile: ProjectProfile; transport: RestTransport & GraphqlTransport; open: (transport: RestTransport & GraphqlTransport) => Connector | HostReader }, how: { key: Uint8Array; synthetic: boolean }): Promise<Bundle> {
  const { op, digest } = operationOf(operation), m = new Masks(how.key), { profile } = on, recorder = new Recorder(on.transport);
  const seen = await runSteps(op, steps, callerOf(on.open(recorder)), () => recorder.raw.length);
  const bundle: Bundle = {
    schemaVersion: '1.0.0', kind: 'CloudflareReplayBundle', synthetic: how.synthetic, operation, operationDigest: digest, interfaceVersion: INTERFACE_VERSION,
    profile: maskProfile(profile, m), steps: steps.map((s) => ({ input: maskInput(op, s.input, profile, m), next: s.next })),
    exchanges: recorder.raw.map(({ request, response }) => ({ request: maskRequest(op, request, m), response: response && { status: response.status, headers: Object.fromEntries(Object.entries(response.headers).filter(([k, v]) => ['retry-after', 'ratelimit'].includes(k) && v.length <= 200 && /^[\x20-\x7e]*$/.test(v))), body: response.body === undefined ? null : maskBody(op, response.body, m) } })),
    seen,
  };
  // Every value that was replaced must be gone. The names of fields come from the operation and not from the answer.
  const left = textsOf([bundle.profile.targets.map((t) => [t.accountId, t.resources]), bundle.steps, bundle.exchanges]).join('\n'), fixed = textsOf([op]).join('\n');
  for (const v of m.known) if (v.length >= 6 && left.includes(v) && !fixed.includes(v)) fail('REDACTION_LEAK', 'a value is still in the evidence');
  if (scanValue(bundle).length) fail('REDACTION_LEAK', 'the evidence looks as if it had a secret in it');
  if (digestOf(await rerun(bundle)) !== digestOf(seen)) fail('REDACTION_CHANGED', 'the connector answers differently without the real values');
  return bundle;
}

const text = (pattern: string) => ({ type: 'string', pattern, maxLength: 200 }), closed = (properties: Record<string, object>, optional: string[] = []) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties).filter((k) => !optional.includes(k)), properties });
const isBundle = compileSchema(closed({
  schemaVersion: { const: '1.0.0' }, kind: { const: 'CloudflareReplayBundle' }, synthetic: { type: 'boolean' }, operation: text('^[a-z][a-z0-9_.]{2,79}$'), operationDigest: text('^sha256:[0-9a-f]{64}$'), interfaceVersion: text('^[0-9]+\\.[0-9]+\\.[0-9]+$'), profile: { type: 'object' },
  steps: { type: 'array', minItems: 1, maxItems: 10, items: closed({ input: { type: 'object' }, next: { type: 'boolean' } }) },
  exchanges: { type: 'array', maxItems: 100, items: closed({ request: { type: 'object' }, response: { anyOf: [{ type: 'null' }, closed({ status: { type: 'integer', minimum: 100, maximum: 599 }, headers: { type: 'object' }, body: { anyOf: [{ type: 'null' }, { type: 'object' }] } })] } }) },
  seen: { type: 'array', minItems: 1, maxItems: 10, items: closed({ ok: { type: 'boolean' }, code: { type: ['string', 'null'] }, items: { type: 'integer', minimum: 0 }, complete: { type: ['boolean', 'null'] }, outside: { type: 'boolean' }, shape: { type: ['string', 'null'] }, requests: { type: 'integer', minimum: 0 } }) },
}));
/** What a receipt says about its evidence. */
export type Claim = { operation: string; operationDigest: string; interfaceVersion: string; outcome: string; requests: number; evidenceDigest: string };
export const bundleDigest = (b: Bundle): string => digestOf(b);

/** For the validator: does this evidence belong to the receipt, and does the connector still say the same? Throws a `ReplayError`. */
export async function verify(value: unknown, claim: Claim, mode: 'live' | 'fixture'): Promise<Bundle> {
  if (isBundle(value).length) return fail('BUNDLE_INVALID', 'the evidence does not have the expected form');
  const b = value as Bundle, { digest } = operationOf(b.operation);
  if (b.synthetic !== (mode === 'fixture')) fail('MODE_WRONG', 'evidence from the mock is no evidence of a live read');
  if (bundleDigest(b) !== claim.evidenceDigest) fail('EVIDENCE_DIFFERS', 'the receipt names other evidence');
  if (b.operation !== claim.operation || b.operationDigest !== claim.operationDigest || b.interfaceVersion !== claim.interfaceVersion) fail('OPERATION_DIFFERS', 'the receipt is about another operation');
  if (digest !== b.operationDigest || b.interfaceVersion !== INTERFACE_VERSION) fail('OPERATION_OUTDATED', 'this connector has another definition of the operation');
  if (b.exchanges.length !== claim.requests) fail('REQUESTS_DIFFER', 'the receipt counts other requests');
  if (claim.outcome === 'passed' && (b.seen.length !== b.steps.length || b.seen.some((s) => !s.ok) || !b.exchanges.length)) fail('OUTCOME_DIFFERS', 'the evidence shows a failure');
  if (digestOf(await rerun(b)) !== digestOf(b.seen)) fail('REPLAY_DIFFERS', 'the connector does not give the recorded result');
  return b;
}
