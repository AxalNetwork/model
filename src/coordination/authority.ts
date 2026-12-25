import { AxalError, nowUtc, type Clock, type Database, type Decision, type Migration } from '#shared';
import { assertMessage, refusalOf, type RemoteConfig, type Rules } from './contracts.ts';

export type Plane = 'authority' | 'evidence';

/**
 * Ties a database file to one project and one plane. A file made for evidence can never be opened as
 * authority, so a writer of evidence has nowhere to write a permission.
 */
export function claimNamespace(db: Database, project: string, plane: Plane): void {
  db.migrate('coordination_namespace', [{ id: 1, name: 'namespace', sql: 'CREATE TABLE coordination_namespace (only INTEGER PRIMARY KEY CHECK (only = 1), project TEXT NOT NULL, plane TEXT NOT NULL) STRICT' }]);
  db.transaction(() => {
    const row = db.get('SELECT project, plane FROM coordination_namespace');
    if (!row) db.run('INSERT INTO coordination_namespace VALUES (1, ?, ?)', [project, plane]);
    else if (row['project'] !== project || row['plane'] !== plane) throw new AxalError('NAMESPACE_DENIED', `this database holds another namespace, not ${plane}`);
  });
}

/** What the receiver asks before it accepts a state change. Any error means no. */
export interface ApprovalView { isCurrent(approvalDigest: string): boolean }

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'authority', sql: `
  CREATE TABLE coordination_approvals (digest TEXT PRIMARY KEY, decision TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT) STRICT;
  CREATE TABLE coordination_switch (only INTEGER PRIMARY KEY CHECK (only = 1), config TEXT, decision TEXT, expires_at TEXT, reason TEXT NOT NULL, at TEXT NOT NULL, stopped_at TEXT) STRICT;
` }];

/**
 * The authority plane: which approvals are current, and whether anything remote may run. It is filled
 * from decisions, never from a message. Remote work is off until a decision approves an exact config.
 */
export class AuthorityLedger implements ApprovalView {
  readonly #db: Database;
  readonly #rules: Rules;
  readonly #project: string;
  constructor(db: Database, project: string, rules: Rules) {
    claimNamespace(db, project, 'authority');
    db.migrate('coordination_authority', MIGRATIONS);
    this.#db = db;
    this.#rules = rules;
    this.#project = project;
  }
  get #clock(): Clock { return this.#rules.clock; }

  /** Lists the approval of a task, so that its envelopes can be checked. `subject` is what was approved. */
  recordApproval(decision: Decision, subject: { id: string; digest: string; project: string }, action: string): void {
    this.#check(decision, subject, action);
    this.#db.run('INSERT INTO coordination_approvals VALUES (?, ?, ?, NULL) ON CONFLICT (digest) DO NOTHING', [decision.digest, JSON.stringify(decision), String(decision.expiresAt)]);
  }
  /** Also holds for an approval that is not listed yet: messages can arrive in any order. */
  revoke(approvalDigest: string): void {
    const now = nowUtc(this.#clock);
    this.#db.run("INSERT INTO coordination_approvals VALUES (?, '', ?, ?) ON CONFLICT (digest) DO UPDATE SET revoked_at = excluded.revoked_at WHERE revoked_at IS NULL", [approvalDigest, now, now]);
  }
  isCurrent(approvalDigest: string): boolean {
    const row = this.#db.get('SELECT * FROM coordination_approvals WHERE digest = ?', [approvalDigest]);
    return row !== undefined && row['revoked_at'] === null && nowUtc(this.#clock) < String(row['expires_at']) && this.#authentic(row['decision']);
  }

  /** A decision must be newer than the last stop and than the active one. An earlier approval brings nothing back. */
  enable(config: RemoteConfig, decision: Decision): void {
    assertMessage('RemoteConfig', config, this.#project);
    this.#check(decision, config, 'coordination.enable');
    const row = this.#db.get('SELECT stopped_at, decision FROM coordination_switch');
    const stopped = row?.['stopped_at'];
    if (typeof stopped === 'string' && decision.createdAt <= stopped) throw new AxalError('REAUTHORIZATION_REQUIRED', 'the decision is older than the last stop');
    const active = typeof row?.['decision'] === 'string' ? JSON.parse(row['decision']) as Decision : null;
    if (active && (decision.createdAt < active.createdAt || (decision.createdAt === active.createdAt && decision.subject.digest !== active.subject.digest))) throw new AxalError('REAUTHORIZATION_REQUIRED', 'the decision is not newer than the active one');
    this.#set({ config, decision }, 'ENABLED', typeof stopped === 'string' ? stopped : null);
  }
  /** Anyone may stop. Stopping needs no approval and works twice. */
  stop(reasonCode: string): void { this.#set(null, reasonCode, nowUtc(this.#clock)); }

  /** The approved config. Null when remote work is off, its approval ended, or its state cannot be read. */
  remote(): RemoteConfig | null {
    try {
      const row = this.#db.get('SELECT * FROM coordination_switch');
      if (typeof row?.['config'] !== 'string' || nowUtc(this.#clock) >= String(row['expires_at']) || !this.#authentic(row['decision'])) return null;
      return assertMessage('RemoteConfig', JSON.parse(row['config']), this.#project);
    } catch { return null; }
  }

  #authentic(stored: unknown): boolean { return typeof stored === 'string' && this.#rules.deciders.isAuthentic(JSON.parse(stored) as Decision) === true; }
  #check(decision: Decision, subject: { id: string; digest: string; project: string }, action: string): void {
    const refusal = subject.project === this.#project ? refusalOf(this.#rules, decision, subject, action) : 'PROJECT_MISMATCH';
    if (refusal) throw new AxalError(refusal, `the decision does not cover ${action}`);
  }
  #set(on: { config: RemoteConfig; decision: Decision } | null, reason: string, stoppedAt: string | null): void {
    this.#db.run('INSERT OR REPLACE INTO coordination_switch VALUES (1, ?, ?, ?, ?, ?, ?)',
      [on ? JSON.stringify(on.config) : null, on ? JSON.stringify(on.decision) : null, on?.decision.expiresAt ?? null, reason, nowUtc(this.#clock), stoppedAt]);
  }
}
