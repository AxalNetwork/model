import { createHmac, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { AxalError, canonicalize, digestOf, nowUtc, parseUtc, toUtc, type Clock } from '../contracts.ts';
import { isReadGroup } from '../architecture/define.ts';
import { matcher } from '../architecture/schema.ts';
import { ENVIRONMENTS, JURISDICTIONS, type BudgetPort, type CredentialClaims, type CredentialProvider, type Environment, type Jurisdiction, type RatePort, type RateScope, type RequestOutcome, type RestTransport } from '../architecture/types.ts';
import { credentialBinding } from './quota.ts';
import { exhaustedMs, MemoryCredentialState, refusedMs, SharedState, type CredentialState } from './rate.ts';
import { at, parseBody } from './response.ts';

/** Where the secrets are. An implementation must not log, cache or put a value into an error. */
export interface SecretStore { read(secretRef: string, signal: AbortSignal): Promise<string> }

/**
 * What the owner says about one token. Cloudflare's verification answers whether a token is active, and
 * not what it may do. So the permissions come from here, signed, and never from a guess.
 */
export type CredentialManifest = {
  schemaVersion: '2.0.0'; kind: 'CloudflareCredentialManifest';
  /** The one project and the one environment that may use the token. A rotation cannot change them. */
  project: string; environment: Environment;
  credentialRef: string; /** Grows with each rotation. An older one is refused. */ revision: number;
  /** The name of the secret in the vault. A new token gets a new name, so both can exist during a rotation. */
  secretRef: string;
  tokenType: 'account' | 'user'; tokenId: string; accountId: string; zones: string[]; r2Jurisdictions: Jurisdiction[]; permissionGroups: string[];
  /** Tokens with one group share a limit at Cloudflare. All tokens of one user belong together. */
  rateGroup: string;
  issuedAt: string; expiresAt: string;
};
export type SignedManifest = { manifest: CredentialManifest; keyId: string; signature: string };
const ref = { type: 'string', pattern: '^[a-z][a-z0-9-]{1,63}$' };
const id = { type: 'string', pattern: '^[0-9a-f]{32}$' };
const time = { type: 'string', maxLength: 24 };
const isSigned = matcher({
  type: 'object', additionalProperties: false, required: ['manifest', 'keyId', 'signature'],
  properties: {
    keyId: ref, signature: { type: 'string', pattern: '^[A-Za-z0-9_-]{86}$' },
    manifest: {
      type: 'object', additionalProperties: false, required: ['schemaVersion', 'kind', 'credentialRef', 'project', 'environment', 'revision', 'secretRef', 'tokenType', 'tokenId', 'accountId', 'zones', 'r2Jurisdictions', 'permissionGroups', 'rateGroup', 'issuedAt', 'expiresAt'],
      properties: {
        schemaVersion: { const: '2.0.0' }, kind: { const: 'CloudflareCredentialManifest' }, credentialRef: ref, project: ref, environment: { enum: ENVIRONMENTS }, revision: { type: 'integer', minimum: 1 }, secretRef: ref, tokenType: { enum: ['account', 'user'] }, tokenId: id, accountId: id,
        zones: { type: 'array', maxItems: 200, uniqueItems: true, items: id }, r2Jurisdictions: { type: 'array', uniqueItems: true, items: { enum: JURISDICTIONS } },
        permissionGroups: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 120 } }, rateGroup: ref, issuedAt: time, expiresAt: time,
      },
    },
  },
});
const signedBytes = (m: CredentialManifest): Buffer => Buffer.from(`cloudflare-connector credential manifest\n${canonicalize(m)}`);
export const manifestDigest = (m: CredentialManifest): string => digestOf(m);
/** For the owner's own tooling. The private key never belongs on the host that reads the manifest. */
export const signManifest = (manifest: CredentialManifest, keyId: string, key: KeyObject): SignedManifest => ({ manifest, keyId, signature: sign(null, signedBytes(manifest), key).toString('base64url') });

/** The policy of a token, read by a separate management credential. That one never serves a client. */
export type PermissionEvidence = { tokenId: string; status: string; permissionGroups: string[]; accountId: string; zones: string[]; observedAt: string };
/** `read` sends at most one request, and one is counted for each call. */
export interface PermissionEvidencePort { read(tokenId: string, signal: AbortSignal): Promise<PermissionEvidence | null> }

/** Why a check gave no lease. For the operator and the audit: a client only learns that there is no credential. */
export const CHECK_FAILURES = [
  'VAULT_FAILED', 'VAULT_VALUE_INVALID', 'TOKEN_REFUSED', 'TOKEN_NOT_THE_ONE', 'TOKEN_NOT_ACTIVE', 'TOKEN_NOT_YET_VALID', 'TOKEN_EXPIRED', 'MANIFEST_EXPIRED', 'POLICY_DIFFERS', 'POLICY_UNREADABLE',
  'BUDGET_REFUSED', 'RATE_REFUSED', 'RATE_STATE_FAILED', 'PROVIDER_UNAVAILABLE', 'ANSWER_UNREADABLE', 'TIME_LIMIT', 'WITHDRAWN', 'UNKNOWN',
] as const;
export type CheckFailure = (typeof CHECK_FAILURES)[number];
/** What an operator should do something about, before reads stop. */
export type CredentialAttention = 'TOKEN_ENDS_SOON' | 'TOKEN_HAS_NO_END' | 'MANIFEST_ENDS_SOON' | 'LAST_CHECK_FAILED';

export type LeaseView = {
  credentialRef: string; project: string; environment: Environment; revision: number; tokenId: string; state: 'none' | 'active' | 'expired' | 'revoked' | 'superseded' | 'rejected';
  verifiedAt: string | null; /** End of the lease. It is renewed by itself. */ expiresAt: string | null;
  /** End of the token as Cloudflare said at the last check. Null before the first one, and for a token without an end. */
  tokenExpiresAt: string | null; manifestExpiresAt: string;
  /** Since the last check that succeeded. */
  lastFailure: { at: string; reason: CheckFailure; inARow: number; nextCheckAt: string } | null;
  attention: CredentialAttention[];
  /** Digest over account, zones, jurisdictions and permission groups. */
  permissionDigest: string;
  basis: 'owner-attested' | 'owner-attested+policy-read';
};
type Lease = { /** Null when the token has no end. */ tokenEndsMs: number | null; tokenId: string; revision: number; verifiedMs: number; expiresMs: number; fingerprint: string; rejected: boolean };
type Entry = { manifest: CredentialManifest; lease: Lease | null; pending: Promise<void> | null; /** Checks that failed in a row, and when the next one may start. */ failures: number; retryAtMs: number; failed: { atMs: number; reason: CheckFailure } | null; /** Kept when the lease has ended. Undefined before the first check. */ tokenEndsMs: number | null | undefined };

export type CredentialHostOptions = {
  store: SecretStore;
  /** Used for the token verification only. */
  rest: RestTransport;
  /** Public keys that may sign a manifest, by key id. */
  owners: ReadonlyMap<string, KeyObject>;
  clock: Clock;
  /** Asked before every request that a check sends, under `credentialBinding(ref)`. One check without evidence is one request. */
  budget: BudgetPort;
  /** Shared by all processes that use the same credentials. */
  state?: CredentialState;
  /** Checks count under the rate policy of the host. Give the connector the same one. */
  rate: RatePort;
  /** When given, a lease also needs a current policy that equals the manifest. */
  evidence?: PermissionEvidencePort; maxEvidenceAgeMs?: number;
  /** How long before its end a token or a manifest needs attention in `status()`. 14 days when left out. */
  warnBeforeMs?: number;
  /** How long one verification holds. */
  leaseMs?: number;
  /** How long one check may take, with the vault. Then it has failed, also when the vault still hangs. 15 seconds when left out. */
  checkTimeoutMs?: number;
  /** Gets each change of a lease, without any secret. A failure stops the change. */
  audit?: (entry: Record<string, unknown>) => void;
};

/** The reasons are kept beside the errors, so whoever prints or sends an error does not show one. */
const reasons = new WeakMap<object, CheckFailure>();
const fail = (code: string, why: string, reason?: CheckFailure): never => { const e = new AxalError(code, why); if (reason) reasons.set(e, reason); throw e; };
/** Why `install` or a check failed. For the operator of the host. */
export function checkFailure(error: unknown): CheckFailure {
  if (!(error instanceof AxalError)) return 'UNKNOWN';
  return reasons.get(error) ?? (/^(STATE|RATE)_/.test(error.code) ? 'RATE_STATE_FAILED' : 'UNKNOWN');
}
const unavailable = (why: string, reason?: CheckFailure): never => fail('CREDENTIAL_UNAVAILABLE', why, reason);
/** A clear no from the provider or the evidence. It ends a lease that would otherwise still hold. */
const refused = (why: string, reason?: CheckFailure): never => fail('CREDENTIAL_REFUSED', why, reason);
const isRefusal = (e: unknown): boolean => e instanceof AxalError && e.code === 'CREDENTIAL_REFUSED';
/** The form of a token: printable, without spaces. It keeps a message or a second line of a vault tool out of a header. */
const isSecret = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{20,4096}$/.test(value);
const when = (ms: number | null | undefined): string | null => (typeof ms === 'number' ? toUtc(ms) : null);
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/** Asks Cloudflare whether a token is active, and compares its id. It says nothing about permissions. */
export async function verifyToken(rest: RestTransport, m: Pick<CredentialManifest, 'tokenType' | 'tokenId' | 'accountId'>, credential: string, signal: AbortSignal, clock: Clock): Promise<{ expiresMs: number | null }> {
  const path = m.tokenType === 'account' ? `/accounts/${m.accountId}/tokens/verify` : '/user/tokens/verify';
  const response = await rest.send({ protocol: 'rest', method: 'GET', path, query: {}, body: null }, { credential, signal, maxBytes: 64 * 1024 });
  if (response.status === 429 || response.status >= 500) return unavailable('the provider did not verify the token now', 'PROVIDER_UNAVAILABLE');
  if (response.status !== 200) return refused('the provider did not accept the token', 'TOKEN_REFUSED');
  let answer: ReturnType<typeof parseBody>;
  try { answer = parseBody(response.body); } catch { return unavailable('the verification cannot be read', 'ANSWER_UNREADABLE'); }
  const now = clock.nowMs();
  const moment = (name: string): number | null => {
    const v = at(answer, `result.${name}`);
    if (v === undefined || v === null) return null;
    const ms = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? Date.parse(v) : Number.NaN;
    return Number.isFinite(ms) ? ms : unavailable('the verification has a time that cannot be read', 'ANSWER_UNREADABLE');
  };
  if (answer['success'] !== true) return refused('the token is not the active one of the manifest', 'TOKEN_REFUSED');
  if (at(answer, 'result.id') !== m.tokenId) return refused('the token is not the active one of the manifest', 'TOKEN_NOT_THE_ONE');
  const status = at(answer, 'result.status');
  if (status !== 'active') return refused('the token is not the active one of the manifest', status === 'expired' ? 'TOKEN_EXPIRED' : 'TOKEN_NOT_ACTIVE');
  const from = moment('not_before'), expiresMs = moment('expires_on');
  if (from !== null && from > now) return refused('the token is outside its time', 'TOKEN_NOT_YET_VALID');
  if (expiresMs !== null && expiresMs <= now) return refused('the token is outside its time', 'TOKEN_EXPIRED');
  return { expiresMs };
}

/**
 * Lends credentials to the connector. A credential works only while it has a lease, and a lease needs a
 * signed manifest, an active token with the right id, and evidence that agrees where that is configured.
 * Anything missing, old or different means that there is no credential.
 */
export class CredentialHost implements CredentialProvider {
  readonly #o: CredentialHostOptions;
  readonly #state: CredentialState;
  readonly rateIdentity: string;
  readonly #rate: RatePort;
  readonly #leaseMs: number;
  readonly #entries = new Map<string, Entry>();
  /** Makes fingerprints useless outside this process. */
  readonly #salt = randomBytes(32);
  constructor(options: CredentialHostOptions) {
    this.#o = options;
    if (typeof options.budget?.admit !== 'function' || typeof options.budget.settle !== 'function') throw new AxalError('BUDGET_REQUIRED', 'a credential is not checked without a request budget');
    if (typeof options.rate?.scope !== 'function' || !options.rate.identity || 'requestsPerWindow' in options) throw new AxalError('RATE_POLICY_REQUIRED', 'a credential is checked only under the rate policy of the host, which is the only place for limits: see the upgrade to version 4');
    this.#rate = options.rate;
    this.#state = options.state ?? (options.rate instanceof SharedState ? options.rate : new MemoryCredentialState());
    this.rateIdentity = options.rate.identity;
    this.#leaseMs = options.leaseMs ?? 15 * 60_000;
    if (!(this.#leaseMs >= 60_000 && this.#leaseMs <= 60 * 60_000)) throw new AxalError('LEASE_INVALID', 'a lease lasts from one minute to one hour');
  }
  #fingerprint(secret: string): string { return createHmac('sha256', this.#salt).update(secret).digest('hex'); }
  #audit(event: string, m: CredentialManifest, more: Record<string, unknown> = {}): void { this.#o.audit?.({ event, credentialRef: m.credentialRef, project: m.project, environment: m.environment, revision: m.revision, tokenId: m.tokenId, manifestDigest: manifestDigest(m), at: nowUtc(this.#o.clock), ...more }); }

  /** A check that failed changes nothing that a missing audit entry could hide, so its own error goes on. */
  #auditFailure(m: CredentialManifest, error: unknown, more: Record<string, unknown> = {}): void { try { this.#audit('cloudflare.credential.check_failed', m, { reason: checkFailure(error), ...more }); } catch { /* the check has failed already */ } }

  /** Takes a manifest from the owner. For a rotation, the old token serves until the new one is verified. */
  async install(signed: unknown, signal: AbortSignal = new AbortController().signal): Promise<void> {
    const bad = (why: string): never => { throw new AxalError('MANIFEST_INVALID', why); };
    if (!isSigned(signed)) return bad('the manifest does not match its schema');
    const { manifest: m, keyId, signature } = structuredClone(signed) as SignedManifest;
    const owner = this.#o.owners.get(keyId);
    if (owner?.asymmetricKeyType !== 'ed25519' || !verify(null, signedBytes(m), owner, Buffer.from(signature, 'base64url'))) return bad('no known owner signed the manifest');
    if (!m.permissionGroups.every(isReadGroup)) return bad('the manifest names a permission that can write');
    let from: number, to: number;
    try { from = parseUtc(m.issuedAt); to = parseUtc(m.expiresAt); } catch { return bad('the manifest has a time that is not valid'); }
    const now = this.#o.clock.nowMs();
    if (from > now || to <= now || to <= from) return bad('the manifest is not valid now');
    const old = this.#entries.get(m.credentialRef);
    if (m.revision < this.#state.revision(m.credentialRef) || (old && (m.revision < old.manifest.revision || (m.revision === old.manifest.revision && manifestDigest(m) !== manifestDigest(old.manifest))))) return bad('a newer manifest is in use');
    if (old && (['project', 'environment', 'accountId'] as const).some((k) => m[k] !== old.manifest[k])) return bad('a credential stays with its project, environment and account');
    if (this.#scopeOf(m).rateGroup !== m.rateGroup) throw new AxalError('RATE_POLICY_CONFLICT', 'the manifest names another rate group than the policy for its account and environment');
    if (this.#state.isRevoked(m.tokenId)) return bad('the token was revoked');
    const lease = await this.#check(m, signal).catch((error: unknown) => { this.#auditFailure(m, error); throw error; });
    this.#checkAuthority(m, signal);
    const current = this.#entries.get(m.credentialRef);
    if (current && m.revision === current.manifest.revision && manifestDigest(m) !== manifestDigest(current.manifest)) return bad('a different manifest is in use at this revision');
    if (current && (['project', 'environment', 'accountId'] as const).some((k) => m[k] !== current.manifest[k])) return bad('the credential scope changed during verification');
    this.#recordLease('cloudflare.credential.installed', m, lease);
    // Another process may have registered a newer revision while this one was checking.
    if (!this.#state.advance(m.credentialRef, m.revision)) return bad('a newer manifest is in use');
    this.#checkAuthority(m, signal);
    this.#entries.set(m.credentialRef, { manifest: m, lease, pending: null, failures: 0, retryAtMs: 0, failed: null, tokenEndsMs: lease.tokenEndsMs });
  }

  #recordLease(event: string, m: CredentialManifest, lease: Lease): void {
    try { this.#audit(event, m, { leaseExpiresAt: toUtc(lease.expiresMs), tokenExpiresAt: when(lease.tokenEndsMs) }); }
    catch { unavailable('the lease could not be recorded in the audit'); }
  }

  #checkAuthority(m: CredentialManifest, signal: AbortSignal): void {
    if (signal.aborted || this.#state.isRevoked(m.tokenId) || this.#state.revision(m.credentialRef) > m.revision) return unavailable('the token was withdrawn or the check was cancelled', 'WITHDRAWN');
    if (parseUtc(m.expiresAt) <= this.#o.clock.nowMs()) return unavailable('the manifest has expired', 'MANIFEST_EXPIRED');
  }

  /** Counts one request of a check. Whatever does not return an answer may have been sent. */
  async #counted<T>(kind: 'credential.verify' | 'credential.policy', m: CredentialManifest, signal: AbortSignal, send: () => Promise<T>): Promise<T> {
    this.#checkAuthority(m, signal);
    const { budget } = this.#o, digest = manifestDigest(m);
    const place = budget.admit({ kind, project: m.project, accountId: m.accountId, environment: m.environment, binding: credentialBinding(m.credentialRef), target: null, operationId: kind, operationDigest: digestOf([kind, m.tokenType]), inputDigest: digest, receipt: null, page: 1, attempt: 1 });
    if (!place.ok) return unavailable('the budget allows no check of the credential', 'BUDGET_REFUSED');
    let outcome: RequestOutcome = 'not_sent';
    try {
      this.#checkAuthority(m, signal);
      // After the budget, so that a check which may not go out takes no place that a read could use.
      if (this.#scopeOf(m).reserve('check', kind) > 0) return unavailable('the provider asked for a pause', 'RATE_REFUSED');
      this.#checkAuthority(m, signal);
      outcome = 'unknown';
      const answer = await send();
      outcome = 'answered';
      return answer;
    } finally { try { budget.settle(place.id, outcome); } catch { /* stays counted */ } }
  }

  /** Reads, checks and reads of a policy all count under one rate policy. */
  #scopeOf(m: CredentialManifest): RateScope { return this.#rate.scope(m.accountId, m.environment); }

  /** One check with a time limit of its own, so a vault that hangs does not block every later check. */
  async #check(m: CredentialManifest, signal: AbortSignal): Promise<Lease> {
    const stop = new AbortController();
    const end = (): void => stop.abort();
    if (signal.aborted) return unavailable('the check was cancelled', 'WITHDRAWN');
    signal.addEventListener('abort', end, { once: true });
    const timer = setTimeout(end, this.#o.checkTimeoutMs ?? 15_000);
    const ended = new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => { try { unavailable('the check took too long or was cancelled', signal.aborted ? 'WITHDRAWN' : 'TIME_LIMIT'); } catch (e) { reject(e); } }, { once: true }));
    const work = this.#verify(m, stop.signal);
    work.catch(() => {});
    try { return await Promise.race([work, ended]); } finally { clearTimeout(timer); signal.removeEventListener('abort', end); }
  }

  async #verify(m: CredentialManifest, signal: AbortSignal): Promise<Lease> {
    const { clock, evidence } = this.#o;
    this.#checkAuthority(m, signal);
    // Without room for a check, the vault is not asked for the secret.
    if (this.#scopeOf(m).waitMs('check', 'credential.verify') > 0) return unavailable('the provider asked for a pause', 'RATE_REFUSED');
    let secret: string;
    try { secret = await this.#o.store.read(m.secretRef, signal); } catch { return unavailable('the vault did not return the secret', 'VAULT_FAILED'); }
    if (!isSecret(secret)) return unavailable('the vault did not return a token', 'VAULT_VALUE_INVALID');
    this.#checkAuthority(m, signal);
    let checked: { expiresMs: number | null };
    // Whatever failed, its message could repeat a part of the request.
    try { checked = await verifyToken({ send: (request, how) => this.#counted('credential.verify', m, signal, () => this.#o.rest.send(request, how)).then((r) => {
      // A pause that the check is told about holds for the reads as well.
      const ms = Math.max(exhaustedMs(r.headers), r.status === 429 ? refusedMs(r.headers) : 0);
      if (ms > 0) this.#scopeOf(m).block(ms);
      return r;
    }) }, m, secret, signal, clock); } catch (error) { return isRefusal(error) ? refused('the token was refused', checkFailure(error)) : unavailable('the token could not be verified', error instanceof AxalError ? checkFailure(error) : 'PROVIDER_UNAVAILABLE'); }
    if (evidence) {
      const e = await this.#counted('credential.policy', m, signal, () => evidence.read(m.tokenId, signal)).catch((error: unknown) => { if (error instanceof AxalError && error.code === 'CREDENTIAL_UNAVAILABLE') throw error; return null; });
      if (!e) return refused('the policy of the token does not match the manifest', 'POLICY_UNREADABLE');
      const age = clock.nowMs() - Date.parse(e.observedAt);
      if (!(age >= 0 && age <= (this.#o.maxEvidenceAgeMs ?? 24 * 60 * 60_000)) || e.status !== 'active' || e.tokenId !== m.tokenId || e.accountId !== m.accountId || !same(e.permissionGroups, m.permissionGroups) || !same(e.zones, m.zones)) return refused('the policy of the token does not match the manifest', 'POLICY_DIFFERS');
    }
    this.#checkAuthority(m, signal);
    const now = clock.nowMs();
    const expiresMs = Math.min(now + this.#leaseMs, parseUtc(m.expiresAt), checked.expiresMs ?? Infinity);
    if (expiresMs <= now) return unavailable('the token or its manifest has expired', parseUtc(m.expiresAt) <= now ? 'MANIFEST_EXPIRED' : 'TOKEN_EXPIRED');
    return { tokenEndsMs: checked.expiresMs, tokenId: m.tokenId, revision: m.revision, verifiedMs: now, expiresMs, fingerprint: this.#fingerprint(secret), rejected: false };
  }

  #stateOf(entry: Entry): LeaseView['state'] {
    const { manifest: m, lease } = entry;
    if (this.#state.isRevoked(m.tokenId)) return 'revoked';
    if (this.#state.revision(m.credentialRef) > m.revision) return 'superseded';
    if (!lease) return 'none';
    if (lease.rejected) return 'rejected';
    return lease.expiresMs > this.#o.clock.nowMs() ? 'active' : 'expired';
  }

  /** Renews a lease that has ended or has used up half of its time. Calls at the same time share one verification. */
  async prepare(credentialRef: string): Promise<void> {
    const entry = this.#entries.get(credentialRef);
    if (!entry) return unavailable('there is no manifest for this credential');
    const state = this.#stateOf(entry);
    if (state === 'revoked' || state === 'superseded') return unavailable('the credential was withdrawn');
    if (state === 'active' && entry.lease && this.#o.clock.nowMs() - entry.lease.verifiedMs < this.#leaseMs / 2) return undefined;
    // After a failure the next check waits, so that callers who try again do not use up the budget.
    if (!entry.pending && this.#o.clock.nowMs() < entry.retryAtMs) return state === 'active' ? undefined : unavailable('the last check failed, and the next one is not due yet');
    entry.pending ??= this.#check(entry.manifest, new AbortController().signal).then((lease) => {
      this.#recordLease('cloudflare.credential.renewed', entry.manifest, lease);
      entry.lease = lease;
      entry.tokenEndsMs = lease.tokenEndsMs;
      entry.failures = 0;
      entry.retryAtMs = 0;
      entry.failed = null;
    }).catch((error: unknown) => {
      entry.failures += 1;
      entry.retryAtMs = this.#o.clock.nowMs() + Math.min(60_000, 1000 * 2 ** Math.min(entry.failures - 1, 6));
      entry.failed = { atMs: this.#o.clock.nowMs(), reason: checkFailure(error) };
      this.#auditFailure(entry.manifest, error, { inARow: entry.failures, nextCheckAt: toUtc(entry.retryAtMs) });
      throw error;
    }).finally(() => { entry.pending = null; });
    try { await entry.pending; } catch (error) {
      if (isRefusal(error)) entry.lease = null;
      // A lease that still holds is used until its end when a renewal fails, but not after a refusal.
      if (this.#stateOf(entry) !== 'active') throw error;
    }
    return undefined;
  }

  describe(credentialRef: string): CredentialClaims | null {
    const entry = this.#entries.get(credentialRef);
    if (!entry?.lease || this.#stateOf(entry) !== 'active') return null;
    const { manifest: m, lease } = entry;
    return { accountId: m.accountId, permissionGroups: [...m.permissionGroups], expiresAt: toUtc(lease.expiresMs), active: true, project: m.project, environment: m.environment, zones: [...m.zones], jurisdictions: [...m.r2Jurisdictions], rateGroup: m.rateGroup };
  }

  async withCredential<T>(credentialRef: string, use: (credential: string) => Promise<T>, signal: AbortSignal = new AbortController().signal): Promise<T> {
    const entry = this.#entries.get(credentialRef);
    if (signal.aborted || !entry || this.#stateOf(entry) !== 'active') return unavailable('the credential has no lease');
    let secret: string;
    try { secret = await this.#o.store.read(entry.manifest.secretRef, signal); } catch { return unavailable('the vault did not return the secret'); }
    // The vault may have been slow, or may now hold another token that nobody has verified.
    if (signal.aborted || !isSecret(secret) || this.#entries.get(credentialRef) !== entry || this.#stateOf(entry) !== 'active' || this.#fingerprint(secret) !== entry.lease?.fingerprint) return unavailable('the credential changed');
    return use(secret);
  }

  /** The provider did not accept the token. The next use verifies it again. */
  rejected(credentialRef: string): void {
    const entry = this.#entries.get(credentialRef);
    if (!entry?.lease || entry.lease.rejected) return;
    entry.lease.rejected = true;
    try { this.#audit('cloudflare.credential.rejected', entry.manifest); } catch { /* the lease has ended already */ }
  }

  /** Ends the token for every process that shares the state. Delete it at Cloudflare as well. */
  revoke(credentialRef: string): void {
    const entry = this.#entries.get(credentialRef);
    if (!entry) return unavailable('there is no manifest for this credential');
    this.#state.revoke(entry.manifest.tokenId);
    entry.lease = null;
    this.#audit('cloudflare.credential.revoked', entry.manifest);
  }

  /** Ends a token that this process has no manifest for, such as after a leak that somebody reported. */
  revokeToken(tokenId: string): void {
    if (!/^[0-9a-f]{32}$/.test(tokenId)) throw new AxalError('TOKEN_ID_INVALID', 'a token id has 32 hexadecimal digits');
    this.#state.revoke(tokenId);
    for (const entry of this.#entries.values()) if (entry.manifest.tokenId === tokenId) entry.lease = null;
    this.#o.audit?.({ event: 'cloudflare.credential.revoked', tokenId, at: nowUtc(this.#o.clock) });
  }

  #attention({ manifest: m, tokenEndsMs, failed }: Entry): CredentialAttention[] {
    const soon = this.#o.clock.nowMs() + (this.#o.warnBeforeMs ?? 14 * 24 * 60 * 60_000), found: CredentialAttention[] = [];
    if (tokenEndsMs === null) found.push('TOKEN_HAS_NO_END');
    else if (tokenEndsMs !== undefined && tokenEndsMs <= soon) found.push('TOKEN_ENDS_SOON');
    if (parseUtc(m.expiresAt) <= soon) found.push('MANIFEST_ENDS_SOON');
    if (failed) found.push('LAST_CHECK_FAILED');
    return found;
  }

  /** For an operator. It contains no secret. */
  status(): LeaseView[] {
    return [...this.#entries.values()].map((entry) => {
      const { manifest: m, lease } = entry;
      return {
        credentialRef: m.credentialRef, project: m.project, environment: m.environment, revision: m.revision, tokenId: m.tokenId, state: this.#stateOf(entry), verifiedAt: lease ? toUtc(lease.verifiedMs) : null, expiresAt: lease ? toUtc(lease.expiresMs) : null,
        tokenExpiresAt: when(entry.tokenEndsMs), manifestExpiresAt: m.expiresAt, lastFailure: entry.failed && { at: toUtc(entry.failed.atMs), reason: entry.failed.reason, inARow: entry.failures, nextCheckAt: toUtc(entry.retryAtMs) }, attention: this.#attention(entry),
        permissionDigest: digestOf({ accountId: m.accountId, zones: [...m.zones].sort(), jurisdictions: [...m.r2Jurisdictions].sort(), permissionGroups: [...m.permissionGroups].sort() }), basis: this.#o.evidence ? 'owner-attested+policy-read' : 'owner-attested',
      };
    });
  }
}
