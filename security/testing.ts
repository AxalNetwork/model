/**
 * Synthetic identities and a complete engine for tests in any module. Keys are derived from public
 * labels, so they protect nothing and are the same in every run. Never use this outside tests.
 */
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { deriveId, digestOf, ManualClock, nowUtc, openDatabase, seal, toUtc, type Clock, type Database, type Decision, type Draft, type Link } from '#shared';
import {
  attest, keySigner, loadPolicy, parseDirectory, PolicyEngine, requestId, withDigest,
  type Attestation, type AuthorizationRequest, type BudgetPort, type CapabilityGrant, type DataClass, type FencePort, type GrantBundle, type Policy, type Purpose, type Resource, type Revocation, type RevocationTarget, type Role, type SignedRequest, type Signer,
} from './index.ts';

export const PROJECT = 'studioos-engineering';
export const REPOSITORY = 'AxalNetwork/StudioOS';
export const SOURCE_SHA = '3623f3b15ad60125d276023c5792a72af5f82527';
export const POLICY = 'policy-2026.12.1';
export const START = '2026-12-24T12:00:00.000Z';
export const TASK_ID = deriveId('task', 'fixture');
export const HOUR = 3_600_000;

/** Every synthetic principal: id, roles and controller. */
export const PRINCIPALS = {
  'human:approver-1': [['approve'], 'owner'],
  'human:approver-2': [['approve'], 'second-owner'],
  'human:observer-1': [['read'], 'observer'],
  'agent:coordinator-1': [['coordinate'], 'engineering'],
  'agent:reader-1': [['read'], 'engineering'],
  'agent:writer-1': [['write'], 'engineering'],
  'agent:writer-2': [['write'], 'engineering'],
  'agent:reviewer-1': [['review'], 'independent'],
  'agent:reviewer-same-controller': [['review'], 'engineering'],
  'tool:test-runner': [['test'], 'verification'],
  'system:publisher-1': [['publish'], 'publication'],
  'policy:kernel': [['audit'], 'kernel'],
} as const satisfies Record<string, readonly [readonly Role[], string]>;
export type SyntheticPrincipal = keyof typeof PRINCIPALS;

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
export const syntheticKey = (label: string): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, createHash('sha256').update(`axal synthetic key: ${label}`).digest()]), format: 'der', type: 'pkcs8' });
const publicKeyOf = (key: KeyObject): string => String(createPublicKey(key).export({ format: 'jwk' })['x']);
export const keyIdOf = (principalId: string): string => deriveId('key', principalId);
export const signerOf = (principalId: string): Signer => keySigner(principalId, keyIdOf(principalId), syntheticKey(principalId));

export const directoryDocument = () => ({
  schemaVersion: '1.0.0', kind: 'PrincipalDirectory', project: PROJECT,
  principals: Object.entries(PRINCIPALS).map(([id, [roles, controller]]) => ({
    id, active: true, roles: [...roles], controller, keys: [{ id: keyIdOf(id), publicKey: publicKeyOf(syntheticKey(id)), notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2028-01-01T00:00:00.000Z' }],
  })),
});

/** A ledger with one shared allowance. Reserving the same key twice is one reservation. */
export class SyntheticBudget implements BudgetPort {
  remainingMicros: number;
  broken = false;
  readonly reserved = new Map<string, number>();
  readonly settled = new Map<string, number | null>();
  constructor(remainingMicros = 1_000_000) { this.remainingMicros = remainingMicros; }
  reserve(r: { key: string; taskId: string; currency: string; micros: number }): { ok: true } | { ok: false; code: string } {
    if (this.broken) throw new Error('the ledger is down');
    if (this.reserved.has(r.key)) return { ok: true };
    if (r.micros > this.remainingMicros || this.remainingMicros === 0) return { ok: false, code: 'BUDGET_EXHAUSTED' };
    this.remainingMicros -= r.micros;
    this.reserved.set(r.key, r.micros);
    return { ok: true };
  }
  settle(key: string, billedMicros: number | null): void {
    if (this.settled.has(key)) return;
    this.settled.set(key, billedMicros);
    if (billedMicros !== null) this.remainingMicros += (this.reserved.get(key) ?? 0) - billedMicros;
  }
}
/** One current fence per task. */
export class SyntheticFence implements FencePort {
  current: { taskId: string; actorId: string; fence: number } | null = { taskId: TASK_ID, actorId: 'agent:writer-1', fence: 1 };
  refusal(use: { taskId: string; actorId: string; fence: number }): string | null {
    const c = this.current;
    return c && c.taskId === use.taskId && c.actorId === use.actorId && c.fence === use.fence ? null : 'STALE_FENCE';
  }
}

export type WorldOptions = { db?: Database; clock?: ManualClock; policy?: Policy; classify?: (resource: Resource) => DataClass | null; directory?: unknown };
/** A path is public source unless it is under `sealed/`; every other resource type has one synthetic class. */
export const classify = (r: Resource): DataClass | null => {
  if (r.type === 'path' || r.type === 'snapshot' || r.type === 'graph') return r.id.startsWith('unknown/') ? null : r.id.startsWith('sealed/') ? 'sealed_evaluation' : 'public_source';
  if (r.type === 'evaluation') return 'sealed_evaluation';
  if (r.type === 'research') return 'research_restricted';
  if (r.type === 'artifact' || r.type === 'command') return 'task_state';
  return 'public_source';
};

export class World {
  readonly clock: ManualClock;
  readonly db: Database;
  readonly budget = new SyntheticBudget();
  readonly fence = new SyntheticFence();
  readonly policy: Policy;
  readonly engine: PolicyEngine;
  #sequence = 0;

  constructor(options: WorldOptions = {}) {
    this.clock = options.clock ?? new ManualClock(START);
    this.db = options.db ?? openDatabase(':memory:', { clock: this.clock });
    this.policy = options.policy ?? loadPolicy();
    this.engine = new PolicyEngine({ db: this.db, clock: this.clock, policy: this.policy, directory: parseDirectory(options.directory ?? directoryDocument()), signer: signerOf('policy:kernel'), classify: options.classify ?? classify, fence: this.fence, budget: this.budget });
  }
  now(offsetMs = 0): string { return toUtc(this.clock.nowMs() + offsetMs); }

  sign(principalId: string, purpose: Purpose, digest: string, clock: Clock = this.clock): Attestation { return attest(signerOf(principalId), { purpose, project: PROJECT, digest }, clock); }

  grant(granteeId: string, over: Partial<CapabilityGrant> & Pick<CapabilityGrant, 'capabilities' | 'resources' | 'dataClasses'>): CapabilityGrant {
    const { digest: _digest, ...body } = over;
    return withDigest({
      schemaVersion: '1.0.0', kind: 'CapabilityGrant', id: deriveId('art', 'grant', granteeId, ++this.#sequence), project: PROJECT, repository: REPOSITORY, sourceSha: SOURCE_SHA, taskId: TASK_ID, policyVersion: POLICY, granteeId,
      maxUses: 100, createdAt: this.now(), notBefore: this.now(), expiresAt: this.now(24 * HOUR), ...body,
    }) as CapabilityGrant;
  }

  /** A signed decision on any subject. */
  decide(subject: { kind: Link['kind']; id: string; digest: string }, over: Partial<Draft<'Decision'>> = {}, by = 'human:approver-1'): { decision: Decision; attestation: Attestation } {
    const decision = seal<'Decision'>({
      kind: 'Decision', id: deriveId('dec', subject.digest, by, ++this.#sequence), project: PROJECT, taskId: TASK_ID, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: this.now(), actor: { type: 'human', id: by, profile: null }, links: [],
      decisionType: 'tool_grant', subject: { rel: 'subject', ...subject }, requestedBy: 'agent:coordinator-1', outcome: 'approved', reasons: [{ code: 'WITHIN_SCOPE', message: 'Synthetic approval.' }], actions: ['grant.issue'], expiresAt: this.now(24 * HOUR), ...over,
    });
    return { decision, attestation: this.sign(by, 'decision', decision.digest) };
  }
  bundle(grant: CapabilityGrant, by = 'human:approver-1', over: Partial<Draft<'Decision'>> = {}): GrantBundle {
    return { grant, ...this.decide({ kind: 'Artifact', id: grant.id, digest: grant.digest }, { taskId: grant.taskId, sourceSha: grant.sourceSha, policyVersion: grant.policyVersion, ...over }, by) };
  }
  /** Issues a grant and fails the test if the engine refuses it. */
  issue(granteeId: string, over: Partial<CapabilityGrant> & Pick<CapabilityGrant, 'capabilities' | 'resources' | 'dataClasses'>): GrantBundle {
    const bundle = this.bundle(this.grant(granteeId, over));
    const admitted = this.engine.admitGrant(bundle);
    if (!admitted.ok) throw new Error(`the synthetic grant was refused: ${admitted.code}`);
    return bundle;
  }

  request(grant: CapabilityGrant, capability: string, resource: AuthorizationRequest['resource'], over: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
    return {
      schemaVersion: '1.0.0', kind: 'AuthorizationRequest', id: requestId('synthetic', ++this.#sequence), project: PROJECT, repository: REPOSITORY, sourceSha: grant.sourceSha, taskId: grant.taskId, policyVersion: POLICY,
      principalId: grant.granteeId, capability, resource, grantId: grant.id, approval: null, fence: null, cost: null, issuedAt: nowUtc(this.clock), ...over,
    };
  }
  signRequest(request: AuthorizationRequest, by: string = request.principalId): SignedRequest { return { request, proof: this.sign(by, 'request', digestOf(request)) }; }
  signed(grant: CapabilityGrant, capability: string, resource: AuthorizationRequest['resource'], over: Partial<AuthorizationRequest> = {}): SignedRequest { return this.signRequest(this.request(grant, capability, resource, over)); }

  revocation(target: RevocationTarget, by = 'human:approver-1', reason = 'WITHDRAWN'): { revocation: Revocation; attestation: Attestation } {
    const revocation = withDigest({ schemaVersion: '1.0.0', kind: 'Revocation', id: deriveId('art', 'revocation', ++this.#sequence), project: PROJECT, target, reason, actorId: by, createdAt: this.now() }) as Revocation;
    return { revocation, attestation: this.sign(by, 'revocation', revocation.digest) };
  }
  revoke(target: RevocationTarget, by = 'human:approver-1') { const r = this.revocation(target, by); return this.engine.revoke(r.revocation, r.attestation); }
}
