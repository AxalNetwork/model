import { readFileSync } from 'node:fs';
import {
  AxalError, compileSchema, decisionRefusal, deriveId, digestOf, isUtc, nowUtc, scanValue, SCHEMA_VERSION, validateRecord,
  type Clock, type Decision, type OperationReceipt, type TaskState,
} from '#shared';

type Sealed<K extends string> = { schemaVersion: string; kind: K; project: string; digest: string };
export type ReceiptPointer = { id: string; digest: string };
export type Envelope = Sealed<'CoordinationEnvelope'> & { id: string; taskId: string; revision: number; state: TaskState; approvalDigest: string | null; expiresAt: string; receipt: ReceiptPointer | null };
export type ArtifactReceipt = Sealed<'ArtifactReceipt'> & {
  id: string; taskId: string; receiptDigest: string; operation: string; status: OperationReceipt['status']; effect: OperationReceipt['effect'];
  startedAt: string; finishedAt: string | null; inputDigest: string; outputDigest: string | null; errorCode: string | null; cost: OperationReceipt['cost'];
};
export type EvidenceMetadata = Sealed<'EvidenceMetadata'> & { objectKey: string; contentDigest: string; bytes: number; mediaType: 'application/json'; contentKind: 'ArtifactReceipt'; createdAt: string; retainUntil: string; state: 'writing' | 'stored' | 'delete_pending' | 'deleted' | 'quarantined'; revokedAt: string | null };
export type ObjectCreate = Sealed<'ObjectCreate'> & { objectKey: string; contentDigest: string; bytes: number; ifNoneMatch: '*'; retainUntil: string };
export type OutboxEvent = Sealed<'OutboxEvent'> & { messageId: string; envelopeDigest: string; state: 'pending' | 'sent' | 'blocked' | 'withdrawn'; attempts: number; nextAttemptAt: string; lastCode: string | null };
export type ReplayRequest = Sealed<'ReplayRequest'> & { id: string; messageIds: string[]; reasonCode: string; expiresAt: string };
export type SignedIntake = Sealed<'SignedIntake'> & { keyId: string; nonce: string; issuedAt: string; bodyDigest: string; signature: string };
export type RemoteConfig = Sealed<'RemoteConfig'> & { id: string; services: ('queue' | 'objects')[]; maxMessagesPerRun: number; retentionDays: number };
export type MessageByKind = {
  CoordinationEnvelope: Envelope; ArtifactReceipt: ArtifactReceipt; EvidenceMetadata: EvidenceMetadata; ObjectCreate: ObjectCreate;
  OutboxEvent: OutboxEvent; ReplayRequest: ReplayRequest; SignedIntake: SignedIntake; RemoteConfig: RemoteConfig;
};
export type MessageKind = keyof MessageByKind;
export const MESSAGE_FILES: Readonly<Record<MessageKind, string>> = {
  CoordinationEnvelope: 'envelope', ArtifactReceipt: 'artifact-receipt', EvidenceMetadata: 'evidence-metadata', ObjectCreate: 'object-create',
  OutboxEvent: 'outbox-event', ReplayRequest: 'replay-request', SignedIntake: 'signed-intake', RemoteConfig: 'remote-config',
};
export const readMessageSchema = (kind: MessageKind): object => JSON.parse(readFileSync(new URL(`../../contracts/coordination/${MESSAGE_FILES[kind]}.schema.json`, import.meta.url), 'utf8')) as object;
const validators = Object.fromEntries((Object.keys(MESSAGE_FILES) as MessageKind[]).map((kind) => [kind, compileSchema(readMessageSchema(kind))])) as Record<MessageKind, ReturnType<typeof compileSchema>>;

const unsealed = (value: object): object => Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'digest'));

/**
 * Throws unless the value is a well-formed, unchanged message of this kind and project.
 *
 * Every string is scanned for secrets. About one real signature in 100,000 has the form of a key by chance
 * (`sk-` and 24 more characters). `isGenuine` settles that case: it must verify the signature. Without it, or
 * when it says no, such a signature is refused like any other text. It never excuses another field.
 */
export function assertMessage<K extends MessageKind>(kind: K, value: unknown, project: string, isGenuine?: (message: MessageByKind[K]) => boolean): MessageByKind[K] {
  const issues = validators[kind](value);
  if (issues.length) throw new AxalError('SCHEMA_INVALID', `not a valid ${kind}`, { issues });
  const message = value as MessageByKind[K];
  const leak = scanValue(message).find((issue) => issue.path !== '/signature' || isGenuine?.(message) !== true);
  if (leak) throw new AxalError(leak.code, leak.message);
  for (const [key, item] of Object.entries(message)) if (key.endsWith('At') || key === 'retainUntil') if (typeof item === 'string' && !isUtc(item)) throw new AxalError('SEMANTIC_INVALID', `${key} is not a real time`);
  if (message.project !== project) throw new AxalError('PROJECT_MISMATCH', 'the message belongs to another project');
  if (message.digest !== digestOf(unsealed(message))) throw new AxalError('DIGEST_MISMATCH', 'the message changed after it was sealed');
  return message;
}

export function sealMessage<K extends MessageKind>(kind: K, body: Omit<MessageByKind[K], 'schemaVersion' | 'kind' | 'digest'>): MessageByKind[K] {
  const draft = { schemaVersion: SCHEMA_VERSION, kind, ...body };
  return assertMessage(kind, { ...draft, digest: digestOf(draft) }, body.project);
}

/** One id for each revision of a task, so a second message for the same revision is a duplicate or a conflict. */
export const envelopeId = (project: string, taskId: string, revision: number): string => deriveId('art', 'envelope', project, taskId, revision);

/** `salt` stays on this machine. Without it, a remote reader cannot match an alias to a local task. */
export function opaqueTaskId(salt: string, taskId: string): string {
  if (salt.length < 32) throw new AxalError('SALT_TOO_SHORT', 'the alias salt needs at least 32 characters');
  return deriveId('task', 'alias', salt, taskId);
}

/** Copies named fields only. Error messages, paths, actors and links never leave. */
export const publishReceipt = (receipt: OperationReceipt, taskId: string): ArtifactReceipt => sealMessage('ArtifactReceipt', {
  project: receipt.project, id: deriveId('art', 'receipt', taskId, receipt.digest), taskId, receiptDigest: receipt.digest,
  operation: receipt.operation, status: receipt.status, effect: receipt.effect, startedAt: receipt.startedAt, finishedAt: receipt.finishedAt,
  inputDigest: receipt.inputDigest, outputDigest: receipt.outputDigest, errorCode: receipt.error?.code ?? null, cost: receipt.cost,
});

/** Who may decide, and whether this exact decision is signed and not revoked. Owned by #4; the planner's Authority has the same shape. */
export type Deciders = { mayDecide(actorId: string, action: string): boolean; isAuthentic(decision: Decision): boolean };
export type Rules = { clock: Clock; policyVersion: string; deciders: Deciders };

/** Null when this decision covers the action on the subject now. Anything that fails counts as a refusal. */
export function refusalOf(rules: Rules, decision: Decision, subject: { id: string; digest: string; project: string }, action: string): string | null {
  const valid = validateRecord(decision, { project: subject.project, kind: 'Decision' });
  if (!valid.ok) return 'DECISION_INVALID';
  const refusal = decisionRefusal(decision, { subject, action, policyVersion: rules.policyVersion, now: nowUtc(rules.clock) });
  if (refusal) return refusal;
  try {
    if (rules.deciders.mayDecide(decision.actor.id, action) !== true) return 'NOT_ALLOWED';
    return rules.deciders.isAuthentic(decision) === true ? null : 'NOT_AUTHENTIC';
  } catch { return 'AUTHORITY_UNAVAILABLE'; }
}
