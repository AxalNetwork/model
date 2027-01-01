import {
  AxalError, canonicalize, deriveId, digestOf, linkTo, nowUtc, RecordStore, scanValue, seal,
  type Clock, type Database, type Decision, type Migration, type OperationReceipt,
} from '#shared';
import { DENIALS, requestId, type AuthorizationRequest, type Denial, type PolicyEngine } from '../../security/index.ts';
import { connectionRefusal } from './connection.ts';
import { TOOL_REFUSALS, validatorFor, type ConnectionPort, type ExchangeResponse, type ToolCall, type ToolRefusal, type ToolRegistration, type ToolTransport } from './contract.ts';
import { checkedOutput, readBounded, rpcResult, type UntrustedResult } from './output.ts';
import type { ToolRegistry } from './registry.ts';

const BROKER = { type: 'tool' as const, id: 'tool:mcp-broker', profile: null };
const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'broker', sql: `
  CREATE TABLE tools_operations (
    key TEXT PRIMARY KEY, tool_id TEXT NOT NULL, input_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('checking', 'dispatched', 'done', 'failed', 'unknown')), attempts INTEGER NOT NULL DEFAULT 0, result TEXT
  ) STRICT;
  CREATE TABLE tools_dispatches (tool_id TEXT NOT NULL, principal_id TEXT NOT NULL, at_ms INTEGER NOT NULL) STRICT;
  CREATE INDEX tools_dispatches_window ON tools_dispatches (tool_id, principal_id, at_ms);
` }, { id: 2, name: 'who claimed an operation, and with which money', sql: `
  ALTER TABLE tools_operations ADD COLUMN claim TEXT;
  ALTER TABLE tools_operations ADD COLUMN budget_key TEXT;
  ALTER TABLE tools_operations ADD COLUMN priced INTEGER NOT NULL DEFAULT 1;
` }];

type Allowed = Extract<ReturnType<PolicyEngine['authorize']>, { allowed: true }>;
export type ToolAnswer =
  | { ok: true; result: UntrustedResult; receipt: OperationReceipt; replayed: boolean }
  /** `receipt` is null only when the call was too malformed to say which task it belongs to. The audit log has it anyway. */
  | { ok: false; code: ToolRefusal | Denial; message: string; receipt: OperationReceipt | null };
export type BrokerOptions = { db: Database; clock: Clock; engine: PolicyEngine; registry: ToolRegistry; connections: ConnectionPort; transport: ToolTransport };

/** Failures of a read that another attempt may fix. An effect is never attempted twice. */
const RETRYABLE = new Set(['SERVER_ERROR', 'TRANSPORT_FAILED', 'TIMEOUT']);
const REFUSALS = new Set<string>([...TOOL_REFUSALS, ...DENIALS]);
const refusalCode = (error: unknown): ToolRefusal | Denial =>
  error instanceof AxalError && REFUSALS.has(error.code) ? error.code as ToolRefusal | Denial : 'TRANSPORT_FAILED';

/** Walk parsed JSON without recursing on a server-controlled nesting depth. */
function containsCredential(value: unknown, credential: string): boolean {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string' && item.includes(credential)) return true;
    if (item !== null && typeof item === 'object') {
      for (const [key, nested] of Object.entries(item)) {
        if (key.includes(credential)) return true;
        pending.push(nested);
      }
    }
  }
  return false;
}

/**
 * The id of a tool request covers the registration, the arguments and the intent. Signing the request
 * therefore signs all of them, and none can be swapped afterwards.
 */
export const toolRequestId = (r: Pick<ToolRegistration, 'id' | 'digest'>, args: Record<string, unknown>, idempotencyKey: string, issuedAt: string): string => requestId('tool.call', r.id, r.digest, digestOf(args), idempotencyKey, issuedAt);

/**
 * The only way to reach a tool. Everything is checked before the first byte leaves, and authority is
 * checked again after every wait. A result comes back as untrusted data and cannot start another call.
 */
export class ToolBroker {
  readonly #o: BrokerOptions;
  readonly #db: Database;
  readonly records: RecordStore;
  constructor(options: BrokerOptions) {
    this.#o = options;
    this.#db = options.db;
    this.#db.migrate('tools_broker', MIGRATIONS);
    this.records = new RecordStore(options.db, options.engine.project);
  }

  async call(call: ToolCall, signal?: AbortSignal): Promise<ToolAnswer> {
    const startedAt = nowUtc(this.#o.clock);
    let r: ToolRegistration;
    let key: string;
    try {
      r = this.#registration(call.toolId);
      call = this.#checkedCall(call, r);
      this.#checkConnection(r);
      key = this.operationKey(call.signed.request.taskId, call.signed.request.principalId, call.idempotencyKey);
    } catch (error) { return this.#refused(call, null, error, startedAt, 1); }

    const inputDigest = digestOf({ args: call.args, registration: r.digest });
    // One transaction, so a process that dies here leaves neither spent authority nor money held for an unknown call.
    let opened: { denied: Denial } | { use: Allowed; earlier: ToolAnswer | null; error?: unknown };
    try {
      opened = this.#db.transaction(() => {
        const verdict = this.#o.engine.authorize(call.signed);
        if (!verdict.allowed) return { denied: verdict.code };
        let earlier: ToolAnswer | null = null;
        try {
          earlier = this.#claim(key, r, inputDigest, verdict);
          if (!earlier) return { use: verdict, earlier };
        } catch (error) { this.#settle(verdict.budgetKey, 0); return { use: verdict, earlier, error }; }
        this.#settle(verdict.budgetKey, 0);
        return { use: verdict, earlier };
      });
    } catch (error) { return this.#refused(call, null, error, startedAt, 1); }
    if ('denied' in opened) return this.#refused(call, null, new AxalError(opened.denied, 'the policy denied this call'), startedAt, 1);
    const { use, earlier } = opened;
    if ('error' in opened) return this.#refused(call, use, opened.error, startedAt, 1);
    if (earlier) return earlier;

    let attempt = 0;
    let sends = 0;
    for (;;) {
      attempt += 1;
      let sent = false;
      try {
        if (attempt > 1) this.#countDispatch(r, use.request.principalId);
        await this.#exchange(r, use.receipt.entry.digest, 'tools/list', { cursor: null }, call.signed.request.id, signal, (listed) => this.#checkDrift(listed, r));
        const result = await this.#exchange(r, use.receipt.entry.digest, 'tools/call', { name: r.tool.name, arguments: call.args, _meta: { idempotencyKey: key } }, call.signed.request.id, signal, (raw) => checkedOutput(raw, r), () => { this.#dispatch(key, use); sent = true; sends += 1; });
        const billed = r.cost.micros * sends; // an attempt that ended before the call costs nothing
        return this.#db.transaction(() => {
          this.#checkAuthority(r, use.receipt.entry.digest);
          if (!this.#finish(key, use, 'done')) throw new AxalError('RECONCILIATION_REQUIRED', 'recovery settled this call before it ended');
          const receipt = this.#receipt(use, call, r, { startedAt, attempt, status: 'succeeded', effect: r.effect === 'write' ? 'confirmed' : 'none', outputDigest: result.digest, error: null, billed });
          this.#db.run("UPDATE tools_operations SET result = ? WHERE key = ?", [canonicalize({ result, receiptId: receipt.id }), key]);
          this.#settle(use.budgetKey, billed);
          return { ok: true, result, receipt, replayed: false };
        });
      } catch (error) {
        const code = refusalCode(error);
        // Once a write may have reached the server, no answer proves that nothing happened. A clear answer does not undo it either.
        const uncertain = sent && r.effect === 'write';
        if (!uncertain && RETRYABLE.has(code) && attempt < r.limits.maxAttempts && !signal?.aborted) continue;
        return this.#db.transaction(() => {
          const mine = this.#finish(key, use, uncertain ? 'unknown' : 'failed');
          const billed = sends > 0 && r.cost.micros > 0 ? null : 0; // the server may have charged for an attempt that failed
          if (mine) this.#settle(use.budgetKey, billed);
          return this.#refused(call, use, error, startedAt, attempt, uncertain, billed);
        });
      }
    }
  }

  /** What a person approves to settle an uncertain effect. The attempt and the outcome are part of the subject, so an old approval cannot settle a later attempt. */
  reconciliationSubject(key: string, outcome: 'happened' | 'did_not_happen'): { kind: 'Artifact'; id: `art_${string}`; digest: string } | null {
    const row = this.#db.get("SELECT tool_id, input_digest, attempts FROM tools_operations WHERE key = ? AND state = 'unknown'", [key]);
    return row ? { kind: 'Artifact', id: deriveId('art', 'tool-operation', key), digest: digestOf({ key, toolId: row['tool_id'], inputDigest: row['input_digest'], attempt: row['attempts'], outcome }) } : null;
  }
  /** Settles an uncertain effect with an admitted decision. Only `did_not_happen` lets the same intent run again. */
  reconcile(key: string, outcome: 'happened' | 'did_not_happen', decisionId: string): void {
    this.#db.transaction(() => {
      const subject = this.reconciliationSubject(key, outcome);
      const found = this.#o.engine.usableDecision(decisionId);
      const d: Decision | null = found.ok ? found.decision : null;
      if (!subject || !d || d.outcome !== 'approved' || d.subject.id !== subject.id || d.subject.digest !== subject.digest || !d.actions.includes('tool.reconcile') || d.policyVersion !== this.#o.engine.policy.version
        || d.expiresAt === null || nowUtc(this.#o.clock) >= d.expiresAt || !this.#o.engine.mayDecide(d.actor.id, 'tool.reconcile')) throw new AxalError('RECONCILIATION_REQUIRED', 'a person must approve this exact outcome');
      this.#db.run('UPDATE tools_operations SET state = ?, result = NULL WHERE key = ?', [outcome === 'happened' ? 'done' : 'failed', key]);
      this.#o.engine.audit.append('tool', { verdict: 'reconciled', key, outcome, decisionId });
    });
  }
  /** What became of the money held under this key, for `reconcileHolds`. `none`: no operation took it, so nothing was sent. */
  holdState(budgetKey: string): 'none' | 'open' | 'ended' {
    const row = this.#db.get('SELECT state FROM tools_operations WHERE budget_key = ?', [budgetKey]);
    return !row ? 'none' : row['state'] === 'checking' || row['state'] === 'dispatched' ? 'open' : 'ended';
  }
  operationKey(taskId: string, principalId: string, idempotencyKey: string): string { return digestOf([taskId, principalId, idempotencyKey]); }

  #registration(toolId: unknown): ToolRegistration {
    const found = this.#o.registry.use(String(toolId));
    if (!found.ok) throw new AxalError(found.code, 'the tool cannot be used');
    return found.registration;
  }

  #checkedCall(call: ToolCall, r: ToolRegistration): ToolCall {
    const bad = (code: ToolRefusal, message: string): never => { throw new AxalError(code, message); };
    if (typeof call.idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$/.test(call.idempotencyKey)) bad('CALL_INVALID', 'the idempotency key is not valid');
    let text = '';
    try { text = canonicalize(call.args); } catch { bad('ARGUMENTS_INVALID', 'the arguments are not JSON'); }
    if (Buffer.byteLength(text) > r.limits.maxInputBytes) bad('ARGUMENTS_TOO_LARGE', 'the arguments are too large');
    // Keep the exact JSON verified by the signature and schema. The caller may reuse its objects during a wait.
    const args = JSON.parse(text) as ToolCall['args'], signed = structuredClone(call.signed), idempotencyKey = call.idempotencyKey;
    if (validatorFor(r.tool.inputSchema)(args).length) bad('ARGUMENTS_INVALID', 'the arguments do not match the registered schema');
    if (scanValue(args).length) bad('ARGUMENTS_UNSAFE', 'the arguments contain what looks like a credential or a private link');
    const q = signed?.request as AuthorizationRequest | undefined;
    if (!q || typeof q.issuedAt !== 'string' || q.capability !== r.capability || q.resource?.type !== 'tool' || q.resource.id !== r.id || q.id !== toolRequestId(r, args, idempotencyKey, q.issuedAt)) bad('REQUEST_MISMATCH', 'the signed request is for another call');
    if (!q?.cost || q.cost.currency !== r.cost.currency || q.cost.micros < r.cost.micros * r.limits.maxAttempts) bad('COST_TOO_LOW', 'the request must reserve the cost of every attempt');
    return { toolId: r.id, args, idempotencyKey, signed };
  }

  #checkConnection(r: ToolRegistration): void {
    const code = connectionRefusal(this.#o.connections.read(r.connectionId), r, nowUtc(this.#o.clock), (id) => this.#o.engine.isRevoked('connection', id));
    if (code) throw new AxalError(code, 'the sponsor\'s connection cannot be used');
  }

  /** Takes the operation, or returns the stored answer of an identical one. */
  #claim(key: string, r: ToolRegistration, inputDigest: string, use: Allowed): ToolAnswer | null {
    return this.#db.transaction(() => {
      const row = this.#db.get('SELECT * FROM tools_operations WHERE key = ?', [key]);
      if (row) {
        if (row['input_digest'] !== inputDigest || row['tool_id'] !== r.id) throw new AxalError('IDEMPOTENCY_CONFLICT', 'this key was used for another call');
        if (row['state'] === 'checking' || row['state'] === 'dispatched') throw new AxalError('OPERATION_IN_FLIGHT', 'this call is running, or was interrupted');
        if (row['state'] === 'unknown') throw new AxalError('RECONCILIATION_REQUIRED', 'an earlier attempt may have had an effect');
        if (row['state'] === 'done') {
          if (row['result'] === null) throw new AxalError('EFFECT_ALREADY_HAPPENED', 'the effect happened, but its result was never seen');
          const { result, receiptId } = JSON.parse(String(row['result'])) as { result: UntrustedResult; receiptId: string };
          const receipt = this.records.get('OperationReceipt', receiptId);
          if (!receipt) throw new AxalError('RECONCILIATION_REQUIRED', 'the receipt of the first call is missing');
          return { ok: true, result, receipt, replayed: true };
        }
      }
      this.#countDispatch(r, use.request.principalId);
      this.#db.run("INSERT INTO tools_operations (key, tool_id, input_digest, state, claim, budget_key, priced) VALUES (?, ?, ?, 'checking', ?, ?, ?) ON CONFLICT (key) DO UPDATE SET state = 'checking', claim = excluded.claim, budget_key = excluded.budget_key, priced = excluded.priced", [key, r.id, inputDigest, use.request.id, use.budgetKey, r.cost.micros > 0 ? 1 : 0]);
      return null;
    });
  }

  /** The last step before the effect. A call that recovery already ended must not send anything. */
  #dispatch(key: string, use: Allowed): void {
    const { changes } = this.#db.run("UPDATE tools_operations SET state = 'dispatched', attempts = attempts + 1 WHERE key = ? AND claim = ? AND state IN ('checking', 'dispatched')", [key, use.request.id]);
    if (changes !== 1) throw new AxalError('RECONCILIATION_REQUIRED', 'recovery settled this call before it was sent');
  }
  /** Ends the operation for the call that claimed it. False when recovery ended it first; then this call settles nothing. */
  #finish(key: string, use: Allowed, state: 'done' | 'failed' | 'unknown'): boolean {
    return this.#db.run("UPDATE tools_operations SET state = ? WHERE key = ? AND claim = ? AND state IN ('checking', 'dispatched')", [state, key, use.request.id]).changes === 1;
  }

  /** After a crash: a read that never answered may run again; an effect that may have been sent may not. */
  recover(): { released: number; unknown: number } {
    return this.#db.transaction(() => {
      const open = this.#db.all("SELECT key, tool_id, state, budget_key, priced FROM tools_operations WHERE state IN ('checking', 'dispatched')");
      let unknown = 0;
      for (const row of open) {
        const found = this.#o.registry.use(String(row['tool_id']));
        const safe = row['state'] === 'checking' || (found.ok && found.registration.effect === 'read');
        if (!safe) unknown += 1;
        this.#db.run('UPDATE tools_operations SET state = ? WHERE key = ?', [safe ? 'failed' : 'unknown', String(row['key'])]);
        // Nothing was sent, or it is free: the money goes back. Otherwise the charge is unknown and stays held.
        this.#settle(row['budget_key'] === null ? null : String(row['budget_key']), row['state'] === 'dispatched' && row['priced'] === 1 ? null : 0);
      }
      return { released: open.length - unknown, unknown };
    });
  }

  #countDispatch(r: ToolRegistration, principalId: string): void {
    this.#db.transaction(() => {
      const now = this.#o.clock.nowMs();
      this.#db.run('DELETE FROM tools_dispatches WHERE tool_id = ? AND at_ms <= ?', [r.id, now - r.limits.rate.perMs]);
      if (Number(this.#db.get('SELECT count(*) AS n FROM tools_dispatches WHERE tool_id = ? AND principal_id = ?', [r.id, principalId])?.['n']) >= r.limits.rate.calls) throw new AxalError('RATE_LIMITED', 'the tool was called too often');
      this.#db.run('INSERT INTO tools_dispatches VALUES (?, ?, ?)', [r.id, principalId, now]);
    });
  }

  #checkAuthority(r: ToolRegistration, receiptDigest: string): void {
    if (this.#registration(r.id).digest !== r.digest) throw new AxalError('SCHEMA_DRIFT', 'the registration was replaced');
    this.#checkConnection(r);
    const denial = this.#o.engine.recheck(receiptDigest);
    if (denial) throw new AxalError(denial, 'the authority for this call ended');
  }

  /** One request with every check repeated immediately before it. The registration must still be the one that was authorized. */
  async #exchange<T>(r: ToolRegistration, receiptDigest: string, method: 'tools/list' | 'tools/call', params: object, id: string, signal: AbortSignal | undefined, read: (result: Record<string, unknown>) => T, onSend: () => void = () => {}): Promise<T> {
    if (signal?.aborted) throw new AxalError('CANCELLED', 'the call was cancelled');
    this.#checkAuthority(r, receiptDigest);
    const abort = new AbortController();
    let stop: (error: AxalError) => void = () => {};
    const stopped = new Promise<never>((_, reject) => { stop = (error) => { reject(error); abort.abort(); }; });
    const onCancel = (): void => stop(new AxalError('CANCELLED', 'the call was cancelled'));
    const timer = setTimeout(() => stop(new AxalError('TIMEOUT', 'the tool did not answer in time')), r.limits.timeoutMs);
    signal?.addEventListener('abort', onCancel, { once: true });
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const work = (): Promise<T> => this.#o.connections.withCredential(r.connectionId, async (credential) => {
      // The vault can take a while. Whoever gave up has already been told that nothing was sent.
      if (abort.signal.aborted) throw new AxalError('CANCELLED', 'the call had ended before the credential arrived');
      this.#checkAuthority(r, receiptDigest);
      onSend();
      let response: ExchangeResponse;
      try {
        response = await this.#o.transport.exchange({ origin: r.server.origin, method, body, credential, signal: abort.signal });
      } catch {
        throw new AxalError('TRANSPORT_FAILED', 'the transport did not return a response');
      }
      if (response.status >= 300 && response.status < 400) throw new AxalError('REDIRECT_REFUSED', 'the server answered with a redirect');
      if (response.origin !== r.server.origin) throw new AxalError('ORIGIN_CHANGED', 'the answer came from another origin');
      if (response.status === 401 || response.status === 403) throw new AxalError('CONNECTION_REFUSED', 'the server refused the connection');
      if (response.status !== 200) throw new AxalError('SERVER_ERROR', 'the server failed');
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.contentType)) throw new AxalError('RESPONSE_MALFORMED', 'the answer is not JSON');
      const message = await readBounded(response, r.limits.maxOutputBytes);
      this.#checkAuthority(r, receiptDigest);
      if (credential && containsCredential(message, credential)) {
        throw new AxalError('OUTPUT_SECRET', 'the response contained the connection credential');
      }
      return read(rpcResult(message, id));
    });
    try {
      // The race ends the wait even when the transport ignores its signal. Whatever it returns later is dropped.
      const running = work();
      running.catch(() => {});
      return await Promise.race([running, stopped]);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onCancel); abort.abort(); }
  }

  #checkDrift(listed: Record<string, unknown>, r: ToolRegistration): null {
    const tools = Array.isArray(listed['tools']) ? listed['tools'] as Record<string, unknown>[] : [];
    const same = tools.filter((t) => t?.['name'] === r.tool.name);
    const live = same[0];
    // Two tools with one name would leave the choice to the server.
    if (same.length !== 1 || !live || digestOf({ name: live['name'], description: live['description'] ?? null, inputSchema: live['inputSchema'] ?? null, outputSchema: live['outputSchema'] ?? null }) !== r.toolDigest) throw new AxalError('SCHEMA_DRIFT', 'the tool is not the one its sponsor approved');
    return null;
  }

  #settle(budgetKey: string | null, billed: number | null): void { if (budgetKey !== null) this.#o.engine.budget.settle(budgetKey, billed); }

  #refused(call: ToolCall, use: Allowed | null, error: unknown, startedAt: string, attempt: number, uncertain = false, billed: number | null = 0): ToolAnswer {
    const code = refusalCode(error);
    // Transport and vault errors may carry credentials. Publish only the bounded refusal code.
    const message = 'the tool call could not be completed';
    let receipt: OperationReceipt | null = null;
    try { receipt = this.#receipt(use, call, null, { startedAt, attempt, status: uncertain ? 'unknown' : use ? 'failed' : 'refused', effect: uncertain ? 'unknown' : 'none', outputDigest: null, error: { code, message, retryable: RETRYABLE.has(code) && !uncertain }, billed }); } catch { /* The call names no valid task. The audit entry below still records it. */ }
    if (!receipt) this.#o.engine.audit.append('tool', { verdict: 'refused', code, receiptId: null });
    return { ok: false, code, message, receipt };
  }

  #receipt(use: Allowed | null, call: ToolCall, r: ToolRegistration | null, o: { startedAt: string; attempt: number; status: OperationReceipt['status']; effect: OperationReceipt['effect']; outputDigest: string | null; error: OperationReceipt['error']; billed: number | null }): OperationReceipt {
    const q = call.signed.request;
    const now = nowUtc(this.#o.clock);
    const reserved = use?.request.cost?.micros ?? 0;
    const receipt = seal<'OperationReceipt'>({
      kind: 'OperationReceipt', id: deriveId('rcp', 'tool.call', q.id, o.status, now, this.#o.engine.audit.head()?.digest ?? null), project: this.#o.engine.project, taskId: q.taskId, sourceSha: q.sourceSha, policyVersion: q.policyVersion, createdAt: now, actor: BROKER, links: [],
      operation: 'tool.call', idempotencyKey: digestOf([q.taskId, q.principalId, call.idempotencyKey]), attempt: o.attempt, status: o.status, effect: o.effect, startedAt: o.startedAt, finishedAt: now,
      authorization: use ? linkTo('authorized_by', use.decision) : null, fence: q.fence, inputDigest: digestOf(call.args ?? null), outputDigest: o.outputDigest, exitCode: null,
      cost: { currency: q.cost?.currency ?? 'USD', ...(reserved === 0 ? { state: 'not_applicable', reservedMicros: 0, billedMicros: null } : o.billed === null ? { state: 'unresolved', reservedMicros: reserved, billedMicros: null } : o.billed === 0 ? { state: 'released', reservedMicros: reserved, billedMicros: 0 } : { state: 'settled', reservedMicros: reserved, billedMicros: o.billed }) },
      error: o.error, evidenceState: o.status === 'unknown' ? 'unavailable' : 'observed',
    });
    this.records.put(receipt);
    // Codes and digests only. The tool id is public; the arguments and the output are not logged.
    this.#o.engine.audit.append('tool', { verdict: o.status, code: o.error?.code ?? null, toolId: r?.id ?? null, receiptId: receipt.id, receiptDigest: receipt.digest });
    return receipt;
  }
}
