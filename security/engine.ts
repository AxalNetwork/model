import {
  AxalError, canonicalize, decisionRefusal, deriveId, digestOf, isUtc, nowUtc, parseUtc, toUtc, validateRecord,
  type Clock, type Database, type Decision, type Migration, type Refusal,
} from '#shared';
import { AuditLog, type SignedEntry } from './audit.ts';
import type { Capability, Policy } from './policy.ts';
import { attestationRefusal, typeOf, type Directory, type Signer } from './principals.ts';
import { bodyDigest, grantIssues, requestIssues, revocationIssues } from './schemas.ts';
import type { Attestation, AuthorizationRequest, CapabilityGrant, DataClass, Denial, GrantBundle, Purpose, Resource, Revocation, RevocationTarget } from './types.ts';

/** The engineering ledger, owned by #12. The same shape as the planner's port, so one ledger serves both. */
export interface BudgetPort {
  reserve(request: { key: string; taskId: string; currency: string; micros: number }): { ok: true } | { ok: false; code: string };
  /** `null` means that the charge is unknown and needs reconciliation. */
  settle(key: string, billedMicros: number | null): void;
}
/** Whether this principal holds the current write lease of the task. Null means yes. The planner's `writeRefusal` fits. */
export interface FencePort { refusal(use: { taskId: string; actorId: string; fence: number; resource: Resource }): string | null }

export type EngineOptions = {
  db: Database; clock: Clock; policy: Policy; directory: Directory;
  /** Key of the policy kernel. It signs every audit entry. */
  signer: Signer;
  /** What a resource really holds, from its owner. Null means unknown, and unknown is denied. The requester's own label is never trusted. */
  classify(resource: Resource): DataClass | null;
  fence: FencePort;
  budget: BudgetPort;
};
export type Verdict =
  | { allowed: true; receipt: SignedEntry; request: AuthorizationRequest; decision: Decision; budgetKey: string | null }
  | { allowed: false; code: Denial; receipt: SignedEntry };
export type Admission = { ok: true; receipt: SignedEntry } | { ok: false; code: string; receipt: SignedEntry };

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'authority', sql: `
  CREATE TABLE security_grants (id TEXT PRIMARY KEY, digest TEXT NOT NULL, bundle TEXT NOT NULL) STRICT;
  CREATE TABLE security_decisions (id TEXT PRIMARY KEY, digest TEXT NOT NULL, bundle TEXT NOT NULL) STRICT;
  CREATE TABLE security_revocations (sequence INTEGER PRIMARY KEY, target_type TEXT NOT NULL, target_id TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL) STRICT;
  CREATE INDEX security_revocations_target ON security_revocations (target_type, target_id);
  CREATE TABLE security_requests (id TEXT PRIMARY KEY, digest TEXT NOT NULL, grant_id TEXT, allowed INTEGER NOT NULL, receipt_digest TEXT, body TEXT) STRICT;
  CREATE INDEX security_requests_grant ON security_requests (grant_id, allowed);
  ${['grants', 'decisions', 'revocations', 'requests'].map((t) => `
  CREATE TRIGGER security_${t}_no_update BEFORE UPDATE ON security_${t} BEGIN SELECT RAISE(ABORT, 'authority records are append-only'); END;
  CREATE TRIGGER security_${t}_no_delete BEFORE DELETE ON security_${t} BEGIN SELECT RAISE(ABORT, 'authority records are append-only'); END;`).join('')}
` }, { id: 2, name: 'the signature of each request', sql: 'ALTER TABLE security_requests ADD COLUMN proof TEXT;' }];

class Deny extends Error {
  readonly code: Denial;
  constructor(code: Denial) { super(code); this.code = code; }
}
const deny = (code: Denial): never => { throw new Deny(code); };

/** A path grant that ends in a slash covers its subtree. Everything else matches exactly. */
export const covers = (grant: Resource, use: Resource): boolean =>
  grant.type === use.type && (grant.type === 'path' && grant.id.endsWith('/') ? use.id.startsWith(grant.id) && use.id.length > grant.id.length : grant.id === use.id);

/** Repository paths follow the shared rule: relative, no dot segments, no backslash. */
export const isSafePath = (path: string): boolean =>
  path.length > 0 && path.length <= 1024 && !/^(?:\/|[a-z]:)/i.test(path) && !/[\\\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(path) &&
  !path.replace(/\/$/, '').split('/').some((s) => s === '' || s === '.' || s === '..');

const approvalCode: Record<Refusal, Denial> = {
  NOT_APPROVED: 'APPROVAL_REQUIRED', EXPIRED: 'APPROVAL_EXPIRED', SUBJECT_CHANGED: 'APPROVAL_STALE', ACTION_NOT_GRANTED: 'APPROVAL_REQUIRED',
  POLICY_CHANGED: 'APPROVAL_STALE', SCOPE_MISMATCH: 'APPROVAL_STALE', NOT_YET_VALID: 'APPROVAL_FORGED',
};

/**
 * Decides one use of one capability, at the moment of use. Nothing is allowed unless every check
 * passes, and an error in any check is a denial. It performs no effect itself: call `authorize`, then
 * act in the same turn, and call `recheck` before each later step of a long operation.
 */
export class PolicyEngine {
  readonly #o: EngineOptions;
  readonly #db: Database;
  readonly audit: AuditLog;

  constructor(options: EngineOptions) {
    this.#o = options;
    this.#db = options.db;
    this.audit = new AuditLog({ db: options.db, clock: options.clock, signer: options.signer, project: options.directory.project });
    this.#db.migrate('security_authority', MIGRATIONS);
  }
  get policy(): Policy { return this.#o.policy; }
  get directory(): Directory { return this.#o.directory; }
  get project(): string { return this.#o.directory.project; }
  get kernelId(): string { return this.#o.signer.principalId; }
  get budget(): BudgetPort { return this.#o.budget; }

  /** Decides and records one use. A request id works once, whatever the answer was. */
  authorize(signed: { request: unknown; proof: unknown }): Verdict {
    return this.#db.transaction(() => {
      let request: AuthorizationRequest | null = null;
      let code: Denial;
      try {
        request = this.#parse(signed.request);
        const digest = digestOf(request);
        this.#authenticate(request, signed.proof, digest);
        if (this.#db.get('SELECT id FROM security_requests WHERE id = ?', [request.id])) deny('REQUEST_REPLAYED');
        const { capability, grant, decision } = this.#evaluate(request);
        if (Number(this.#db.get('SELECT count(*) AS n FROM security_requests WHERE grant_id = ? AND allowed = 1', [grant.id])?.['n']) >= grant.maxUses) deny('GRANT_EXHAUSTED');
        const use = request;
        const budgetKey = this.#reserve(use, capability);
        try {
          // A nested transaction, so a failure cannot leave an allow in the log next to the denial.
          return this.#db.transaction(() => {
            const receipt = this.audit.append('authorization', { ...this.#describe(use, digest), verdict: 'allow', code: null, decision: { id: decision.id, digest: decision.digest } });
            this.#db.run('INSERT INTO security_requests (id, digest, grant_id, allowed, receipt_digest, body, proof) VALUES (?, ?, ?, 1, ?, ?, ?)', [use.id, digest, grant.id, receipt.entry.digest, canonicalize(use), canonicalize(signed.proof)]);
            return { allowed: true, receipt, request: use, decision, budgetKey };
          });
        } catch (error) {
          if (budgetKey !== null) this.#o.budget.settle(budgetKey, 0);
          throw error;
        }
      } catch (error) { code = codeOf(error); }
      return { allowed: false, code, receipt: this.#recordDenial(request, code) };
    });
  }

  /**
   * Checks an earlier allow again: before dispatch after any wait, during a long run, and on resume.
   * Null means that it still holds. It costs no extra use and reserves nothing.
   */
  recheck(receiptDigest: string): Denial | null {
    return this.#db.transaction(() => {
      const row = this.#db.get('SELECT digest, body, proof FROM security_requests WHERE receipt_digest = ? AND allowed = 1', [receiptDigest]);
      if (!row) return 'REQUEST_INVALID';
      let request: AuthorizationRequest | null = null;
      try {
        request = JSON.parse(String(row['body'])) as AuthorizationRequest;
        if (digestOf(request) !== row['digest']) deny('REQUEST_INVALID');
        // The key that signed it may have been revoked since. Then the request is void, even if its principal is not.
        const refusal = this.signatureRefusal(row['proof'] === null ? null : JSON.parse(String(row['proof'])), { purpose: 'request', digest: String(row['digest']), principalId: request.principalId });
        if (refusal) deny(refusal as Denial);
        this.#evaluate(request);
        return null;
      } catch (error) {
        const code = codeOf(error);
        this.#recordDenial(request, code, false);
        return code;
      }
    });
  }

  /**
   * Whether this use would be allowed now, as far as current state says. It records nothing, uses nothing
   * up and checks no signature of the request, so it is an aid for showing what is available, never a permission.
   */
  preview(request: AuthorizationRequest): Denial | null {
    try { this.#evaluate(this.#parse(request)); return null; } catch (error) { return codeOf(error); }
  }

  /** Stores a grant after checking its signed approval. Admission is not permission: every use checks it all again. */
  admitGrant(bundle: GrantBundle): Admission {
    return this.#admit('grant', () => {
      const checked = this.#grantProblem(bundle);
      if (checked) return checked;
      const { grant } = bundle;
      const known = this.#db.get('SELECT digest FROM security_grants WHERE id = ?', [grant.id]);
      if (known && known['digest'] !== grant.digest) return 'GRANT_CONFLICT';
      if (!known) this.#db.run('INSERT INTO security_grants VALUES (?, ?, ?)', [grant.id, grant.digest, canonicalize(bundle)]);
      return null;
    }, () => ({ grant: { id: bundle.grant.id, digest: bundle.grant.digest } }));
  }

  /** Stores a signed decision, such as an exact approval or a plan authorization. An unsigned one stays unusable. */
  admitDecision(decision: Decision, attestation: Attestation): Admission {
    return this.#admit('decision', () => {
      const problem = this.#decisionProblem(decision, attestation);
      if (problem) return problem;
      const known = this.#db.get('SELECT digest FROM security_decisions WHERE id = ?', [decision.id]);
      if (known && known['digest'] !== decision.digest) return 'DECISION_CONFLICT';
      if (!known) this.#db.run('INSERT INTO security_decisions VALUES (?, ?, ?)', [decision.id, decision.digest, canonicalize({ decision, attestation })]);
      return null;
    }, () => ({ decision: { id: decision.id, digest: decision.digest } }));
  }

  /**
   * Withdraws authority at once and for good. A person with the approve role can revoke anything. Any
   * other principal can revoke itself, or stop the whole project: stopping work never needs permission.
   */
  revoke(revocation: unknown, attestation: unknown): Admission {
    return this.#admit('revocation', () => {
      if (revocationIssues(revocation).length) return 'REVOCATION_INVALID';
      const r = revocation as Revocation;
      if (r.digest !== bodyDigest(r) || r.project !== this.project || !isUtc(r.createdAt)) return 'REVOCATION_INVALID';
      if (this.signatureRefusal(attestation, { purpose: 'revocation', digest: r.digest, principalId: r.actorId })) return 'REVOCATION_FORGED';
      const actor = this.#o.directory.get(r.actorId);
      const own = (r.target.type === 'principal' && r.target.id === r.actorId) || (r.target.type === 'key' && (actor?.keys.some((k) => k.id === r.target.id) ?? false));
      const stop = r.target.type === 'project' && r.target.id === this.project;
      if (r.target.type === 'project' && !stop) return 'REVOCATION_INVALID';
      if (!actor?.roles.includes('approve') && !own && !stop) return 'REVOCATION_NOT_ALLOWED';
      // The kernel's own time, not the claimed one, so a revocation cannot be dated into the past or future.
      this.#db.run('INSERT INTO security_revocations (target_type, target_id, at, body) VALUES (?, ?, ?, ?)', [r.target.type, r.target.id, nowUtc(this.#o.clock), canonicalize({ revocation, attestation })]);
      return null;
    }, () => ({ target: (revocation as Revocation).target, reason: (revocation as Revocation).reason, by: (revocation as Revocation).actorId }));
  }

  isRevoked(type: RevocationTarget['type'], id: string): boolean {
    return this.#db.get('SELECT 1 AS hit FROM security_revocations WHERE target_type = ? AND target_id = ? LIMIT 1', [type, id]) !== undefined;
  }
  /** Rises with every revocation. A cache keyed by it goes stale at once. */
  revocationEpoch(): number { return Number(this.#db.get('SELECT coalesce(max(sequence), 0) AS n FROM security_revocations')?.['n']); }

  /** Whether an attested record was signed by the principal it names, with a key that is good now. */
  signatureRefusal(attestation: unknown, expected: { purpose: Purpose; digest: string; principalId: string }): string | null {
    return attestationRefusal(attestation, {
      ...expected, directory: this.#o.directory, nowMs: this.#o.clock.nowMs(), skewMs: this.#o.policy.limits.maxClockSkewMs, isRevoked: (type, id) => this.isRevoked(type, id),
    });
  }

  /** Whether this principal may take this kind of decision now. */
  mayDecide(principalId: string, action: string): boolean {
    const principal = this.#o.directory.get(principalId);
    const rule = this.#o.policy.decisions.find((d) => d.action === action);
    return !!principal?.active && !this.isRevoked('principal', principalId) && typeOf(principalId) === 'human' && !!rule?.roles.some((r) => principal.roles.includes(r));
  }

  /** A decision that was admitted with a good signature and is still valid, or the reason it is not. */
  usableDecision(decisionId: string): { ok: true; decision: Decision } | { ok: false; code: 'APPROVAL_UNKNOWN' | 'APPROVAL_FORGED' | 'APPROVAL_REVOKED' } {
    const row = this.#db.get('SELECT bundle FROM security_decisions WHERE id = ?', [decisionId]);
    if (!row) return { ok: false, code: 'APPROVAL_UNKNOWN' };
    const { decision, attestation } = JSON.parse(String(row['bundle'])) as { decision: Decision; attestation: Attestation };
    if (this.isRevoked('decision', decisionId) || this.isRevoked('principal', decision.actor.id) || this.isRevoked('key', attestation.keyId) || this.#stopped(decision.taskId, decision.createdAt)) return { ok: false, code: 'APPROVAL_REVOKED' };
    return this.#decisionProblem(decision, attestation) ? { ok: false, code: 'APPROVAL_FORGED' } : { ok: true, decision };
  }

  /** Whether exactly this decision was admitted with a good signature and still holds. The same id with other content does not count. */
  isAuthentic(decision: Decision): boolean { const known = this.usableDecision(decision.id); return known.ok && known.decision.digest === decision.digest && canonicalize(known.decision) === canonicalize(decision); }

  /** What an allowed request was for. Its id is also the key of the money held for it. Null when it was never allowed. */
  allowedRequest(requestId: string): AuthorizationRequest | null {
    const row = this.#db.get('SELECT body FROM security_requests WHERE id = ? AND allowed = 1', [requestId]);
    return row ? JSON.parse(String(row['body'])) as AuthorizationRequest : null;
  }

  /** The `Authority` that the planner (#14) takes. A decision that nobody signed never starts work. */
  plannerAuthority(): { mayDecide(actorId: string, action: string): boolean; isAuthentic(decision: Decision): boolean } {
    return { mayDecide: (actorId, action) => this.mayDecide(actorId, action), isAuthentic: (d) => this.isAuthentic(d) };
  }

  #parse(value: unknown): AuthorizationRequest {
    try { if (requestIssues(value).length) deny('REQUEST_INVALID'); canonicalize(value); } catch { deny('REQUEST_INVALID'); }
    const r = value as AuthorizationRequest;
    if (!isUtc(r.issuedAt) || (r.resource.type === 'path' && !isSafePath(r.resource.id))) deny('REQUEST_INVALID');
    return r;
  }

  #authenticate(r: AuthorizationRequest, proof: unknown, digest: string): void {
    if (r.project !== this.project) deny('PROJECT_MISMATCH');
    const refusal = this.signatureRefusal(proof, { purpose: 'request', digest, principalId: r.principalId });
    if (refusal) deny(refusal as Denial);
    const { maxRequestAgeMs, maxClockSkewMs } = this.#o.policy.limits;
    const age = this.#o.clock.nowMs() - parseUtc(r.issuedAt);
    if (age > maxRequestAgeMs || age < -maxClockSkewMs) deny('REQUEST_EXPIRED');
  }

  /** Everything that must hold at every use. It reads current state only and reserves nothing. */
  #evaluate(r: AuthorizationRequest): { capability: Capability; grant: CapabilityGrant; decision: Decision } {
    const { policy, directory } = this.#o;
    if (r.policyVersion !== policy.version) deny('POLICY_CHANGED');
    const principal = directory.get(r.principalId) ?? deny('PRINCIPAL_UNKNOWN');
    if (!principal.active) deny('PRINCIPAL_INACTIVE');
    if (this.isRevoked('principal', principal.id)) deny('PRINCIPAL_REVOKED');

    if (policy.isForbidden(r.capability)) deny('CAPABILITY_FORBIDDEN');
    const capability = policy.capability(r.capability) ?? deny('CAPABILITY_UNKNOWN');
    if (!capability.principals.includes(typeOf(principal.id)) || !capability.roles.some((x) => principal.roles.includes(x))) deny('ROLE_NOT_PERMITTED');
    if (!capability.resources.includes(r.resource.type)) deny('RESOURCE_NOT_PERMITTED');
    if (policy.forbiddenDataClasses.includes(r.resource.dataClass)) deny('DATA_CLASS_FORBIDDEN');
    const actual = this.#o.classify({ type: r.resource.type, id: r.resource.id });
    if (actual === null || actual !== r.resource.dataClass) deny('DATA_CLASS_MISMATCH');
    if (!capability.dataClasses.includes(r.resource.dataClass)) deny('DATA_CLASS_FORBIDDEN');

    const { grant, decision } = this.#grant(r);
    if (!grant.capabilities.includes(r.capability)) deny('CAPABILITY_NOT_GRANTED');
    if (!grant.resources.some((x) => covers(x, r.resource))) deny('RESOURCE_NOT_GRANTED');
    if (!grant.dataClasses.includes(r.resource.dataClass)) deny('DATA_CLASS_NOT_GRANTED');

    let authority = decision;
    if (capability.approval === 'exact') authority = this.#exactApproval(r);
    if (capability.fence) {
      if (r.fence === null) deny('FENCE_REQUIRED');
      else if (this.#o.fence.refusal({ taskId: r.taskId, actorId: r.principalId, fence: r.fence, resource: { type: r.resource.type, id: r.resource.id } }) !== null) deny('FENCE_STALE');
    }
    if (capability.budget && r.cost === null) deny('COST_REQUIRED');
    return { capability, grant, decision: authority };
  }

  #grant(r: AuthorizationRequest): GrantBundle {
    const row = this.#db.get('SELECT bundle FROM security_grants WHERE id = ?', [r.grantId]) ?? deny('GRANT_UNKNOWN');
    const bundle = JSON.parse(String(row['bundle'])) as GrantBundle;
    const { grant, decision, attestation } = bundle;
    if (this.isRevoked('grant', grant.id) || this.isRevoked('decision', decision.id) || this.isRevoked('principal', decision.actor.id) || this.isRevoked('key', attestation.keyId)) deny('GRANT_REVOKED');
    if (this.#stopped(null, decision.createdAt)) deny('PROJECT_HALTED');
    if (this.#stopped(grant.taskId, decision.createdAt)) deny('TASK_REVOKED');
    if (grant.policyVersion !== this.#o.policy.version) deny('POLICY_CHANGED');
    const now = nowUtc(this.#o.clock);
    if (now >= grant.expiresAt || (decision.expiresAt !== null && now >= decision.expiresAt)) deny('GRANT_EXPIRED');
    if (now < grant.notBefore) deny('GRANT_NOT_YET_VALID');
    if (this.#grantProblem(bundle)) deny('GRANT_FORGED');
    if (grant.granteeId !== r.principalId) deny('GRANT_NOT_YOURS');
    if (grant.repository !== r.repository) deny('REPOSITORY_MISMATCH');
    if (grant.taskId !== r.taskId) deny('TASK_MISMATCH');
    if (grant.sourceSha !== r.sourceSha) deny('SOURCE_MISMATCH');
    return bundle;
  }

  /** Null when the grant is well formed, approved by an independent person, and within what policy allows its holder. */
  #grantProblem({ grant, decision, attestation }: GrantBundle): string | null {
    const { policy, directory } = this.#o;
    if (grantIssues(grant).length || grant.digest !== bodyDigest(grant)) return 'GRANT_INVALID';
    if (grant.project !== this.project) return 'PROJECT_MISMATCH';
    if (grant.policyVersion !== policy.version) return 'POLICY_CHANGED';
    if (![grant.createdAt, grant.notBefore, grant.expiresAt].every(isUtc) || grant.expiresAt <= grant.notBefore || parseUtc(grant.expiresAt) - parseUtc(grant.createdAt) > policy.limits.maxGrantMs) return 'GRANT_TOO_LONG';
    if (grant.resources.some((x) => x.type === 'path' && !isSafePath(x.id))) return 'GRANT_INVALID';
    const signature = this.#decisionProblem(decision, attestation);
    if (signature) return signature;
    if (decision.outcome !== 'approved' || decision.decisionType !== 'tool_grant' || decision.subject.kind !== 'Artifact' || decision.subject.id !== grant.id || decision.subject.digest !== grant.digest
      || decision.taskId !== grant.taskId || decision.sourceSha !== grant.sourceSha || decision.policyVersion !== grant.policyVersion || !decision.actions.includes('grant.issue')) return 'DECISION_MISMATCH';
    // The lifetime above counts from the grant's own time, which is only a claim. The decision's time is tied to its signature.
    if (grant.createdAt > decision.createdAt) return 'GRANT_TOO_LONG';
    if (!this.mayDecide(decision.actor.id, 'grant.issue')) return 'DECIDER_NOT_ALLOWED';
    const grantee = directory.get(grant.granteeId);
    if (!grantee) return 'PRINCIPAL_UNKNOWN';
    if (grantee.id === decision.actor.id) return 'SEPARATION_OF_DUTIES';
    for (const id of grant.capabilities) {
      const c = policy.capability(id);
      if (!c || !c.principals.includes(typeOf(grantee.id)) || !c.roles.some((x) => grantee.roles.includes(x))) return 'CAPABILITY_NOT_PERMITTED';
    }
    const allowed = new Set(grant.capabilities.flatMap((id) => policy.capability(id)?.dataClasses ?? []));
    return grant.dataClasses.every((d) => allowed.has(d)) ? null : 'DATA_CLASS_FORBIDDEN';
  }

  #decisionProblem(decision: Decision, attestation: unknown): string | null {
    const valid = validateRecord(decision, { project: this.project, kind: 'Decision' });
    if (!valid.ok) return valid.issues[0]?.code ?? 'SCHEMA_INVALID';
    if (this.signatureRefusal(attestation, { purpose: 'decision', digest: decision.digest, principalId: decision.actor.id })) return 'DECISION_FORGED';
    // The signature time is checked against the key; this ties the record's own time to it.
    if (Math.abs(parseUtc((attestation as Attestation).signedAt) - parseUtc(decision.createdAt)) > this.#o.policy.limits.maxRequestAgeMs) return 'DECISION_FORGED';
    // A decision from the future could outlive a stop that comes before it.
    if (decision.createdAt > nowUtc(this.#o.clock)) return 'DECISION_FORGED';
    return null;
  }

  #exactApproval(r: AuthorizationRequest): Decision {
    const a = r.approval ?? deny('APPROVAL_REQUIRED');
    if (r.resource.id !== a.subjectId) deny('APPROVAL_STALE');
    const found = this.usableDecision(a.decisionId);
    if (!found.ok) return deny(found.code);
    const { decision } = found;
    const now = nowUtc(this.#o.clock);
    const refusal = decisionRefusal(decision, { subject: { id: a.subjectId, digest: a.subjectDigest, project: r.project }, action: r.capability, policyVersion: this.#o.policy.version, now });
    if (refusal) deny(approvalCode[refusal]);
    if (now >= toUtc(parseUtc(decision.createdAt) + this.#o.policy.limits.maxApprovalMs)) deny('APPROVAL_EXPIRED');
    if (decision.taskId !== r.taskId || decision.sourceSha !== r.sourceSha) deny('APPROVAL_STALE');
    if (!this.mayDecide(decision.actor.id, r.capability)) deny('APPROVAL_FORGED');
    if (decision.actor.id === r.principalId) deny('SEPARATION_OF_DUTIES');
    return decision;
  }

  /** Stopping a project or a task ends all authority given up to that moment. Later approvals are unaffected. */
  #stopped(taskId: string | null, decidedAt: string): boolean {
    const latest = (type: string, id: string): string => String(this.#db.get('SELECT max(at) AS at FROM security_revocations WHERE target_type = ? AND target_id = ?', [type, id])?.['at'] ?? '');
    return decidedAt <= latest('project', this.project) || (taskId !== null && decidedAt <= latest('task', taskId));
  }

  /** Last, so nothing is reserved for a request that is denied for another reason. */
  #reserve(r: AuthorizationRequest, capability: Capability): string | null {
    if (!capability.budget || r.cost === null) return null;
    let answer: ReturnType<BudgetPort['reserve']>;
    try { answer = this.#o.budget.reserve({ key: r.id, taskId: r.taskId, currency: r.cost.currency, micros: r.cost.micros }); } catch { return deny('BUDGET_UNAVAILABLE'); }
    if (answer?.ok !== true) deny('BUDGET_EXHAUSTED');
    return r.id;
  }

  #admit(type: 'grant' | 'decision' | 'revocation', work: () => string | null, describe: () => Record<string, unknown>): Admission {
    return this.#db.transaction(() => {
      let code: string | null;
      try { code = work(); } catch { code = 'POLICY_ERROR'; }
      const receipt = this.audit.append(type, code === null ? { verdict: 'admitted', ...describe() } : { verdict: 'refused', code });
      return code === null ? { ok: true, receipt } : { ok: false, code, receipt };
    });
  }

  #recordDenial(request: AuthorizationRequest | null, code: Denial, first = true): SignedEntry {
    const digest = request && digestOf(request);
    const receipt = this.audit.append('authorization', { ...(request && digest ? this.#describe(request, digest) : { requestId: null }), verdict: 'deny', code });
    // Only an authenticated request uses up its id. Otherwise anybody could burn somebody else's.
    const authenticated = !['REQUEST_INVALID', 'PROJECT_MISMATCH', 'PROOF_INVALID', 'KEY_REVOKED', 'PRINCIPAL_UNKNOWN', 'PRINCIPAL_INACTIVE', 'PRINCIPAL_REVOKED', 'REQUEST_REPLAYED'].includes(code);
    if (first && request && digest && authenticated) this.#db.run('INSERT INTO security_requests (id, digest, grant_id, allowed, receipt_digest, body) VALUES (?, ?, ?, 0, NULL, NULL) ON CONFLICT DO NOTHING', [request.id, digest, request.grantId]);
    return receipt;
  }

  /** What a receipt says. The resource is a digest: a path or a tool argument can itself be private. */
  #describe(r: AuthorizationRequest, digest: string): Record<string, unknown> {
    return {
      requestId: r.id, requestDigest: digest, principalId: r.principalId, capability: r.capability, resource: { type: r.resource.type, digest: digestOf(r.resource) },
      taskId: r.taskId, sourceSha: r.sourceSha, grantId: r.grantId, policyVersion: this.#o.policy.version, policyDigest: this.#o.policy.digest, revocationEpoch: this.revocationEpoch(),
    };
  }
}

/** An unexpected error is a denial like any other. The caller gets no detail. */
const codeOf = (error: unknown): Denial => {
  if (error instanceof Deny) return error.code;
  if (error instanceof AxalError && error.code === 'AUDIT_UNSAFE') throw error;
  return 'POLICY_ERROR';
};

/** Request ids are derived, so the same intent at the same attempt always has the same id. */
export const requestId = (...parts: readonly unknown[]): string => deriveId('req', ...parts);
