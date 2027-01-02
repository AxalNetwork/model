import { AxalError, digestOf, nowUtc, type Clock } from '../contracts.ts';
import { credentialGap, profileGaps } from '../security/access.ts';
import { CursorBox, type PageState } from '../security/cursor.ts';
import { jurisdictionsOf, parseProfile, resolve, scopeOf, type Resolved } from '../security/profile.ts';
import { adviceMs, exhaustedMs, refusedMs } from '../security/rate.ts';
import { at, checkContent, isObject, itemsOf, parseBody, Refusal } from '../security/response.ts';
import { assertAudience, inputSchemaOf, outputSchemaOf, validatorsOf, type Registry } from './define.ts';
import { HostRecords, type HostAnswer, type HostReader } from './host-records.ts';
import { ERRORS, type Admitted, type Answer, type AuditPort, type AuthorizationPort, type BudgetPort, type RequestOutcome, type Connector, type CredentialProvider, type Discovered, type ErrorCode, type GraphqlTransport, type Item, type Operation, type OperationData, type JsonTemplate, type ProjectProfile, type ProviderResponse, type RatePort, type RateScope, type Rendering, type RestTransport, type Target, type TargetView, type TransportOptions } from './types.ts';

export type Limits = { timeoutMs: number; maxBytes: number; maxPages: number; maxConcurrent: number; cursorTtlMs: number };
/** How many requests may go out is not here. That is in the rate policy of the host, which every part shares. */
export const DEFAULT_LIMITS: Limits = { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024, maxPages: 50, maxConcurrent: 4, cursorTtlMs: 15 * 60_000 };
/** Another attempt after a fault of the provider or the network. Every attempt counts, and authority is checked before each one. */
export type Retry = { attempts: number; maxWaitMs: number; sleep: (ms: number, signal: AbortSignal) => Promise<void> };

export type ConnectorOptions = {
  registry: Registry; profile: unknown; authorization: AuthorizationPort; credentials: CredentialProvider;
  rest: RestTransport; graphql?: GraphqlTransport;
  clock: Clock;
  /** At least 32 random bytes that only the host knows. */
  cursorKey: Uint8Array;
  limits?: Partial<Limits>;
  /** How this host shows data to a model, and what it warns about. */
  rendering: Rendering;
  audit?: AuditPort;
  /** Asked before every request. `RequestQuota` counts requests; `ledgerBudget` in `host/` also reserves money. */
  budget: BudgetPort;
  /** Counts requests under the rate policy of the host. The same state as the credentials use, and one file for all processes. */
  rate: RatePort;
  /** Absent means one attempt. */
  retry?: Retry;
};

/** One admitted request. `dispatch` takes its place in the rate and may be called once. It is settled in `end`. */
type Ticket = { dispatch(check: () => void): void; answered(): void; end(): void };
type Used = { requests: number; unknown: number; unsettled: number; refusal: string | null; /** Why the rate could not say yes or no. */ rate: string | null };

const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['RATE_LIMITED', 'BUSY', 'TIMEOUT', 'TRANSPORT_FAILED', 'PROVIDER_UNAVAILABLE']);
const refuse = (code: ErrorCode, retryAfterMs: number | null = null, codes: number[] = []): never => { throw new Refusal(code, retryAfterMs, codes); };
const authorityCode = (code: string): ErrorCode =>
  (code.startsWith('APPROVAL_') ? 'APPROVAL_REQUIRED' : /EXPIRED|EXHAUSTED|REVOKED|INACTIVE/.test(code) ? 'AUTHORITY_ENDED' : 'NOT_AVAILABLE');

const REPEATABLE: ReadonlySet<ErrorCode> = new Set(['RATE_LIMITED', 'TRANSPORT_FAILED', 'PROVIDER_UNAVAILABLE']);
/** What clients use. It takes a registry of client operations only. */
export function createConnector(options: ConnectorOptions): Connector {
  assertAudience(options.registry, 'client');
  const { invoke, discover, targets, project, registryDigest, binding, refresh } = createEngine(options);
  return Object.freeze({ project, registryDigest, ...(binding === undefined ? {} : { binding }), ...(refresh ? { refresh } : {}), discover, targets, invoke });
}

/**
 * Reads host-only records for trusted code. There is no discovery, no MCP and no tool for a model, and
 * the records do not serialize. Give it an authorization of its own, for a principal that is no agent.
 */
export function createHostReader(options: ConnectorOptions): HostReader {
  assertAudience(options.registry, 'host');
  const { invoke, project, registryDigest } = createEngine(options);
  return Object.freeze({
    project, registryDigest,
    async read(operationId: string, input: unknown, how: { signal?: AbortSignal } = {}): Promise<HostAnswer> {
      const answer = await invoke(operationId, input, how);
      if (!answer.ok) return answer;
      const { items, trust: _trust, ...rest } = answer.data;
      return { ok: true, ...rest, records: new HostRecords(items), receipt: answer.receipt };
    },
  });
}

const kindOf = (op: Operation): 'graphql' | 'rest' => (op.request.protocol === 'graphql' ? 'graphql' : 'rest');

/** The rate policy of each target. Everything that could count somewhere else, or not at all, stops the start. */
function rateScopes({ rate, credentials, limits }: ConnectorOptions, profile: ProjectProfile): ReadonlyMap<string, RateScope> {
  // Checked at run time as well, for a host in plain JavaScript or one that was written for version 3.
  if (typeof rate?.scope !== 'function' || typeof rate.identity !== 'string') throw new AxalError('RATE_POLICY_REQUIRED', 'a connector does not start without the rate policy of its host: see the upgrade to version 4');
  if (limits && ['requestsPerWindow', 'requestsPerOperation'].some((k) => k in limits)) throw new AxalError('RATE_POLICY_REQUIRED', 'how many requests may go out is only in the rate policy, and no longer in the limits of a connector');
  if (credentials.rateIdentity !== undefined && credentials.rateIdentity !== rate.identity) throw new AxalError('RATE_POLICY_CONFLICT', 'the connector and the checks of its credentials count in two places');
  return new Map(profile.targets.map((t) => [t.alias, rate.scope(t.accountId, t.environment)]));
}

function createEngine(options: ConnectorOptions): Connector {
  const { registry, authorization, credentials, clock, budget } = options;
  // Checked at run time as well: a host in plain JavaScript could leave it out, and then nothing would be limited.
  if (typeof budget?.admit !== 'function' || typeof budget.settle !== 'function' || !['reserved', 'unknown'].includes(budget.money)) throw new AxalError('BUDGET_REQUIRED', 'a connector does not start without a request budget');
  const profile = parseProfile(options.profile);
  if (authorization.project !== profile.project) throw new Error('the authorization belongs to another project');
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const box = new CursorBox(options.cursorKey);
  const audit = options.audit ?? authorization;
  const host = registry.audience === 'host';
  const targetsDigest = digestOf(profile);
  let running = 0;

  const credentialProblem = (op: Operation, target: Target, params?: Resolved['params']): ErrorCode | null => {
    const claims = credentials.describe(target.credentialRef), gap = credentialGap(op, target, profile.project, claims, clock.nowMs(), params);
    // Requests under the name of another group would be counted where Cloudflare does not count them.
    return gap?.code ?? (claims?.rateGroup !== undefined && claims.rateGroup !== scopes.get(target.alias)?.rateGroup ? 'CREDENTIAL_SCOPE' : null);
  };

  const scopes = rateScopes(options, profile);
  const scopeFor = (target: Target): RateScope => scopes.get(target.alias) ?? refuse('INTERNAL');
  /** A rate that fails gives no permission. The fault is the host's own, so it is no reason for another attempt. */
  const paced = (used: Used, ask: () => number): void => {
    let wait: number;
    try { wait = ask(); } catch (error) { used.rate = error instanceof AxalError ? error.code : 'RATE_UNAVAILABLE'; return refuse('INTERNAL'); }
    if (wait > 0) refuse('RATE_LIMITED', wait);
  };

  /** Takes a place in the budget for one request. Only the budget itself can give one, and the caller learns no reason. */
  function takeTicket(op: Operation, { target, use }: Resolved, receipt: string, page: number, attempt: number, used: Used): Ticket {
    let place: Admitted;
    // A budget that fails gives no permission. The fault is the host's own, so it is no reason for another attempt.
    try { place = budget.admit({ kind: 'read', project: profile.project, accountId: target.accountId, environment: target.environment, binding: authorization.binding, target: target.alias, operationId: use.operationId, operationDigest: use.operationDigest, inputDigest: use.inputDigest, receipt, page, attempt }); } catch { used.refusal = 'BUDGET_UNAVAILABLE'; return refuse('INTERNAL'); }
    if (!place.ok) { used.refusal = place.code; return refuse('BUDGET_EXHAUSTED'); }
    const { id } = place;
    let outcome: RequestOutcome = 'not_sent';
    let over = false, begun = false;
    return {
      dispatch(check) {
        // One admission is one request, also when a provider of credentials asks twice or too late.
        if (over || begun) refuse('INTERNAL');
        begun = true;
        // The rate comes last. A task without budget, or a read whose credential fails, takes no place that others need.
        paced(used, () => scopeFor(target).reserve(kindOf(op), op.id));
        check();
        outcome = 'unknown'; used.requests += 1;
      },
      answered() { if (!over) outcome = 'answered'; },
      end() {
        if (over) return;
        over = true;
        if (outcome === 'unknown') used.unknown += 1;
        // A request that cannot be settled stays counted, which is the safe side.
        try { budget.settle(id, outcome); } catch { used.unsettled += 1; }
      },
    };
  }
  const spent = ({ requests, unknown, unsettled, refusal, rate }: Used) => ({ requests, requestsUnknown: unknown, requestsUnsettled: unsettled, budgetRefusal: refusal, rateRefusal: rate, money: budget.money });

  /** One page, with another attempt where that is allowed. `check` ends the call when authority has ended. */
  async function send(op: Operation, r: Resolved, page: Record<string, string>, signal: AbortSignal | undefined, check: () => void, admit: (attempt: number) => Ticket): Promise<Record<string, unknown>> {
    const retry = options.retry;
    for (let attempt = 1; ; attempt += 1) {
      check();
      try { return await exchangeOnce(op, r, page, signal, check, () => admit(attempt)); } catch (error) {
        if (!(error instanceof Refusal) || !REPEATABLE.has(error.code) || !retry || attempt >= Math.min(retry.attempts, 5)) throw error;
        const wait = error.retryAfterMs ?? 250 * 2 ** (attempt - 1);
        if (wait > retry.maxWaitMs) throw error;
        const never = new AbortController().signal;
        try { await retry.sleep(wait, signal ?? never); } catch { return refuse('CANCELLED'); }
      }
    }
  }

  /** Sends one request and returns the checked envelope. The credential exists only inside this function. */
  async function exchangeOnce(op: Operation, r: Resolved, page: Record<string, string>, signal: AbortSignal | undefined, check: () => void, admit: () => Ticket): Promise<Record<string, unknown>> {
    const { credentialRef } = r.target;
    const fill = (text: string, encode: (v: string) => string = (v) => v): string => text.replace(/\{([a-z_]+)\}/g, (_, name: string) => encode(String(r.params[name] ?? refuse('INTERNAL'))));
    const each = (o: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fill(v)]));
    /** A body with its placeholders filled. A whole placeholder keeps the type of its value. */
    const fillBody = (v: JsonTemplate): unknown => {
      if (typeof v === 'string') { const whole = /^\{([a-z_]+)\}$/.exec(v); return whole ? r.params[String(whole[1])] ?? refuse('INTERNAL') : fill(v); }
      if (v === null || typeof v !== 'object') return v;
      return Array.isArray(v) ? v.map(fillBody) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillBody(x as JsonTemplate)]));
    };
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
    let ticket: Ticket | null = null;
    try {
      if (stop.signal.aborted) refuse('CANCELLED');
      const mine = ticket = admit();
      const exchange = credentials.withCredential(credentialRef, async (credential) => {
        // The credential may have taken a while. Nothing is sent for a call that has ended.
        if (stop.signal.aborted) return refuse(why);
        check();
        mine.dispatch(() => {
          if (stop.signal.aborted) refuse(why);
          check();
        });
        const how: TransportOptions = { credential, signal: stop.signal, maxBytes: limits.maxBytes };
        const answer = q.protocol === 'graphql' ? await (options.graphql ?? refuse('OPERATION_UNKNOWN')).query({ protocol: 'graphql', document: q.document, variables: each(q.variables) }, how)
          : await options.rest.send({ protocol: 'rest', method: q.method, path: fill(q.path, encodeURIComponent), query: { ...(q.method === 'GET' ? each(q.query ?? {}) : {}), ...r.query, ...page }, body: q.method === 'POST' ? fillBody(q.body) as Record<string, unknown> : null, ...(q.method === 'GET' && q.headers ? { headers: { 'cf-r2-jurisdiction': fill(q.headers['cf-r2-jurisdiction']) } } : {}) }, how);
        mine.answered();
        // An echo of the credential must not reach the parser, a log or the caller.
        if (credential.length > 0 && Buffer.from(answer.body).includes(credential)) return refuse('RESPONSE_UNSAFE');
        return answer;
      }, stop.signal);
      exchange.catch(() => {});
      response = await Promise.race([exchange, stopped]);
    } catch (error) {
      if (stop.signal.aborted) return refuse(why);
      if (error instanceof Refusal) throw error;
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'RESPONSE_TOO_LARGE') ticket?.answered();
      return refuse(code === 'RESPONSE_TOO_LARGE' || code === 'CREDENTIAL_UNAVAILABLE' ? code : 'TRANSPORT_FAILED');
    } finally { ticket?.end(); clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
    return envelope(op, response, credentialRef, scopeFor(r.target));
  }

  function envelope(op: Operation, { status, headers, body }: ProviderResponse, credentialRef: string, scope: RateScope): Record<string, unknown> {
    if (body.byteLength > limits.maxBytes) refuse('RESPONSE_TOO_LARGE');
    const pause = exhaustedMs(headers);
    if (pause > 0) scope.block(pause);
    const limited = (codes: number[]): never => {
      const ms = refusedMs(headers);
      scope.block(ms);
      return refuse('RATE_LIMITED', ms, codes);
    };
    let answer: Record<string, unknown>;
    try { answer = parseBody(body); } catch (error) {
      if (status === 429) return limited([]);
      if (status >= 500) return refuse('PROVIDER_UNAVAILABLE', adviceMs(headers) || null);
      throw error;
    }
    const errors = Array.isArray(answer['errors']) ? answer['errors'] : [];
    const codes = [...new Set(errors.map((e) => at(e, 'code')).filter((c): c is number => Number.isSafeInteger(c)))].slice(0, 5);
    if (status === 429 || codes.includes(971)) return limited(codes);
    if (status === 401 || codes.includes(10000)) credentials.rejected?.(credentialRef);
    if (status === 401 || status === 403 || codes.includes(10000)) return refuse('PROVIDER_AUTH', null, codes);
    if (status === 404) return refuse('NOT_FOUND', null, codes);
    if (status >= 500) return refuse('PROVIDER_UNAVAILABLE', adviceMs(headers) || null, codes);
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
      // Cloudflare may send fewer entries than asked for, so neither the size nor a short page shows the end.
      const all = state.seen + seen;
      const more = p.total === 'result_info' ? all < Number(total) : seen > 0;
      // An empty page before the announced end means that the list and its total disagree.
      if (more && seen === 0) return refuse('RESPONSE_MALFORMED');
      const last = seen === 0 ? null : digestOf(at(answer, op.result.at));
      // The same page again means that the page number has no effect.
      if (last !== null && last === state.last) return refuse('RESPONSE_MALFORMED');
      next = more ? { ...state, page: state.page + 1, seen: all, last } : null;
    }
    if (next && next.page > limits.maxPages) return refuse('PAGINATION_LIMIT');
    return next;
  }

  async function run(op: Operation, r: Resolved, receipt: string, start: PageState, context: unknown, given: Record<string, unknown>, signal: AbortSignal | undefined, used: Used, first: Ticket): Promise<{ data: OperationData; withheld: number }> {
    // Time passes between requests. What was allowed before may not be now, so this runs before and after each one.
    const check = (): void => {
      if (authorization.recheck(receipt) !== null) refuse('AUTHORITY_ENDED');
      const problem = credentialProblem(op, r.target, r.params);
      if (problem) refuse(problem);
    };
    const k = op.result.key;
    const scope = k ? scopeOf(r.target, k.kind, String(r.params['jurisdiction'] ?? 'default')) : '*';
    const listed = scope !== '*';
    const p = op.pagination;
    // Named resources are looked up on as few pages as possible. The caller sees neither pages nor counts.
    const size = p.style === 'none' ? 0 : listed ? p.maxPerPage : Number(given['pageSize'] ?? p.defaultPerPage);
    const own = k && op.result.shape === 'one' ? String((k.kind === 'zone' ? r.params['zone_id'] : Object.values(op.input).flatMap((i) => (i.type === 'resource' && i.kind === k.kind ? [r.params[i.param]] : []))[0]) ?? refuse('INTERNAL')) : null;
    const items: Item[] = [];
    const flags = new Set<string>();
    let withheld = 0;
    let state: PageState | null = start;
    do {
      const page = state.page;
      const answer = await send(op, r, pageQuery(op, state, size), signal, check, (attempt) => (page === start.page && attempt === 1 ? first : takeTicket(op, r, receipt, page, attempt, used)));
      check();
      const got = itemsOf(op, answer, r, own);
      items.push(...got.items); withheld += got.withheld;
      for (const f of got.flags) flags.add(f);
      state = following(op, answer, state, size, got.seen);
    } while (listed && state && items.length < scope.length);
    if (listed) state = null;
    const nextCursor = state ? box.seal({ ...state, expiresAt: clock.nowMs() + limits.cursorTtlMs }, context) : null;
    const data: OperationData = {
      trust: 'untrusted', operation: op.id, target: r.target.alias, environment: r.target.environment, items,
      page: { nextCursor, complete: nextCursor === null }, coverage: listed ? 'listed' : 'account', flags: checkContent(items, flags, (value) => options.rendering.flags(value), host), observedAt: nowUtc(clock),
    };
    if (!validatorsOf(op).output(data)) refuse('RESPONSE_DRIFT');
    return { data, withheld };
  }

  async function invoke(operationId: string, input: unknown, { signal }: { signal?: AbortSignal } = {}): Promise<Answer> {
    const op = registry.get(operationId);
    let entry: Record<string, unknown> = { event: host ? 'cloudflare.host-read' : 'cloudflare.read', project: profile.project, operation: op?.id ?? null, registryDigest: registry.digest };
    let held = false;
    const used: Used = { requests: 0, unknown: 0, unsettled: 0, refusal: null, rate: null };
    try {
      if (!op || (op.request.protocol === 'graphql' && !options.graphql)) return refuse('OPERATION_UNKNOWN');
      // A copy, so a caller cannot change the input after the check.
      let given: Record<string, unknown>;
      try { given = structuredClone(input) as Record<string, unknown>; } catch { return refuse('INPUT_INVALID'); }
      if (!validatorsOf(op).input(given)) refuse('INPUT_INVALID');
      if (op.window) { const span = Number(given[op.window.to]) - Number(given[op.window.from]); if (!(span > 0 && span <= op.window.maxMs)) refuse('INPUT_INVALID'); }
      const r = resolve(registry, profile, op, given);
      if (!r) return refuse('NOT_AVAILABLE');
      entry = { ...entry, operationDigest: r.use.operationDigest, target: r.target.alias, environment: r.target.environment, inputDigest: r.use.inputDigest, ratePolicy: scopeFor(r.target).policyDigest };
      if (signal?.aborted) refuse('CANCELLED');
      // The number changes with the content of a cursor, so an older one does not open.
      const context = { cursor: 2, binding: authorization.binding, targets: targetsDigest, operation: r.use.operationDigest, target: r.target.alias, params: r.params, input: r.use.inputDigest };
      const start = given['cursor'] === undefined ? { page: 1, provider: null, seen: 0, last: null, expiresAt: 0 } : box.open(String(given['cursor']), context, clock.nowMs()) ?? refuse('CURSOR_INVALID');
      paced(used, () => scopeFor(r.target).waitMs(kindOf(op), op.id));
      if (running >= limits.maxConcurrent) refuse('BUSY', 1000);
      const verdict = authorization.authorize(r.use);
      if (!verdict.allowed) return refuse(authorityCode(verdict.code));
      entry = { ...entry, authorization: verdict.receipt };
      running += 1; held = true;
      // Before the credential, whose check would take a place that others need for a task that may send nothing.
      const first = takeTicket(op, r, verdict.receipt, start.page, 1, used);
      let done: { data: OperationData; withheld: number };
      try {
        await prepare(r.target.credentialRef, signal);
        done = await run(op, r, verdict.receipt, start, context, given, signal, used, first);
      } finally { first.end(); }
      const { data, withheld } = done;
      if (signal?.aborted) refuse('CANCELLED');
      // The number of withheld items stays in the audit log. It would tell the caller that they exist.
      const receipt = audit.record({ ...entry, outcome: 'OK', items: data.items.length, withheld, ...spent(used), answerDigest: digestOf(data) });
      return { ok: true, data, receipt };
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal('INTERNAL');
      let code = refusal.code;
      let receipt: string | null = null;
      try { receipt = audit.record({ ...entry, outcome: code, ...spent(used), providerCodes: refusal.providerCodes }); } catch { code = 'INTERNAL'; }
      return { ok: false, code, message: ERRORS[code], retryable: RETRYABLE.has(code), retryAfterMs: refusal.retryAfterMs, providerCodes: refusal.providerCodes, receipt };
    } finally { if (held) running -= 1; }
  }

  /** Lets the host verify or renew the credential, but no longer than one request may take. */
  async function prepare(credentialRef: string, signal: AbortSignal | undefined): Promise<void> {
    if (!credentials.prepare) return;
    const stop = new AbortController();
    const abort = (): void => stop.abort();
    const timer = setTimeout(abort, limits.timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(new Refusal(signal?.aborted ? 'CANCELLED' : 'TIMEOUT')), { once: true }));
    stopped.catch(() => {});
    try {
      if (stop.signal.aborted) refuse('CANCELLED');
      const work = credentials.prepare(credentialRef, stop.signal);
      work.catch(() => {});
      await Promise.race([work, stopped]);
    } catch (error) { throw error instanceof Refusal ? error : new Refusal('CREDENTIAL_UNAVAILABLE'); } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }

  const granted = (op: Operation, t: Target): boolean => authorization.visible({ operationId: op.id, operationDigest: registry.digestOf(op.id), capability: op.capability, approval: op.approval, target: t.alias, environment: t.environment, resourceId: `cloudflare/${profile.project}/${op.id}:${t.alias}`, inputDigest: digestOf(null) });

  /** Only a credential without a lease is checked, and only while the grant allows a read with it. The check has its own budget. */
  async function refresh(signal?: AbortSignal): Promise<void> {
    const lapsed = new Set(profile.targets.filter((t) => credentials.describe(t.credentialRef) === null && registry.operations.some((op) => granted(op, t))).map((t) => t.credentialRef));
    await Promise.all([...lapsed].map((ref) => prepare(ref, signal).catch(() => {})));
  }

  /** An operation is shown only where the profile, the authority and the credential all allow it now. */
  function discover(wanted: (operationId: string) => boolean = () => true): Discovered[] {
    return registry.operations.flatMap((op) => {
      if (!wanted(op.id)) return [];
      if (op.request.protocol === 'graphql' && !options.graphql) return [];
      const targets = profile.targets.filter((t) => {
        return profileGaps(op, t).length === 0 && !credentialProblem(op, t) && granted(op, t);
      }).map((t) => t.alias);
      return targets.length ? [{ operation: op, targets, inputSchema: inputSchemaOf(op, targets), outputSchema: outputSchemaOf(op) }] : [];
    });
  }

  const targets = (): TargetView[] => profile.targets.map((t) => ({ target: t.alias, environment: t.environment, 
    resources: Object.fromEntries(Object.entries(t.resources).map(([kind, e]) => [kind, e === '*' ? '*' as const : [...new Set(e.map((x) => x.name))]])),
    ...(t.resources.r2?.length ? { r2: Object.fromEntries(jurisdictionsOf(t).map((j) => { const e = scopeOf(t, 'r2', j); return [j, e === '*' ? e : e.map((x) => x.name)]; })) } : {}),
  }));

  return Object.freeze({ project: profile.project, registryDigest: registry.digest, binding: digestOf([authorization.binding, targetsDigest]), refresh, discover, targets, invoke });
}
