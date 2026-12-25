import { digestOf, nowUtc, type Clock } from '#shared';
import { CursorBox, type PageState } from '../security/cursor.ts';
import { parseProfile, resolve, scopeOf, type Resolved } from '../security/profile.ts';
import { at, checkContent, isObject, itemsOf, parseBody, Refusal } from '../security/response.ts';
import { inputSchemaOf, isReadGroup, outputSchemaOf, validatorsOf, type Registry } from './define.ts';
import { ERRORS, type Answer, type AuthorizationPort, type Connector, type CredentialProvider, type Discovered, type ErrorCode, type GraphqlTransport, type Item, type Operation, type OperationData, type ProviderResponse, type RestTransport, type TargetView, type TransportOptions } from './types.ts';

export type Limits = { timeoutMs: number; maxBytes: number; maxPages: number; maxConcurrent: number; cursorTtlMs: number; requestsPerWindow: number };
/** Cloudflare allows 1,200 requests in five minutes for one user over all clients. The connector takes at most half. */
export const DEFAULT_LIMITS: Limits = { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024, maxPages: 50, maxConcurrent: 4, cursorTtlMs: 15 * 60_000, requestsPerWindow: 600 };
const WINDOW_MS = 5 * 60_000;

export type ConnectorOptions = {
  registry: Registry; profile: unknown; authorization: AuthorizationPort; credentials: CredentialProvider;
  rest: RestTransport; graphql?: GraphqlTransport;
  clock: Clock;
  /** At least 32 random bytes that only the host knows. */
  cursorKey: Uint8Array;
  limits?: Partial<Limits>;
};

const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['RATE_LIMITED', 'BUSY', 'TIMEOUT', 'TRANSPORT_FAILED', 'PROVIDER_UNAVAILABLE']);
const refuse = (code: ErrorCode, retryAfterMs: number | null = null, codes: number[] = []): never => { throw new Refusal(code, retryAfterMs, codes); };
const authorityCode = (code: string): ErrorCode =>
  (code.startsWith('APPROVAL_') ? 'APPROVAL_REQUIRED' : /EXPIRED|EXHAUSTED|REVOKED|INACTIVE/.test(code) ? 'AUTHORITY_ENDED' : 'NOT_AVAILABLE');
const seconds = (value: string | undefined): number | null => (value !== undefined && /^\d{1,6}$/.test(value.trim()) ? Number(value) * 1000 : null);

/** Requests per credential: the provider's pauses and the connector's own ceiling. */
class Pace {
  readonly #clock: Clock;
  readonly #max: number;
  readonly #blockedUntil = new Map<string, number>();
  readonly #sent = new Map<string, number[]>();
  constructor(clock: Clock, max: number) { this.#clock = clock; this.#max = max; }
  /** How long to wait before the next request, or 0. */
  waitMs(key: string): number {
    const now = this.#clock.nowMs();
    const recent = (this.#sent.get(key) ?? []).filter((t) => t > now - WINDOW_MS);
    this.#sent.set(key, recent);
    const full = recent.length >= this.#max ? Number(recent[0]) + WINDOW_MS - now : 0;
    return Math.max(0, (this.#blockedUntil.get(key) ?? 0) - now, full);
  }
  count(key: string): void { this.#sent.set(key, [...(this.#sent.get(key) ?? []), this.#clock.nowMs()]); }
  block(key: string, ms: number): void { this.#blockedUntil.set(key, Math.max(this.#blockedUntil.get(key) ?? 0, this.#clock.nowMs() + ms)); }
}

export function createConnector(options: ConnectorOptions): Connector {
  const { registry, authorization, credentials, clock } = options;
  const profile = parseProfile(options.profile);
  if (authorization.project !== profile.project) throw new Error('the authorization belongs to another project');
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const box = new CursorBox(options.cursorKey);
  const pace = new Pace(clock, limits.requestsPerWindow);
  const targetsDigest = digestOf(profile);
  let running = 0;

  /** Null when the credential fits: right account, needed permission, still valid, and unable to write. */
  const credentialProblem = (op: Operation, credentialRef: string, accountId: string): ErrorCode | null => {
    const claims = credentials.describe(credentialRef);
    if (!claims || !claims.active || (claims.expiresAt !== null && !(Date.parse(claims.expiresAt) > clock.nowMs()))) return 'CREDENTIAL_UNAVAILABLE';
    if (claims.accountId !== accountId || !claims.permissionGroups.every(isReadGroup) || !op.permission.anyOf.some((g) => claims.permissionGroups.includes(g))) return 'CREDENTIAL_SCOPE';
    return null;
  };

  /** Sends one request and returns the checked envelope. The credential exists only inside this function. */
  async function send(op: Operation, r: Resolved, page: Record<string, string>, signal: AbortSignal | undefined): Promise<Record<string, unknown>> {
    const { credentialRef } = r.target;
    const wait = pace.waitMs(credentialRef);
    if (wait > 0) refuse('RATE_LIMITED', wait);
    const fill = (text: string, encode: (v: string) => string = (v) => v): string => text.replace(/\{([a-z_]+)\}/g, (_, name: string) => encode(r.params[name] ?? refuse('INTERNAL')));
    const each = (o: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fill(v)]));
    const q = op.request;

    const stop = new AbortController();
    let why: ErrorCode = 'CANCELLED';
    const timer = setTimeout(() => { why = 'TIMEOUT'; stop.abort(); }, limits.timeoutMs);
    const onAbort = (): void => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) stop.abort();
    // Ends the call also when a transport ignores its signal.
    const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(new Refusal(why)), { once: true }));
    stopped.catch(() => {});
    let response: ProviderResponse;
    try {
      if (stop.signal.aborted) refuse('CANCELLED');
      pace.count(credentialRef);
      const exchange = credentials.withCredential(credentialRef, async (credential) => {
        // The credential may have taken a while. Nothing is sent for a call that has ended.
        if (stop.signal.aborted) return refuse(why);
        const how: TransportOptions = { credential, signal: stop.signal, maxBytes: limits.maxBytes };
        const answer = q.protocol === 'graphql' ? await (options.graphql ?? refuse('OPERATION_UNKNOWN')).query({ protocol: 'graphql', document: q.document, variables: each(q.variables) }, how)
          : await options.rest.send({ protocol: 'rest', method: q.method, path: fill(q.path, encodeURIComponent), query: { ...(q.method === 'GET' ? each(q.query ?? {}) : {}), ...r.query, ...page }, body: q.method === 'POST' ? each(q.body) : null }, how);
        // An echo of the credential must not reach the parser, a log or the caller.
        if (credential.length > 0 && Buffer.from(answer.body).includes(credential)) return refuse('RESPONSE_UNSAFE');
        return answer;
      });
      exchange.catch(() => {});
      response = await Promise.race([exchange, stopped]);
    } catch (error) {
      if (stop.signal.aborted) return refuse(why);
      if (error instanceof Refusal) throw error;
      return refuse((error as { code?: unknown } | null)?.code === 'RESPONSE_TOO_LARGE' ? 'RESPONSE_TOO_LARGE' : 'TRANSPORT_FAILED');
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
    return envelope(op, response, credentialRef);
  }

  function envelope(op: Operation, { status, headers, body }: ProviderResponse, credentialRef: string): Record<string, unknown> {
    if (body.byteLength > limits.maxBytes) refuse('RESPONSE_TOO_LARGE');
    // `Ratelimit: "default";r=0;t=30` says that nothing is left for 30 seconds.
    const left = /;\s*r=(\d{1,9})\s*;\s*t=(\d{1,6})/.exec(headers['ratelimit'] ?? '');
    if (left && Number(left[1]) === 0) pace.block(credentialRef, Number(left[2]) * 1000);
    const limited = (codes: number[]): never => {
      // Without advice, wait as long as Cloudflare blocks a client that went over the limit.
      const ms = Math.max(1000, seconds(headers['retry-after']) ?? WINDOW_MS);
      pace.block(credentialRef, ms);
      return refuse('RATE_LIMITED', ms, codes);
    };
    let answer: Record<string, unknown>;
    try { answer = parseBody(body); } catch (error) {
      if (status === 429) return limited([]);
      if (status >= 500) return refuse('PROVIDER_UNAVAILABLE');
      throw error;
    }
    const errors = Array.isArray(answer['errors']) ? answer['errors'] : [];
    const codes = [...new Set(errors.map((e) => at(e, 'code')).filter((c): c is number => Number.isSafeInteger(c)))].slice(0, 5);
    if (status === 429 || codes.includes(971)) return limited(codes);
    if (status === 401 || status === 403 || codes.includes(10000)) return refuse('PROVIDER_AUTH', null, codes);
    if (status === 404) return refuse('NOT_FOUND', null, codes);
    if (status >= 500) return refuse('PROVIDER_UNAVAILABLE', null, codes);
    if (status >= 400) return refuse('PROVIDER_REFUSED', null, codes);
    if (status !== 200) return refuse('RESPONSE_MALFORMED');
    if (op.request.protocol === 'graphql') {
      // GraphQL reports errors with status 200. The text is only sorted here and never passed on.
      if (errors.some((e) => at(e, 'extensions.code') === 'budget')) return limited(codes);
      if (errors.some((e) => /does not have access|not authorized/i.test(String(at(e, 'message'))))) return refuse('NOT_ENTITLED', null, codes);
      return errors.length || !isObject(answer['data']) ? refuse('PROVIDER_REFUSED', null, codes) : answer;
    }
    if (answer['success'] === true && !errors.length) return answer;
    return answer['success'] === false ? refuse('PROVIDER_REFUSED', null, codes) : refuse('RESPONSE_DRIFT');
  }

  /** The query for one page, and what follows it. */
  function pageQuery(op: Operation, state: PageState, size: number): Record<string, string> {
    const p = op.pagination;
    if (p.style === 'none') return {};
    return { per_page: String(size), ...(p.style === 'page' ? { page: String(state.page) } : state.provider === null ? {} : { [p.query]: state.provider }) };
  }
  function following(op: Operation, answer: Record<string, unknown>, state: PageState, size: number, seen: number): PageState | null {
    const p = op.pagination;
    if (p.style === 'none') return null;
    if (seen > size) return refuse('RESPONSE_DRIFT');
    let next: PageState | null;
    if (p.style === 'cursor') {
      const provider = at(answer, p.next);
      if (provider === undefined || provider === null || provider === '') next = null;
      else if (typeof provider !== 'string' || provider.length > 2048) return refuse('RESPONSE_DRIFT');
      // The same cursor again would never end.
      else if (provider === state.provider) return refuse('RESPONSE_MALFORMED');
      else next = { ...state, page: state.page + 1, provider };
    } else {
      const echoed = at(answer, 'result_info.page');
      if (echoed !== undefined && echoed !== state.page) return refuse('RESPONSE_MALFORMED');
      const total = at(answer, 'result_info.total_count');
      if (p.total === 'result_info' && !(Number.isSafeInteger(total) && Number(total) >= 0)) return refuse('RESPONSE_DRIFT');
      const more = p.total === 'result_info' ? state.page * size < Number(total) : seen === size;
      // An empty page before the announced end means that the list and its total disagree.
      if (more && seen === 0) return refuse('RESPONSE_MALFORMED');
      next = more ? { ...state, page: state.page + 1 } : null;
    }
    if (next && next.page > limits.maxPages) return refuse('PAGINATION_LIMIT');
    return next;
  }

  async function run(op: Operation, r: Resolved, receipt: string, start: PageState, context: unknown, given: Record<string, unknown>, signal: AbortSignal | undefined): Promise<{ data: OperationData; withheld: number; requests: number }> {
    const problem = credentialProblem(op, r.target.credentialRef, r.target.accountId);
    if (problem) refuse(problem);
    const k = op.result.key;
    const scope = k ? scopeOf(r.target, k.kind) : '*';
    const listed = scope !== '*';
    const p = op.pagination;
    // Named resources are looked up on as few pages as possible. The caller sees neither pages nor counts.
    const size = p.style === 'none' ? 0 : listed ? p.maxPerPage : Number(given['pageSize'] ?? p.defaultPerPage);
    const own = k && op.result.shape === 'one' ? (k.kind === 'zone' ? r.params['zone_id'] : Object.values(op.input).flatMap((i) => (i.type === 'resource' && i.kind === k.kind ? [r.params[i.param]] : []))[0]) ?? null : null;
    const items: Item[] = [];
    const flags = new Set<string>();
    let withheld = 0, requests = 0;
    let state: PageState | null = start;
    do {
      const answer = await send(op, r, pageQuery(op, state, size), signal);
      requests += 1;
      // Time has passed. What was allowed before may not be now.
      const ended = authorization.recheck(receipt);
      if (ended !== null) refuse('AUTHORITY_ENDED');
      const got = itemsOf(op, answer, r.target, own);
      items.push(...got.items); withheld += got.withheld;
      for (const f of got.flags) flags.add(f);
      state = following(op, answer, state, size, got.seen);
    } while (listed && state && items.length < scope.length);
    if (listed) state = null;
    const nextCursor = state ? box.seal({ ...state, expiresAt: clock.nowMs() + limits.cursorTtlMs }, context) : null;
    const data: OperationData = {
      trust: 'untrusted', operation: op.id, target: r.target.alias, environment: r.target.environment, items,
      page: { nextCursor, complete: nextCursor === null }, coverage: listed ? 'listed' : 'account', flags: checkContent(items, flags), observedAt: nowUtc(clock),
    };
    if (!validatorsOf(op).output(data)) refuse('RESPONSE_DRIFT');
    return { data, withheld, requests };
  }

  async function invoke(operationId: string, input: unknown, { signal }: { signal?: AbortSignal } = {}): Promise<Answer> {
    const op = registry.get(operationId);
    let entry: Record<string, unknown> = { event: 'cloudflare.read', project: profile.project, operation: op?.id ?? null, registryDigest: registry.digest };
    let held = false;
    try {
      if (!op || (op.request.protocol === 'graphql' && !options.graphql)) return refuse('OPERATION_UNKNOWN');
      // A copy, so a caller cannot change the input after the check.
      let given: Record<string, unknown>;
      try { given = structuredClone(input) as Record<string, unknown>; } catch { return refuse('INPUT_INVALID'); }
      if (!validatorsOf(op).input(given)) refuse('INPUT_INVALID');
      const r = resolve(registry, profile, op, given);
      if (!r) return refuse('NOT_AVAILABLE');
      entry = { ...entry, operationDigest: r.use.operationDigest, target: r.target.alias, environment: r.target.environment, inputDigest: r.use.inputDigest };
      if (signal?.aborted) refuse('CANCELLED');
      const context = { interface: 1, binding: authorization.binding, targets: targetsDigest, operation: r.use.operationDigest, target: r.target.alias, params: r.params, input: r.use.inputDigest };
      const start = given['cursor'] === undefined ? { page: 1, provider: null, expiresAt: 0 } : box.open(String(given['cursor']), context, clock.nowMs()) ?? refuse('CURSOR_INVALID');
      const wait = pace.waitMs(r.target.credentialRef);
      if (wait > 0) refuse('RATE_LIMITED', wait);
      if (running >= limits.maxConcurrent) refuse('BUSY', 1000);
      const verdict = authorization.authorize(r.use);
      if (!verdict.allowed) return refuse(authorityCode(verdict.code));
      entry = { ...entry, authorization: verdict.receipt };
      running += 1; held = true;
      const { data, withheld, requests } = await run(op, r, verdict.receipt, start, context, given, signal);
      if (signal?.aborted) refuse('CANCELLED');
      // The number of withheld items stays in the audit log. It would tell the caller that they exist.
      const receipt = authorization.record({ ...entry, outcome: 'OK', items: data.items.length, withheld, requests, answerDigest: digestOf(data) });
      return { ok: true, data, receipt };
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal('INTERNAL');
      let code = refusal.code;
      let receipt: string | null = null;
      try { receipt = authorization.record({ ...entry, outcome: code, providerCodes: refusal.providerCodes }); } catch { code = 'INTERNAL'; }
      return { ok: false, code, message: ERRORS[code], retryable: RETRYABLE.has(code), retryAfterMs: refusal.retryAfterMs, providerCodes: refusal.providerCodes, receipt };
    } finally { if (held) running -= 1; }
  }

  /** An operation is shown only where the profile, the authority and the credential all allow it now. */
  function discover(): Discovered[] {
    return registry.operations.flatMap((op) => {
      if (op.request.protocol === 'graphql' && !options.graphql) return [];
      const targets = profile.targets.filter((t) => {
        const needs = [...Object.values(op.input).flatMap((p) => (p.type === 'resource' ? [p.kind] : [])), ...(op.scope === 'zone' ? ['zone' as const] : []), ...(op.result.key ? [op.result.key.kind] : [])];
        if (needs.some((kind) => scopeOf(t, kind).length === 0) || credentialProblem(op, t.credentialRef, t.accountId)) return false;
        return authorization.visible({ operationId: op.id, operationDigest: registry.digestOf(op.id), capability: op.capability, approval: op.approval, target: t.alias, environment: t.environment, resourceId: `cloudflare/${profile.project}/${op.id}:${t.alias}`, inputDigest: digestOf(null) });
      }).map((t) => t.alias);
      return targets.length ? [{ operation: op, targets, inputSchema: inputSchemaOf(op, targets), outputSchema: outputSchemaOf(op) }] : [];
    });
  }

  const targets = (): TargetView[] => profile.targets.map((t) => ({ target: t.alias, environment: t.environment, resources: Object.fromEntries(Object.entries(t.resources).map(([kind, e]) => [kind, e === '*' ? '*' as const : e.map((x) => x.name)])) }));

  return Object.freeze({ project: profile.project, registryDigest: registry.digest, discover, targets, invoke });
}
