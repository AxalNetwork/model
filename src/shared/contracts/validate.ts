import { canonicalize, digestOf, type Sha256Digest } from '../canonical.ts';
import { isUtc } from '../clock.ts';
import { AxalError, type FoundationCode, type Issue } from '../errors.ts';
import { scanValue } from '../public-data.ts';
import { CONTRACT_KINDS, SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSIONS, schemaIssues } from './schema.ts';
import type { ContractKind, ContractRecord, Decision, Link, RecordByKind } from './types.generated.ts';

export const MAX_RECORD_BYTES = 256 * 1024;
export type Validation<T> = { ok: true; record: T } | { ok: false; issues: Issue<FoundationCode>[] };
export type Expected<K extends ContractKind = ContractKind> = { project: string; kind?: K };

type Distribute<T> = T extends ContractRecord ? Omit<T, 'digest' | 'schemaVersion'> : never;
export type Draft<K extends ContractKind = ContractKind> = Distribute<RecordByKind[K]>;

const TIME_FIELDS = ['createdAt', 'deadline', 'observedAt', 'expiresAt', 'startedAt', 'finishedAt'] as const;
const fail = (code: FoundationCode, message: string, path = ''): { ok: false; issues: Issue<FoundationCode>[] } => ({ ok: false, issues: [{ code, message, path }] });

/** The digest covers every field except `digest` itself. */
export function recordDigest(record: object): Sha256Digest {
  const { digest: _digest, ...body } = record as { digest?: unknown };
  return digestOf(body);
}

/** Adds the schema version and digest, then validates. Throws if the result is not a valid record. */
export function seal<K extends ContractKind>(draft: Draft<K>): RecordByKind[K] {
  const body = { schemaVersion: SCHEMA_VERSION, ...(draft as object) };
  const result = validateRecord({ ...body, digest: recordDigest(body) }, { project: (draft as { project: string }).project });
  if (!result.ok) throw new AxalError(result.issues[0]?.code ?? 'SCHEMA_INVALID', `cannot seal: ${describe(result.issues)}`, { issues: result.issues });
  return result.record as RecordByKind[K];
}

export const describe = (issues: readonly Issue[]): string => issues.map((i) => `${i.code}${i.path ? ` ${i.path}` : ''}: ${i.message}`).join('; ');

/**
 * Validates an untrusted value. `expected.project` is required, so no caller can forget scope.
 * A valid record is well formed and untampered. It is not authenticated and grants nothing.
 */
export function validateRecord<K extends ContractKind = ContractKind>(value: unknown, expected: Expected<K>): Validation<RecordByKind[K]> {
  let text: string;
  try { text = canonicalize(value); } catch (e) { return fail('NOT_CANONICAL', e instanceof Error ? e.message : 'not canonical'); }
  if (Buffer.byteLength(text) > MAX_RECORD_BYTES) return fail('RECORD_TOO_LARGE', `record exceeds ${MAX_RECORD_BYTES} bytes`);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return fail('SCHEMA_INVALID', 'expected an object');
  const input = value as Record<string, unknown>;
  const kind = CONTRACT_KINDS.find((k) => k === input['kind']);
  if (!kind) return fail('UNKNOWN_KIND', 'unknown record kind', '/kind');
  if (expected.kind && kind !== expected.kind) return fail('UNKNOWN_KIND', `expected a ${expected.kind}, got a ${kind}`, '/kind');
  if (typeof input['schemaVersion'] !== 'string' || !SUPPORTED_SCHEMA_VERSIONS.includes(input['schemaVersion'])) return fail('UNSUPPORTED_SCHEMA_VERSION', `supported: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}`, '/schemaVersion');
  const leaks = scanValue(value);
  if (leaks.length) return { ok: false, issues: leaks };
  const structural = schemaIssues(kind, value);
  if (structural.length) return { ok: false, issues: structural };
  const record = value as ContractRecord;
  if (record.project !== expected.project) return fail('PROJECT_MISMATCH', 'record belongs to another project', '/project');
  if (record.digest !== recordDigest(record)) return fail('DIGEST_MISMATCH', 'content does not match its digest', '/digest');
  const semantic = semanticIssues(record);
  return semantic.length ? { ok: false, issues: semantic } : { ok: true, record: record as RecordByKind[K] };
}

/** Parses JSON text from an untrusted source, then validates it. The size limit applies before parsing. */
export function parseRecord<K extends ContractKind = ContractKind>(text: string, expected: Expected<K>): Validation<RecordByKind[K]> {
  if (Buffer.byteLength(text) > MAX_RECORD_BYTES * 2) return fail('RECORD_TOO_LARGE', 'input text is too large');
  let value: unknown;
  try { value = JSON.parse(text); } catch { return fail('INVALID_JSON', 'input is not JSON'); }
  return validateRecord(value, expected);
}

export function assertRecord<K extends ContractKind = ContractKind>(value: unknown, expected: Expected<K>): RecordByKind[K] {
  const result = validateRecord(value, expected);
  if (!result.ok) throw new AxalError(result.issues[0]?.code ?? 'SCHEMA_INVALID', describe(result.issues), { issues: result.issues });
  return result.record;
}

export const linkTo = (rel: Link['rel'], record: Pick<ContractRecord, 'kind' | 'id' | 'digest'>): Link => ({ rel, kind: record.kind, id: record.id, digest: record.digest });

/** Rules that JSON Schema cannot express. */
function semanticIssues(record: ContractRecord): Issue<FoundationCode>[] {
  const issues: Issue<FoundationCode>[] = [];
  const must = (ok: boolean, path: string, message: string): void => { if (!ok) issues.push({ code: 'SEMANTIC_INVALID', message, path }); };
  const fields = record as unknown as Record<string, unknown>;
  for (const name of TIME_FIELDS) {
    const at = fields[name];
    if (typeof at === 'string') must(isUtc(at), `/${name}`, 'not a real UTC time');
  }
  must(record.actor.id.startsWith(`${record.actor.type}:`), '/actor/id', 'actor id prefix must equal its type');
  must(record.links.every((l) => l.id !== record.id), '/links', 'a record cannot cite itself');
  // Fixed-width UTC strings compare in time order.
  switch (record.kind) {
    case 'Task':
      must(record.id === record.taskId, '/taskId', 'a Task id and taskId must be equal');
      must(!record.dependsOn.includes(record.id), '/dependsOn', 'a task cannot depend on itself');
      must(record.parentTaskId !== record.id, '/parentTaskId', 'a task cannot be its own parent');
      must(record.deadline > record.createdAt, '/deadline', 'deadline must be after creation');
      break;
    case 'SourceRef':
      must((record.startLine === null) === (record.endLine === null), '/endLine', 'give both lines or neither');
      must(record.startLine === null || record.endLine === null || record.startLine <= record.endLine, '/endLine', 'endLine is before startLine');
      must(record.observedAt <= record.createdAt, '/observedAt', 'observed after the record was created');
      break;
    case 'Decision':
      must(record.subject.rel === 'subject', '/subject/rel', 'must be subject');
      must(record.outcome !== 'approved' || record.actor.id !== record.requestedBy, '/requestedBy', 'a requester cannot approve their own request');
      must(record.expiresAt === null || record.expiresAt > record.createdAt, '/expiresAt', 'expiry must be after creation');
      break;
    case 'OperationReceipt': {
      const { cost, authorization } = record;
      must(record.finishedAt === null || record.finishedAt >= record.startedAt, '/finishedAt', 'finished before it started');
      must(authorization === null || (authorization.rel === 'authorized_by' && authorization.kind === 'Decision'), '/authorization', 'must be an authorized_by link to a Decision');
      must(cost.state !== 'settled' || cost.billedMicros !== null, '/cost/billedMicros', 'a settled cost needs its amount');
      must((cost.state !== 'reserved' && cost.state !== 'unresolved') || cost.billedMicros === null, '/cost/billedMicros', 'an unsettled amount must be null');
      must(cost.state !== 'released' || cost.billedMicros === 0, '/cost/billedMicros', 'a released reservation bills zero');
      must(cost.state !== 'not_applicable' || (cost.reservedMicros === 0 && cost.billedMicros === null), '/cost', 'a cost that does not apply reserves nothing and bills null');
      break;
    }
    case 'Review':
      must(record.subject.rel === 'subject', '/subject/rel', 'must be subject');
      must(record.actor.id !== record.authorId, '/authorId', 'an author cannot review their own work');
      must(record.checks.every((c) => c.receipt === null || (c.receipt.rel === 'receipt' && c.receipt.kind === 'OperationReceipt')), '/checks', 'a check cites an OperationReceipt');
      break;
    case 'Claim':
      break;
  }
  return issues;
}

export type Refusal = 'NOT_APPROVED' | 'EXPIRED' | 'SUBJECT_CHANGED' | 'ACTION_NOT_GRANTED' | 'POLICY_CHANGED' | 'SCOPE_MISMATCH' | 'NOT_YET_VALID';

/**
 * Whether a validated Decision covers one action on one exact subject now. Returns null when it does.
 * This checks the record only. The caller must also check revocation and that the decider is who it claims.
 */
export function decisionRefusal(decision: Decision, use: { subject: Pick<ContractRecord, 'id' | 'digest' | 'project'>; action: string; policyVersion: string; now: string }): Refusal | null {
  if (decision.outcome !== 'approved' || decision.expiresAt === null) return 'NOT_APPROVED';
  if (decision.project !== use.subject.project || decision.subject.id !== use.subject.id) return 'SCOPE_MISMATCH';
  if (decision.subject.digest !== use.subject.digest) return 'SUBJECT_CHANGED';
  if (decision.policyVersion !== use.policyVersion) return 'POLICY_CHANGED';
  if (use.now < decision.createdAt) return 'NOT_YET_VALID';
  if (use.now >= decision.expiresAt) return 'EXPIRED';
  return decision.actions.includes(use.action) ? null : 'ACTION_NOT_GRANTED';
}

