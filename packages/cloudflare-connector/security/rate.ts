import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { AxalError, canonicalize, digestOf, type Clock } from '../contracts.ts';
import type { Environment, RateKind, RatePort, RateScope } from '../architecture/types.ts';
import { parseRatePolicies, parseRatePolicy, RATE_WINDOW_MS, ratePolicyDigest, type RatePolicy } from './policy.ts';
import { StateFile } from './state-file.ts';

/**
 * `Ratelimit: "default";r=0;t=30` says that nothing is left for 30 seconds. Otherwise 0. The header is a list, and one
 * limit without anything left stops the next request whatever the others allow, so the longest of those waits counts.
 */
export function exhaustedMs(headers: Readonly<Record<string, string>>): number {
  const of = (limit: string, name: 'r' | 't'): number | null => { const v = new RegExp(`;\\s*${name}=(\\d+)\\s*(?:;|$)`).exec(limit)?.[1]; return v === undefined ? null : Number(v); };
  return Math.max(0, ...(headers['ratelimit'] ?? '').split(',').map((limit) => (of(limit, 'r') === 0 ? (of(limit, 't') ?? 0) * 1000 : 0)));
}
/** How long the answer asks to wait before another attempt, or null. A date is no answer that this reads. */
export function adviceMs(headers: Readonly<Record<string, string>>): number | null {
  const text = headers['retry-after']?.trim() ?? '';
  return /^\d{1,6}$/.test(text) ? Number(text) * 1000 : null;
}
/** After a refusal for the rate. Without advice, wait as long as Cloudflare blocks a client that went over the limit. */
export function refusedMs(headers: Readonly<Record<string, string>>): number {
  return Math.max(1000, adviceMs(headers) ?? RATE_WINDOW_MS);
}

/** What all processes of one host must agree on, besides the rate. */
export interface CredentialState {
  /** Registers the revision in use. False when a newer one is known, so an old manifest cannot return. */
  advance(credentialRef: string, revision: number): boolean;
  /** The newest revision that any process has installed, or 0. */
  revision(credentialRef: string): number;
  /** Final for this token. */
  revoke(tokenId: string): void;
  isRevoked(tokenId: string): boolean;
}
export class MemoryCredentialState implements CredentialState {
  readonly #revisions = new Map<string, number>();
  readonly #revoked = new Set<string>();
  advance(ref: string, revision: number): boolean { if (revision < this.revision(ref)) return false; this.#revisions.set(ref, revision); return true; }
  revision(ref: string): number { return this.#revisions.get(ref) ?? 0; }
  revoke(tokenId: string): void { this.#revoked.add(tokenId); }
  isRevoked(tokenId: string): boolean { return this.#revoked.has(tokenId); }
}

/** For an operator. It names groups and counts, and no account. */
export type RateView = { rateGroup: string; revision: number; policyDigest: string; windowMs: number; requestsPerWindow: number; sent: number; checks: number; graphql: number; /** How long the group has to wait, or 0. */ waitMs: number };

/** The second form of the file. The first one had no policy and believed the limit of each caller. */
const VERSION = 2;
const TABLES = [
  'CREATE TABLE state (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL) STRICT',
  'CREATE TABLE policy (rate_group TEXT PRIMARY KEY, revision INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL) STRICT',
  'CREATE TABLE covers (account TEXT NOT NULL, environment TEXT NOT NULL, rate_group TEXT NOT NULL REFERENCES policy (rate_group), PRIMARY KEY (account, environment)) STRICT',
  "CREATE TABLE place (rate_group TEXT NOT NULL REFERENCES policy (rate_group), account TEXT NOT NULL, environment TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('check', 'rest', 'graphql')), operation TEXT NOT NULL, at INTEGER NOT NULL) STRICT",
  'CREATE INDEX place_by_group ON place (rate_group, at)',
  'CREATE TABLE pause (rate_group TEXT PRIMARY KEY REFERENCES policy (rate_group), until INTEGER NOT NULL) STRICT',
  // Version 3 would count here and ignore every policy. Without its columns it stops with an error, also when it already runs.
  'CREATE TABLE sent (moved TEXT) STRICT',
  'CREATE TABLE revision (ref TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT',
  'CREATE TABLE revoked (token TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT',
];
/** The longest pause that a header can ask for, and how far the clocks of two processes may be apart. */
const LONGEST_PAUSE_MS = 1_000_000_000, SKEW_MS = 60_000;
const corrupt = (why: string): never => { throw new AxalError('STATE_CORRUPT', why); };
const seconds = (ms: number): number => Math.ceil(ms / 1000);

/** Brings the file to the form above. A file of version 3 is taken over only when it is quiet, so no count is lost and no older process goes on. */
function prepare(db: DatabaseSync, found: number, now: number): void {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r['name'])));
  if (found < VERSION && names.has('sent')) {
    const last = (sql: string): number => Number(Object.values(db.prepare(sql).get() ?? {})[0] ?? 0);
    const wait = Math.max(last('SELECT max(at) FROM sent') + RATE_WINDOW_MS, names.has('blocked') ? last('SELECT max(until) FROM blocked') : 0) - now;
    if (wait > 0) throw new AxalError('STATE_IN_USE', `an earlier version has sent requests in this window: stop it, and start again in ${seconds(wait)} seconds`);
    db.exec('DROP TABLE sent; DROP TABLE IF EXISTS blocked;');
  }
  if (found < VERSION) {
    for (const t of TABLES) if (!names.has(/^CREATE TABLE (\w+)/.exec(t)?.[1] ?? '') || t.includes('TABLE sent')) db.exec(t);
    db.prepare('INSERT INTO state (one, id) VALUES (1, ?)').run(randomUUID());
  }
  const there = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY sql").all().map((r) => String(r['sql']));
  if (there.join('\n') !== [...TABLES].sort().join('\n')) corrupt('the state file has another structure');
}

/** A limit on some of the requests of a group. */
type Count = readonly [where: string, values: readonly string[], max: number];
type Known = { policy: RatePolicy; digest: string };
/**
 * Rate and credential state in one SQLite file that all processes of a host open. The file holds the policy in force, so
 * a process with other numbers does not start, and one that runs while the policy changes sends nothing more. It holds
 * account ids, references and token ids, and no credential.
 */
export class SharedState implements RatePort, CredentialState {
  readonly identity: string;
  readonly #file: StateFile;
  readonly #clock: Clock;
  readonly #scopes = new Map<string, RateScope>();
  constructor(path: string, clock: Clock, policies: readonly RatePolicy[]) {
    const wanted = parseRatePolicies(policies).map((policy) => ({ policy, digest: ratePolicyDigest(policy) }));
    this.#clock = clock;
    this.#file = new StateFile(path, 'the shared state', VERSION, (db, found) => { prepare(db, found, clock.nowMs()); });
    try {
      // The file on the disk belongs to it, because a copy has the same id and counts for itself.
      this.identity = digestOf([this.#file.name, this.#file.sql('SELECT id FROM state').get()?.['id'] ?? corrupt('the state file has no identity')]);
      this.#file.atomic(() => { for (const k of wanted) this.#adopt(k); });
    } catch (error) { this.#file.close(); throw error; }
    for (const k of wanted) for (const s of k.policy.scopes) this.#scopes.set(`${s.accountId}/${s.environment}`, this.#scope(k, s));
  }

  #inForce(rateGroup: string): Known | null {
    const row = this.#file.sql('SELECT revision, digest, body FROM policy WHERE rate_group = ?').get(rateGroup);
    if (!row) return null;
    let policy: RatePolicy;
    try { policy = parseRatePolicy(JSON.parse(String(row['body']))); } catch { return corrupt('the policy in the state file cannot be read'); }
    const digest = digestOf(policy);
    if (digest !== row['digest'] || policy.revision !== row['revision'] || policy.rateGroup !== rateGroup) return corrupt('the policy in the state file was changed by hand');
    const covered = this.#file.sql('SELECT account, environment FROM covers WHERE rate_group = ? ORDER BY account, environment').all(rateGroup).map((r) => `${String(r['account'])}/${String(r['environment'])}`);
    if (covered.join() !== policy.scopes.map((s) => `${s.accountId}/${s.environment}`).join()) return corrupt('the places in the state file do not fit the policy');
    return { policy, digest };
  }
  #adopt({ policy, digest }: Known): void {
    const known = this.#inForce(policy.rateGroup), name = `the rate policy ${policy.rateGroup}`;
    if (!known) { this.#write({ policy, digest }); return; }
    if (known.policy.revision > policy.revision) throw new AxalError('RATE_POLICY_OUTDATED', `${name} is in force with a newer revision`);
    if (known.policy.revision < policy.revision) throw new AxalError('RATE_POLICY_CONFLICT', `${name} is in force with an older revision: change it with changeRatePolicy`);
    if (known.digest !== digest) throw new AxalError('RATE_POLICY_CONFLICT', `${name} is in force with the same revision and other values`);
  }
  #write({ policy, digest }: Known): void {
    this.#file.sql('INSERT INTO policy (rate_group, revision, digest, body, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (rate_group) DO UPDATE SET revision = excluded.revision, digest = excluded.digest, body = excluded.body, at = excluded.at')
      .run(policy.rateGroup, policy.revision, digest, canonicalize(policy), this.#clock.nowMs());
    this.#file.sql('DELETE FROM covers WHERE rate_group = ?').run(policy.rateGroup);
    for (const s of policy.scopes) {
      if (this.#file.sql('SELECT 1 FROM covers WHERE account = ? AND environment = ?').get(s.accountId, s.environment)) throw new AxalError('RATE_POLICY_CONFLICT', `the rate policy ${policy.rateGroup} covers an account and environment that belong to another group`);
      this.#file.sql('INSERT INTO covers (account, environment, rate_group) VALUES (?, ?, ?)').run(s.accountId, s.environment, policy.rateGroup);
    }
  }

  /** What stops the next request: a pause, or the request that has to leave the window before another one fits. */
  #wait(rateGroup: string, windowMs: number, counts: readonly Count[]): number {
    const now = this.#clock.nowMs();
    const number = (sql: string, ...values: (string | number)[]): number | null => { const row = this.#file.sql(sql).get(...values); return row ? Number(Object.values(row)[0]) : null; };
    const until = number('SELECT until FROM pause WHERE rate_group = ?', rateGroup) ?? 0;
    const newest = number('SELECT at FROM place WHERE rate_group = ? ORDER BY at DESC LIMIT 1', rateGroup) ?? 0;
    // Nobody can have sent a request in the future. The clock was set back, or somebody wrote into the file.
    if (newest > now + SKEW_MS || until > now + LONGEST_PAUSE_MS + SKEW_MS) return corrupt('the state file has a time in the future');
    return Math.max(0, until - now, ...counts.map(([where, values, max]) => {
      const at = number(`SELECT at FROM place WHERE rate_group = ? AND at > ?${where} ORDER BY at DESC LIMIT 1 OFFSET ?`, rateGroup, now - windowMs, ...values, max - 1);
      return at === null ? 0 : at + windowMs - now;
    }));
  }
  #scope({ policy, digest }: Known, { accountId, environment }: RatePolicy['scopes'][number]): RateScope {
    const { rateGroup, windowMs } = policy;
    const body = canonicalize(policy);
    const wait = (kind: RateKind, operationId: string): number => {
      const row = this.#file.sql(`SELECT revision, digest, body,
        (SELECT rate_group FROM covers WHERE account = ? AND environment = ?) AS binding
        FROM policy WHERE rate_group = ?`).get(accountId, environment, rateGroup);
      if (!row) return corrupt('the active rate policy is missing');
      if (row['revision'] !== policy.revision) throw new AxalError('RATE_POLICY_CHANGED', `the rate policy ${rateGroup} was changed while this process ran`);
      if (row['digest'] !== digest || row['body'] !== body || row['binding'] !== rateGroup) return corrupt('the active rate policy or its account binding was changed');
      return this.#wait(rateGroup, windowMs, [
        ['', [], policy.requestsPerWindow],
        ...(kind === 'graphql' ? [[" AND kind = 'graphql'", [], policy.graphqlPerWindow] as Count] : []),
        ...(kind === 'check' ? [] : [[' AND account = ? AND environment = ? AND operation = ?', [accountId, environment, operationId], policy.requestsPerOperation] as Count]),
      ]);
    };
    return Object.freeze({
      rateGroup, policyDigest: digest,
      waitMs: (kind: RateKind, operationId: string): number => { this.#file.assertSame(); return wait(kind, operationId); },
      reserve: (kind: RateKind, operationId: string): number => this.#file.atomic(() => {
        const ms = wait(kind, operationId), now = this.#clock.nowMs();
        if (ms > 0) return ms;
        this.#file.sql('DELETE FROM place WHERE rate_group = ? AND at <= ?').run(rateGroup, now - windowMs);
        this.#file.sql('INSERT INTO place (rate_group, account, environment, kind, operation, at) VALUES (?, ?, ?, ?, ?, ?)').run(rateGroup, accountId, environment, kind, operationId, now);
        return 0;
      }),
      block: (ms: number): void => { this.#file.atomic(() => { this.#file.sql('INSERT INTO pause (rate_group, until) VALUES (?, ?) ON CONFLICT (rate_group) DO UPDATE SET until = max(until, excluded.until)').run(rateGroup, this.#clock.nowMs() + Math.min(ms, LONGEST_PAUSE_MS)); }); },
    });
  }
  scope(accountId: string, environment: Environment): RateScope {
    return this.#scopes.get(`${accountId}/${environment}`) ?? (() => { throw new AxalError('RATE_POLICY_MISSING', `no rate policy of this host covers a target in ${environment}`); })();
  }

  /** Puts a new revision in force. See `changeRatePolicy`. */
  change(value: RatePolicy, from: string): void {
    const policy = parseRatePolicy(value);
    this.#file.atomic(() => {
      const known = this.#inForce(policy.rateGroup);
      if (!known || known.digest !== from) throw new AxalError('RATE_POLICY_CONFLICT', `the rate policy ${policy.rateGroup} in force is not the one that this change starts from`);
      if (policy.revision <= known.policy.revision) throw new AxalError('RATE_POLICY_CONFLICT', 'a change needs a higher revision');
      // One request in the window is enough to wait: under two policies in one window, nobody could say which limit held.
      const wait = this.#wait(policy.rateGroup, Math.max(policy.windowMs, known.policy.windowMs), [['', [], 1]]);
      if (wait > 0) throw new AxalError('RATE_POLICY_ACTIVE', `the window of ${policy.rateGroup} is in use: try again in ${seconds(wait)} seconds`);
      this.#write({ policy, digest: digestOf(policy) });
    });
  }
  /** For an operator: the policies that this process has, and what was sent under them. */
  report(): RateView[] {
    this.#file.assertSame();
    const now = this.#clock.nowMs();
    return [...new Map([...this.#scopes.values()].map((s) => [s.rateGroup, s])).values()].map((s) => {
      const { policy: p, digest } = this.#inForce(s.rateGroup) ?? corrupt('a policy is missing in the state file');
      const n = this.#file.sql("SELECT count(*) AS sent, count(*) FILTER (WHERE kind = 'check') AS checks, count(*) FILTER (WHERE kind = 'graphql') AS graphql FROM place WHERE rate_group = ? AND at > ?").get(p.rateGroup, now - p.windowMs);
      return { rateGroup: p.rateGroup, revision: p.revision, policyDigest: digest, windowMs: p.windowMs, requestsPerWindow: p.requestsPerWindow, sent: Number(n?.['sent']), checks: Number(n?.['checks']), graphql: Number(n?.['graphql']), waitMs: this.#wait(p.rateGroup, p.windowMs, [['', [], p.requestsPerWindow]]) };
    });
  }

  advance(ref: string, revision: number): boolean {
    return this.#file.atomic(() => {
      if (revision < this.revision(ref)) return false;
      this.#file.sql('INSERT INTO revision (ref, value) VALUES (?, ?) ON CONFLICT (ref) DO UPDATE SET value = excluded.value').run(ref, revision);
      return true;
    });
  }
  revision(ref: string): number { this.#file.assertSame(); return Number(this.#file.sql('SELECT value FROM revision WHERE ref = ?').get(ref)?.['value'] ?? 0); }
  revoke(tokenId: string): void { this.#file.atomic(() => { this.#file.sql('INSERT OR IGNORE INTO revoked (token, at) VALUES (?, ?)').run(tokenId, this.#clock.nowMs()); }); }
  isRevoked(tokenId: string): boolean { this.#file.assertSame(); return this.#file.sql('SELECT 1 FROM revoked WHERE token = ?').get(tokenId) !== undefined; }
  close(): void { this.#file.close(); }
}

/** The same rules for one process, without a file. Give the same object to the connector and to the credential host. */
export class MemoryRate extends SharedState {
  constructor(clock: Clock, policies: readonly RatePolicy[]) { super(':memory:', clock, policies); }
}

/**
 * For an operator, by hand: replaces `current` with `next` in the state file. It needs the policy in force, a higher
 * revision and a window without a request. Processes that still run with the old policy send nothing more.
 */
export function changeRatePolicy(path: string, clock: Clock, current: RatePolicy, next: RatePolicy): void {
  if (!existsSync(path)) throw new AxalError('STATE_UNAVAILABLE', 'there is no state file with this name');
  const state = new SharedState(path, clock, [current]);
  try { state.change(next, ratePolicyDigest(current)); } finally { state.close(); }
}
