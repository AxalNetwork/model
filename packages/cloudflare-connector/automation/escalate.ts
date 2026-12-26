import { AxalError, deriveId, digestOf, nowUtc, parseUtc, type Clock, type Database, type Migration } from '#shared';
import type { IncidentClass } from './classify.ts';
import type { ResourceId } from './detect.ts';
import { isLive, type Episode } from './supervisor.ts';

/** A role and never a person or an address. The project that installs this decides who has the role. */
export type Audience = 'on-call' | 'incident-lead' | 'owner';
/** Codes and aliases only. There is no field for text, so nothing from a log can be sent. */
export type Notice = {
  schemaVersion: 'axal.cloudflare.notice/1'; id: string; incident: string; subject: { kind: 'resource' } & ResourceId; class: IncidentClass;
  code: 'OPENED' | 'ESCALATED' | 'BLOCKED' | 'CLOSED' | 'HELD_BACK'; audience: Audience; level: number; /** For HELD_BACK: how many notices were not sent. */ count: number; at: string;
};
export type Receipt = { notice: string; digest: string; sink: 'memory'; signature: string };
/**
 * Takes a notice. `kind` is the literal `memory` on purpose, like the mock executor: there is no type
 * for a sink that reaches somebody. One needs its own issue, review and approval.
 */
export interface NoticeSink { readonly kind: 'memory'; put(notice: Notice): Receipt }
export type EscalationPolicy = {
  /** After this time without an answer of a person, the next audience hears of it. The first entry is told at once. */
  levels: readonly { audience: Audience; afterMs: number }[];
  /** An answer keeps an incident quiet for this long, and not for ever. */
  quietMs: number;
  /** More than this in an hour becomes one notice with a count. */
  maxPerHour: number;
};
export const ESCALATION: EscalationPolicy = { levels: [{ audience: 'on-call', afterMs: 0 }, { audience: 'incident-lead', afterMs: 15 * 60_000 }, { audience: 'owner', afterMs: 60 * 60_000 }], quietMs: 4 * 3_600_000, maxPerHour: 10 };

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'escalation', sql: `
  CREATE TABLE cf_notices (id TEXT PRIMARY KEY, incident TEXT NOT NULL, code TEXT NOT NULL, level INTEGER NOT NULL, at TEXT NOT NULL, notice TEXT NOT NULL, held INTEGER NOT NULL, receipt TEXT) STRICT;
  CREATE TABLE cf_answers (incident TEXT PRIMARY KEY, person TEXT NOT NULL, at TEXT NOT NULL) STRICT;
` }];

/** Decides who should hear what about the episodes of a supervisor. It opens, closes and changes no incident. */
export class Escalation {
  readonly #o: { db: Database; clock: Clock; sink: NoticeSink; verify: (r: Receipt) => boolean; policy: EscalationPolicy };
  constructor(options: { db: Database; clock: Clock; sink: NoticeSink; /** Checks the signature of the sink. */ verify: (r: Receipt) => boolean; policy?: EscalationPolicy }) {
    if (options.sink.kind !== 'memory') throw new AxalError('LIVE_NOTIFICATION_DISABLED', 'only a memory sink is allowed');
    const policy = options.policy ?? ESCALATION;
    if (policy.levels.length === 0 || policy.levels[0]?.afterMs !== 0 || policy.levels.some((l, i) => i > 0 && l.afterMs <= (policy.levels[i - 1]?.afterMs ?? 0)) || policy.maxPerHour < 1) throw new AxalError('POLICY_INVALID', 'the first level starts at once, and each later one after the one before');
    this.#o = { ...options, policy }; options.db.migrate('cloudflare_escalation', MIGRATIONS);
  }

  /** A person has seen it. A tool or a model cannot make an incident quiet. */
  acknowledge(incident: string, person: string): void {
    if (!/^human:[\w.-]+$/.test(person)) throw new AxalError('HUMAN_REQUIRED', 'only a person can answer');
    if (!this.#o.db.get("SELECT id FROM cf_notices WHERE incident = ? AND code = 'OPENED'", [incident])) throw new AxalError('NOT_FOUND', 'nobody was told about this incident');
    this.#o.db.run('INSERT OR REPLACE INTO cf_answers VALUES (?, ?, ?)', [incident, person, nowUtc(this.#o.clock)]);
  }

  /** Call it as often as you like. The same moment never gives a notice twice, also after a restart. */
  tick(episodes: readonly Episode[]): Notice[] {
    const { db, clock, policy } = this.#o; const now = clock.nowMs(); const made: Notice[] = [];
    for (const e of episodes) {
      const told = db.all('SELECT code, level, at FROM cf_notices WHERE incident = ? ORDER BY rowid', [e.episode]); const opened = told.find((r) => r['code'] === 'OPENED');
      if (!isLive(e.state)) {
        // "It is over" goes only to people who heard that it began.
        if (opened && e.state === 'closed') this.#add(made, e, 'CLOSED', 0, String(e.state));
        continue;
      }
      if (!opened) { this.#add(made, e, 'OPENED', 0, 'open'); continue; }
      if (e.state === 'blocked') this.#add(made, e, 'BLOCKED', 1, e.reason ?? '');
      const answer = db.get('SELECT at FROM cf_answers WHERE incident = ?', [e.episode]); const quietUntil = answer ? parseUtc(String(answer['at'])) + policy.quietMs : null;
      if (quietUntil !== null && now < quietUntil) continue;
      // After a quiet time the ladder starts again from there.
      const since = quietUntil ?? parseUtc(String(opened['at'])); const round = answer ? String(answer['at']) : 'first';
      policy.levels.forEach((l, level) => { if ((level > 0 || quietUntil !== null) && now - since >= l.afterMs) this.#add(made, e, 'ESCALATED', level, round); });
    }
    this.flush();
    return made;
  }

  /** Hands waiting notices to the sink. One without a valid receipt stays waiting. */
  flush(): number {
    const { db, sink, verify } = this.#o;
    for (const row of db.all('SELECT id, notice FROM cf_notices WHERE held = 0 AND receipt IS NULL ORDER BY rowid')) {
      const notice = JSON.parse(String(row['notice'])) as Notice; let receipt: Receipt;
      try { receipt = sink.put(notice); if (receipt.notice !== notice.id || receipt.digest !== digestOf(notice) || receipt.sink !== 'memory' || verify(receipt) !== true) break; } catch { break; }
      db.run('UPDATE cf_notices SET receipt = ? WHERE id = ?', [JSON.stringify(receipt), notice.id]);
    }
    return Number(db.get('SELECT count(*) AS n FROM cf_notices WHERE held = 0 AND receipt IS NULL')?.['n']);
  }

  #add(made: Notice[], e: Episode, code: Notice['code'], level: number, once: string): void {
    const { db, clock, policy } = this.#o; const id = deriveId('art', 'cloudflare-notice', e.episode, code, level, once);
    if (db.get('SELECT id FROM cf_notices WHERE id = ?', [id])) return;
    const { account, resource, environment } = e.incident; const at = nowUtc(clock);
    const notice = (over: Partial<Notice> = {}): Notice => ({ schemaVersion: 'axal.cloudflare.notice/1', id, incident: e.episode, subject: { kind: 'resource', account, resource, environment }, class: e.incident.class, code, audience: policy.levels[level]?.audience ?? policy.levels.at(-1)?.audience ?? 'owner', level, count: 1, at, ...over });
    const put = (n: Notice, held: boolean): void => { db.run('INSERT OR REPLACE INTO cf_notices VALUES (?, ?, ?, ?, ?, ?, ?, NULL)', [n.id, n.incident, n.code, n.level, n.at, JSON.stringify(n), held ? 1 : 0]); };
    db.transaction(() => {
      const hour = at.slice(0, 13); const sent = Number(db.get("SELECT count(*) AS n FROM cf_notices WHERE held = 0 AND code <> 'HELD_BACK' AND substr(at, 1, 13) = ?", [hour])?.['n']);
      if (sent < policy.maxPerHour) { put(notice(), false); made.push(notice()); return; }
      // Held back is not lost: it is stored, and one notice says how many there are. The count grows until the sink has it.
      put(notice(), true); const held = Number(db.get('SELECT count(*) AS n FROM cf_notices WHERE held = 1 AND substr(at, 1, 13) = ?', [hour])?.['n']);
      const summary = notice({ id: deriveId('art', 'cloudflare-notice', 'held', hour, held === 1 ? 1 : Math.floor(Math.log2(held)) + 1), code: 'HELD_BACK', count: held, audience: 'incident-lead', level: 1 });
      if (!db.get('SELECT id FROM cf_notices WHERE id = ?', [summary.id])) { put(summary, false); made.push(summary); }
    });
  }
}
