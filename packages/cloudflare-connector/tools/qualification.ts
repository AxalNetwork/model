/**
 * What is known from live reads, from signed records and nothing else. The order of the records never
 * matters: each input gives one report, or one sorted list of what is wrong with it.
 */
import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { compileSchema, digestOf, isUtc, parseUtc, systemClock } from '../contracts.ts';
import { createHostRegistry, createRegistry } from '../architecture/define.ts';
import { hostOperations } from '../architecture/host-operations.ts';
import { coreOperations } from '../architecture/operations.ts';
import { INTERFACE_VERSION } from '../architecture/types.ts';
import { toolName, toolPins } from '../mcp/tools.ts';

export const CLIENTS = ['code', 'claude-code', 'codex', 'local-model', 'mcp-sdk'] as const;
/** `host` is trusted code with a host reader. The others stand for a model or a program that got the tools. */
export type Caller = 'host' | (typeof CLIENTS)[number];
type Base = { signedBy: string; at: string };
/** The owner allows named operations, exactly as they are now, on one test account, for one operator and a short time. */
export type ApprovalRecord = Base & { kind: 'approval'; operations: { operation: string; operationDigest: string }[]; scopeDigest: string; operator: string; notBefore: string; notAfter: string; maxRequests: number; reference: string };
/** One observation. `denied` is only for a client that asked for a host-only operation and got nothing. */
export type ReceiptRecord = Base & {
  kind: 'receipt'; approval: string; operation: string; operationDigest: string; interfaceVersion: string; toolPin: string | null; connectorCommit: string;
  caller: Caller; scopeDigest: string; outcome: 'passed' | 'failed' | 'denied'; requests: number; evidenceDigest: string; reference: string;
};
/** Somebody else looked at the evidence itself, and names its digest. */
export type ValidationRecord = Base & { kind: 'validation'; receipt: string; evidenceDigest: string; verdict: 'accepted' | 'rejected' };
export type WithdrawalRecord = Base & { kind: 'withdrawal'; receipt: string; reason: 'evidence-wrong' | 'evidence-lost' | 'scope-wrong' | 'approval-withdrawn' };
export type QualificationRecord = ApprovalRecord | ReceiptRecord | ValidationRecord | WithdrawalRecord;
export type SignedRecord<R extends QualificationRecord = QualificationRecord> = { record: R; signature: string };
/** `asOf` is the time up to which the ledger is complete. It is null as long as there are no records. */
export type Ledger = { schemaVersion: '3.0.0'; asOf: string | null; records: SignedRecord[] };
type Role = 'owner' | 'operator' | 'validator';
/** Kept by the host and changed only in a reviewed commit. A record cannot say who its signer is or what they may do. */
export type Trust = { schemaVersion: '1.0.0'; references: string; maxAgeDays: number; /** Reviewed release and complete ledger snapshot. Absent until a live programme is authorized. */ live?: { connectorCommit: string; ledgerDigest: string }; keys: { keyId: string; holder: string; role: Role; publicKey: string; validFrom: string; validUntil: string; revoked: boolean }[] };
/** Records of tests are signed for `fixture`, so they do not open where `live` is read. */
export type Mode = 'live' | 'fixture';
export type State = 'qualified' | 'failed' | 'rejected' | 'withdrawn' | 'conflict' | 'expired' | 'unvalidated' | 'outdated' | 'none';
export type Row = {
  operation: string; operationDigest: string; toolPin: string | null; host: boolean; state: State;
  /** When the observation behind the state was made. Null for `none`. */
  observedAt: string | null; connectorCommit: string | null; reference: string | null;
  callers: Partial<Record<Caller, State>>;
  /** Clients that asked for a host-only operation and were refused. This is never a qualification. */
  denied: Caller[];
};
export type Report = { interfaceVersion: string; asOf: string | null; observations: number; rows: Row[]; counts: Record<'all' | 'client' | 'host', { total: number; qualified: number; failed: number; open: number }> };
export type CatalogueEntry = { operation: string; operationDigest: string; toolPin: string | null; host: boolean };

export class QualificationError extends Error {
  readonly code = 'QUALIFICATION_INVALID';
  readonly issues: readonly string[];
  constructor(issues: Iterable<string>) { const all = [...new Set(issues)].sort(); super(`the qualification records are not valid: ${all.join('; ')}`); this.issues = all; }
}

/** The operations of this version, as they have to be named in a record. */
export function currentCatalogue(): CatalogueEntry[] {
  const core = createRegistry(coreOperations), host = createHostRegistry(hostOperations), pins = toolPins(core.operations);
  return [
    ...core.operations.map((o) => ({ operation: o.id, operationDigest: core.digestOf(o.id), toolPin: pins[toolName(o.id)] ?? null, host: false })),
    ...host.operations.map((o) => ({ operation: o.id, operationDigest: host.digestOf(o.id), toolPin: null, host: true })),
  ];
}

const HOUR = 3_600_000;
/** An approval is for one session of work. */
const MAX_APPROVAL_MS = 24 * HOUR;
const text = (pattern: string) => ({ type: 'string', pattern, maxLength: 200 });
const DIGEST = text('^sha256:[0-9a-f]{64}$'), NAME = text('^[a-z][a-z0-9-]{1,39}$'), UTC = text('^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,12}Z$'), OPERATION = text('^[a-z][a-z0-9_.]{2,79}$'), REFERENCE = text('^https://[A-Za-z0-9._/#-]+$');
const object = (properties: Record<string, object>, optional: readonly string[] = []) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties).filter((key) => !optional.includes(key)), properties });
const base = { signedBy: NAME, at: UTC };
const SHAPES: Readonly<Record<QualificationRecord['kind'], ReturnType<typeof compileSchema>>> = {
  approval: compileSchema(object({ ...base, kind: { const: 'approval' }, operations: { type: 'array', minItems: 1, maxItems: 100, items: object({ operation: OPERATION, operationDigest: DIGEST }) }, scopeDigest: DIGEST, operator: NAME, notBefore: UTC, notAfter: UTC, maxRequests: { type: 'integer', minimum: 1, maximum: 10_000 }, reference: REFERENCE })),
  receipt: compileSchema(object({
    ...base, kind: { const: 'receipt' }, approval: DIGEST, operation: OPERATION, operationDigest: DIGEST, interfaceVersion: text('^[0-9]+\\.[0-9]+\\.[0-9]+$'), toolPin: { anyOf: [DIGEST, { type: 'null' }] }, connectorCommit: text('^[0-9a-f]{40}$'),
    caller: { enum: ['host', ...CLIENTS] }, scopeDigest: DIGEST, outcome: { enum: ['passed', 'failed', 'denied'] }, requests: { type: 'integer', minimum: 0, maximum: 10_000 }, evidenceDigest: DIGEST, reference: REFERENCE,
  })),
  validation: compileSchema(object({ ...base, kind: { const: 'validation' }, receipt: DIGEST, evidenceDigest: DIGEST, verdict: { enum: ['accepted', 'rejected'] } })),
  withdrawal: compileSchema(object({ ...base, kind: { const: 'withdrawal' }, receipt: DIGEST, reason: { enum: ['evidence-wrong', 'evidence-lost', 'scope-wrong', 'approval-withdrawn'] } })),
};
const LEDGER = compileSchema(object({ schemaVersion: { const: '3.0.0' }, asOf: { anyOf: [UTC, { type: 'null' }] }, records: { type: 'array', maxItems: 10_000, items: object({ record: { type: 'object', required: ['kind'], properties: { kind: { enum: Object.keys(SHAPES) } } }, signature: text('^[A-Za-z0-9_-]{86}$') }) } }));
const TRUST = compileSchema(object({
  schemaVersion: { const: '1.0.0' }, references: text('^https://github\\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/$'), maxAgeDays: { type: 'integer', minimum: 1, maximum: 366 },
  keys: { type: 'array', maxItems: 100, items: object({ keyId: NAME, holder: NAME, role: { enum: ['owner', 'operator', 'validator'] }, publicKey: text('^[A-Za-z0-9_-]{40,100}$'), validFrom: UTC, validUntil: UTC, revoked: { type: 'boolean' } }) },
  live: object({ connectorCommit: text('^[0-9a-f]{40}$'), ledgerDigest: DIGEST }),
}, ['live']));

const signedBytes = (record: QualificationRecord, mode: Mode): Buffer => Buffer.from(`vc.axal/cloudflare-qualification/3/${mode}\n${digestOf(record)}`);
/** Digest pinned by a reviewed trust update. Record order and exact replay do not change the snapshot. */
export const ledgerDigest = (ledger: Ledger): string => digestOf({ schemaVersion: ledger.schemaVersion, asOf: ledger.asOf, records: [...new Set(ledger.records.map((r) => digestOf(r)))].sort() });
export const recordDigest = (record: QualificationRecord): string => digestOf(record);
export const signRecord = <R extends QualificationRecord>(record: R, key: KeyObject, mode: Mode): SignedRecord<R> => ({ record, signature: sign(null, signedBytes(record, mode), key).toString('base64url') });
export const publicKeyText = (key: KeyObject): string => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url');

/** The earlier files never held a result, so only an empty one can become a new ledger. */
export function migrate(old: unknown): Ledger {
  const o = old as { schemaVersion?: unknown; results?: unknown } | null;
  if (!o || typeof o !== 'object' || !['1.0.0', '2.0.0'].includes(String(o.schemaVersion)) || !Array.isArray(o.results) || o.results.length || Object.keys(o).length !== 2) throw new QualificationError(['MIGRATION_REFUSED: only an empty ledger of version 1 or 2 can be migrated']);
  return { schemaVersion: '3.0.0', asOf: null, records: [] };
}

type Key = Trust['keys'][number] & { key: KeyObject; from: number; until: number };
function readTrust(value: unknown): { trust: Trust; keys: Map<string, Key> } {
  if (TRUST(value).length) throw new QualificationError(['TRUST_INVALID: the trust file does not have the expected form']);
  const trust = value as Trust, keys = new Map<string, Key>(), holders = new Map<string, string>(), issues: string[] = [];
  for (const k of trust.keys) {
    const what = `trust key ${k.keyId}`;
    let key: KeyObject | null = null;
    try { key = createPublicKey({ key: Buffer.from(k.publicKey, 'base64url'), type: 'spki', format: 'der' }); } catch { /* Reported below. */ }
    if (key?.asymmetricKeyType !== 'ed25519' || key.export({ type: 'spki', format: 'der' }).toString('base64url') !== k.publicKey || !isUtc(k.validFrom) || !isUtc(k.validUntil) || parseUtc(k.validFrom) >= parseUtc(k.validUntil)) { issues.push(`TRUST_INVALID: ${what}`); continue; }
    if (keys.has(k.keyId)) issues.push(`TRUST_AMBIGUOUS: ${what} is named twice`);
    // Two names for one key would let one person check their own work.
    if ((holders.get(k.publicKey) ?? k.holder) !== k.holder) issues.push('TRUST_AMBIGUOUS: one key belongs to two holders');
    holders.set(k.publicKey, k.holder);
    keys.set(k.keyId, { ...k, key, from: parseUtc(k.validFrom), until: parseUtc(k.validUntil) });
  }
  if (issues.length) throw new QualificationError(issues);
  return { trust, keys };
}

const ROLES: Record<QualificationRecord['kind'], readonly Role[]> = { approval: ['owner'], receipt: ['operator'], validation: ['validator'], withdrawal: ['owner', 'operator', 'validator'] };
type Known<R extends QualificationRecord> = { id: string; record: R; at: number; key: Key };

/**
 * Checks every record and works out the state of each operation. Throws `QualificationError` when any
 * record is malformed, unsigned, out of time, out of scope or refers to nothing, because a ledger with
 * one such record cannot be trusted to be complete.
 */
export function project(ledger: unknown, trustFile: unknown, options: { mode: Mode; nowMs?: number; catalogue?: readonly CatalogueEntry[] }): Report {
  const { trust, keys } = readTrust(trustFile);
  const catalogue = options.catalogue ?? currentCatalogue(), current = new Map(catalogue.map((c) => [c.operation, c]));
  if (LEDGER(ledger).length) throw new QualificationError(['LEDGER_INVALID: the ledger does not have the expected form']);
  const { asOf, records } = ledger as Ledger, issues: string[] = [];
  if (asOf === null ? records.length > 0 : !isUtc(asOf)) throw new QualificationError(['LEDGER_INVALID: asOf has to be a time as soon as there are records']);
  const end = asOf === null ? 0 : parseUtc(asOf);
  const nowMs = options.nowMs ?? (options.mode === 'live' ? systemClock.nowMs() : end);
  if (!Number.isFinite(nowMs)) throw new QualificationError(['LEDGER_INVALID: the projection time is invalid']);
  // GitHub pages of the repository only: an issue or pull request, and one comment in it.
  const publicReference = (r: string): boolean => r.startsWith(trust.references) && /^(?:issues|pull)\/[1-9][0-9]{0,8}(?:#issuecomment-[1-9][0-9]{0,18})?$/.test(r.slice(trust.references.length));

  const byKind = { approval: new Map<string, Known<ApprovalRecord>>(), receipt: new Map<string, Known<ReceiptRecord>>(), validation: new Map<string, Known<ValidationRecord>>(), withdrawal: new Map<string, Known<WithdrawalRecord>>() };
  for (const { record, signature } of records) {
    const { kind } = record;
    if (SHAPES[kind](record).length || !isUtc(record.at)) { issues.push(`RECORD_INVALID: ${kind}`); continue; }
    const id = digestOf(record);
    // Only the kind and a digest are named. A malformed record may contain anything.
    const bad = (code: string): void => { issues.push(`${code}: ${kind} ${id}`); };
    const key = keys.get(record.signedBy), at = parseUtc(record.at);
    if (!key) { bad('SIGNER_UNKNOWN'); continue; }
    if (!verify(null, signedBytes(record, options.mode), key.key, Buffer.from(signature, 'base64url'))) { bad('SIGNATURE_INVALID'); continue; }
    if (!ROLES[kind].includes(key.role)) bad('SIGNER_NOT_ALLOWED');
    if (at < key.from || at >= key.until) bad('SIGNER_OUT_OF_TIME');
    if (at > end) bad('TIME_IN_FUTURE');
    if ('reference' in record && !publicReference(record.reference)) bad('REFERENCE_NOT_PUBLIC');
    // The same record twice says nothing new.
    (byKind[kind] as Map<string, Known<QualificationRecord>>).set(id, { id, record, at, key });
  }

  for (const { id, record: a, at } of byKind.approval.values()) {
    const bad = (code: string): void => { issues.push(`${code}: approval ${id}`); };
    const [from, to] = [a.notBefore, a.notAfter].map((t) => (isUtc(t) ? parseUtc(t) : Number.NaN)) as [number, number];
    if (!(at <= from && from < to && to - from <= MAX_APPROVAL_MS)) bad('APPROVAL_WINDOW');
    if (![...keys.values()].some((k) => k.holder === a.operator && k.role === 'operator')) bad('OPERATOR_UNKNOWN');
    if (a.operations.some((o) => !current.has(o.operation))) bad('OPERATION_UNKNOWN');
    if (new Set(a.operations.map((o) => o.operation)).size !== a.operations.length) bad('OPERATION_TWICE');
  }
  const used = new Map<string, number>(), evidence = new Set<string>();
  for (const { id, record: r, at, key } of byKind.receipt.values()) {
    const bad = (code: string): void => { issues.push(`${code}: receipt ${id}`); };
    const now = current.get(r.operation), approval = byKind.approval.get(r.approval)?.record;
    if (!now) { bad('OPERATION_UNKNOWN'); continue; }
    if (now.host ? r.toolPin !== null : r.toolPin === null) bad('TOOL_PIN_WRONG');
    // A client has no way to a host-only operation. It was refused before any request, or the boundary failed.
    if (r.outcome === (now.host && r.caller !== 'host' ? 'passed' : 'denied')) bad('CALLER_WRONG');
    if (r.outcome === 'passed' ? r.requests < 1 : r.outcome === 'denied' && r.requests > 0) bad('REQUESTS_WRONG');
    if (evidence.has(r.evidenceDigest)) bad('EVIDENCE_REUSED');
    evidence.add(r.evidenceDigest);
    if (!approval) { bad('APPROVAL_MISSING'); continue; }
    if (approval.operator !== key.holder || approval.scopeDigest !== r.scopeDigest || !approval.operations.some((o) => o.operation === r.operation && o.operationDigest === r.operationDigest)) bad('APPROVAL_SCOPE');
    if (isUtc(approval.notBefore) && isUtc(approval.notAfter) && (at < parseUtc(approval.notBefore) || at >= parseUtc(approval.notAfter))) bad('APPROVAL_TIME');
    used.set(r.approval, (used.get(r.approval) ?? 0) + r.requests);
  }
  for (const [id, n] of used) if (n > (byKind.approval.get(id)?.record.maxRequests ?? 0)) issues.push(`APPROVAL_REQUESTS: approval ${id}`);
  for (const kind of ['validation', 'withdrawal'] as const) for (const { id, record: v, at, key } of byKind[kind].values()) {
    const bad = (code: string): void => { issues.push(`${code}: ${kind} ${id}`); };
    const receipt = byKind.receipt.get(v.receipt);
    if (!receipt) { bad('RECEIPT_MISSING'); continue; }
    if (at < receipt.at) bad('BEFORE_RECEIPT');
    if (v.kind !== 'validation') continue;
    if (key.holder === receipt.key.holder || key.holder === byKind.approval.get(receipt.record.approval)?.key.holder) bad('NOT_INDEPENDENT');
    if (v.evidenceDigest !== receipt.record.evidenceDigest) bad('EVIDENCE_DIFFERS');
  }
  // Which of two receipts with the same evidence comes second depends on the order, so none is named.
  if (issues.length) throw new QualificationError(issues.map((i) => (i.startsWith('EVIDENCE_REUSED') ? 'EVIDENCE_REUSED: two receipts name the same evidence' : i)));

  if (end > nowMs) throw new QualificationError(['LEDGER_INVALID: asOf is in the future']);
  const pin = options.mode === 'live' ? trust.live : undefined;
  if (options.mode === 'live' && (pin || records.length > 0)) {
    if (!pin) throw new QualificationError(['LIVE_SNAPSHOT_UNAPPROVED: no reviewed ledger and connector revision are pinned']);
    if (pin.ledgerDigest !== ledgerDigest(ledger as Ledger)) throw new QualificationError(['LIVE_SNAPSHOT_CHANGED: the complete ledger does not match the reviewed pin']);
  }
  const maxAgeMs = trust.maxAgeDays * 24 * HOUR;
  const fresh = (at: number): boolean => nowMs - at <= maxAgeMs;
  const receipts = [...byKind.receipt.values()];
  const checksByReceipt = new Map<string, { rejected: boolean; approved: boolean }>();
  for (const { record, key } of byKind.validation.values()) {
    const state = checksByReceipt.get(record.receipt) ?? { rejected: false, approved: false };
    state.rejected ||= record.verdict === 'rejected';
    state.approved ||= record.verdict === 'accepted' && !key.revoked;
    checksByReceipt.set(record.receipt, state);
  }
  const withdrawn = new Set([...byKind.withdrawal.values()].map(({ record }) => record.receipt));
  type Seen = { r: Known<ReceiptRecord>; is: 'passed' | 'open' | 'failed' | 'rejected' | 'withdrawn' };
  /** What one receipt says now. Nothing that is added later can turn a bad one into a good one. */
  const judge = (r: Known<ReceiptRecord>): Seen['is'] => {
    const checks = checksByReceipt.get(r.id);
    if (r.record.outcome === 'failed') return 'failed';
    if (withdrawn.has(r.id) || r.key.revoked || byKind.approval.get(r.record.approval)?.key.revoked) return 'withdrawn';
    if (checks?.rejected) return 'rejected';
    return checks?.approved ? 'passed' : 'open';
  };
  const matches = (r: ReceiptRecord, c: CatalogueEntry): boolean => r.operationDigest === c.operationDigest && r.toolPin === c.toolPin && r.interfaceVersion === INTERFACE_VERSION && (!pin || r.connectorCommit === pin.connectorCommit);
  type Verdict = { state: State; seen: Known<ReceiptRecord> | null };
  /** One operation through one caller. A pass counts only when it is newer than everything that speaks against it. */
  const reduce = (all: Known<ReceiptRecord>[], c: CatalogueEntry): Verdict => {
    const latest = (list: Seen[]): Seen | undefined => list.reduce<Seen | undefined>((a, b) => (!a || b.r.at > a.r.at || (b.r.at === a.r.at && b.r.id < a.r.id) ? b : a), undefined);
    const now = all.filter(({ record }) => matches(record, c)).map((r): Seen => ({ r, is: judge(r) }));
    if (!now.length) { const old = latest(all.map((r) => ({ r, is: 'open' }))); return { state: old ? 'outdated' : 'none', seen: old?.r ?? null }; }
    const pass = latest(now.filter((s) => s.is === 'passed')), against = latest(now.filter((s) => s.is !== 'passed' && s.is !== 'open'));
    if (against && (!pass || pass.r.at <= against.r.at)) {
      const same = now.filter((s) => s.r.at === against.r.at && s.is !== 'open');
      const state = new Set(same.map((s) => s.is)).size > 1 ? 'conflict' : against.is as State;
      return { state, seen: against.r };
    }
    const open = latest(now.filter((s) => s.is === 'open'));
    if (!pass || (open && open.r.at >= pass.r.at)) return { state: 'unvalidated', seen: open?.r ?? null };
    return { state: fresh(pass.r.at) ? 'qualified' : 'expired', seen: pass.r };
  };
  // What speaks against an operation through one client is not outweighed by a pass through another.
  const WORST: readonly State[] = ['conflict', 'failed', 'rejected', 'withdrawn', 'unvalidated', 'qualified', 'expired', 'outdated', 'none'];
  const rows = catalogue.map((c): Row => {
    const mine = receipts.filter((r) => r.record.operation === c.operation), read = mine.filter((r) => r.record.outcome !== 'denied');
    const callers = (['host', ...CLIENTS] as const).map((caller) => ({ caller, ...reduce(read.filter((r) => r.record.caller === caller), c) })).filter((v) => v.state !== 'none');
    const top = callers.reduce<(Verdict & { caller: Caller }) | null>((a, b) => (!a || WORST.indexOf(b.state) < WORST.indexOf(a.state) || (b.state === a.state && (b.seen?.at ?? 0) > (a.seen?.at ?? 0)) ? b : a), null);
    const denied = mine.filter((r) => r.record.outcome === 'denied' && matches(r.record, c) && fresh(r.at) && judge(r) === 'passed' && !read.some((f) => f.record.caller === r.record.caller && matches(f.record, c) && f.at >= r.at)).map((r) => r.record.caller);
    return {
      ...c, state: top?.state ?? 'none', observedAt: top?.seen?.record.at ?? null, connectorCommit: top?.seen?.record.connectorCommit ?? null, reference: top?.seen?.record.reference ?? null,
      callers: Object.fromEntries(callers.map((v) => [v.caller, v.state])), denied: (['host', ...CLIENTS] as const).filter((x) => denied.includes(x)),
    };
  });
  const count = (list: Row[]) => { const qualified = list.filter((r) => r.state === 'qualified').length, failed = list.filter((r) => r.state === 'failed').length; return { total: list.length, qualified, failed, open: list.length - qualified - failed }; };
  return { interfaceVersion: INTERFACE_VERSION, asOf, observations: receipts.length, rows, counts: { all: count(rows), client: count(rows.filter((r) => !r.host)), host: count(rows.filter((r) => r.host)) } };
}

/** The words for a state, the same on every page. */
export function stateText(r: Row): string {
  const on = r.observedAt?.slice(0, 10);
  const words: Record<State, string> = {
    none: 'not qualified', qualified: `passed on ${on}`, failed: `failed on ${on}`, rejected: `not qualified: evidence of ${on} rejected`, withdrawn: `not qualified: evidence of ${on} withdrawn`,
    conflict: `not qualified: contradicting evidence of ${on}`, expired: `not qualified: evidence of ${on} is too old`, unvalidated: 'not qualified: no independent validation', outdated: 'not qualified: the operation or version has changed',
  };
  return words[r.state];
}
