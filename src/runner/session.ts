/**
 * Bounded repair (#17, #12). Somebody proposes changes, at most a fixed number of them, within one time and one budget. Each
 * is tried, and one that passes is judged outside its process. The money for an attempt is held before it starts, and the
 * register keeps what was tried, so a crash neither repeats work nor makes it free. A repair found here is a proposal: it
 * still needs a review by somebody else.
 */
import { AxalError, canonicalize, digestOf, nowUtc, type Clock, type Database, type Migration, type Sha256Digest } from '#shared';
import type { BudgetPort } from '../ledger/index.ts';
import type { Judgement } from './judge.ts';
import { changeDigest, type ChangeSet } from './tree.ts';
import type { TrialManifest } from './trial.ts';

export interface RepairLimits { maxAttempts: number; maxWallMs: number; currency: string; /** Held for each attempt. */ maxMicrosPerAttempt: number }
/** What a proposer learns about the attempt before: verdicts and codes. No test name, question, answer or output. */
export interface AttemptFeedback { trial: string; judge: string | null; codes: string[] }
export interface Proposer { propose(input: { attempt: number; previous: AttemptFeedback | null }, signal: AbortSignal): Promise<{ change: ChangeSet; /** Null if it is not known. */ costMicros: number | null }> }
export interface RepairTools {
  /** The database of the ledger behind `budget`, so that a hold and its attempt are written together or not at all. */
  db: Database; clock: Clock; budget: BudgetPort; proposer: Proposer;
  trial(change: ChangeSet, signal: AbortSignal): Promise<Pick<TrialManifest, 'verdict' | 'issues' | 'digests'>>;
  judge(change: ChangeSet, signal: AbortSignal): Promise<Pick<Judgement, 'verdict' | 'issues' | 'digests'>>;
  signal?: AbortSignal;
}
export type RepairEnd =
  | 'proposed'          // a change passed the trial and the judge
  | 'exhausted'         // no attempt is left
  | 'no_progress'       // the same change came again
  | 'case_invalid'      // the case itself shows no defect, or the code may not run
  | 'budget_refused' | 'cost_unknown' | 'cost_exceeded' | 'timeout' | 'cancelled'
  | 'proposer_failed'   // it broke off, so what it cost is unknown
  | 'interrupted';      // the process ended during an attempt
export interface RepairAttempt { attempt: number; change: Sha256Digest | null; feedback: AttemptFeedback | null; costMicros: number | null }
export interface RepairResult {
  sessionId: string; end: RepairEnd; attempts: RepairAttempt[]; /** Null as soon as one attempt has an unknown cost. */ costMicros: number | null;
  /** Digest of the change that passed. The change itself is in `change` only in the process that found it. */ proposal: Sha256Digest | null; change: ChangeSet | null; needsReview: true;
}

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'repair sessions', sql: `
  CREATE TABLE repair_events (sequence INTEGER PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('opened', 'started', 'finished', 'ended')), attempt INTEGER NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (session, kind, attempt)) STRICT;
  CREATE TRIGGER repair_events_no_update BEFORE UPDATE ON repair_events BEGIN SELECT RAISE(ABORT, 'the register is append-only'); END;
  CREATE TRIGGER repair_events_no_delete BEFORE DELETE ON repair_events BEGIN SELECT RAISE(ABORT, 'the register is append-only'); END;
` }];
const whole = (n: number, max: number): boolean => Number.isSafeInteger(n) && n > 0 && n <= max;
const LATE = new AxalError('REPAIR_CLOSED', 'another process closed this session');
/** These say something about the case or the machine. Another change would meet the same. */
const HOPELESS = new Set(['refused', 'baseline_broken', 'not_reproduced', 'plan_invalid']);

/**
 * Runs a session, or tells how it ended. The same id with the same case never starts a second time: a session that ended gives
 * its result again, and one that was cut off ends as `interrupted`, with the cost of the open attempt unknown.
 */
export async function repairSession(request: { sessionId: string; taskId: string; /** Digest of the case and its judge. */ subject: Sha256Digest; limits: RepairLimits }, tools: RepairTools): Promise<RepairResult> {
  const { sessionId, taskId, subject, limits: l } = request, { db, clock, budget } = tools;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(sessionId) || !whole(l.maxAttempts, 20) || !whole(l.maxWallMs, 6 * 3_600_000) || !whole(l.maxMicrosPerAttempt, Number.MAX_SAFE_INTEGER)) throw new AxalError('REPAIR_INVALID', 'a session needs an id, and limits on attempts, time and money');
  db.migrate('repair', MIGRATIONS);
  const record = (kind: string, attempt: number, body: unknown): void => { db.run('INSERT INTO repair_events (session, kind, attempt, at, body) VALUES (?, ?, ?, ?, ?)', [sessionId, kind, attempt, nowUtc(clock), canonicalize(body)]); };
  const events = (kind: string): { attempt: number; body: any }[] => db.all('SELECT attempt, body FROM repair_events WHERE session = ? AND kind = ? ORDER BY sequence', [sessionId, kind]).map((r) => ({ attempt: Number(r['attempt']), body: JSON.parse(String(r['body'])) }));
  const holdKey = (attempt: number): string => `repair:${sessionId}:${attempt}`;
  let found: ChangeSet | null = null;
  const result = (): RepairResult => {
    const attempts = events('finished').map((e): RepairAttempt => ({ attempt: e.attempt, ...e.body })), { end, proposal } = events('ended')[0]!.body as { end: RepairEnd; proposal: Sha256Digest | null };
    return { sessionId, end, attempts, costMicros: attempts.reduce<number | null>((sum, a) => (sum === null || a.costMicros === null ? null : sum + a.costMicros), 0), proposal, change: found, needsReview: true };
  };
  /** A process that was only slow finds that another one closed its session. It writes nothing more. */
  const mine = (): void => { if (events('ended').length) throw LATE; };
  /** What an attempt cost is written down together with the end of its hold, so neither exists without the other. */
  const finish = (attempt: number, change: Sha256Digest | null, feedback: AttemptFeedback | null, costMicros: number | null): void => {
    db.transaction(() => { mine(); budget.settle(holdKey(attempt), costMicros); record('finished', attempt, { change, feedback, costMicros }); });
  };
  const over = (end: RepairEnd, proposal: Sha256Digest | null = null): RepairResult => { db.transaction(() => { mine(); record('ended', 0, { end, proposal }); }); return result(); };

  const opening = { taskId, subject, limits: l };
  const cut = db.transaction((): 'new' | 'ended' | 'open' => {
    const known = events('opened')[0];
    if (!known) { record('opened', 0, opening); return 'new'; }
    if (digestOf(known.body) !== digestOf(opening)) throw new AxalError('REPAIR_CONFLICT', 'this session was opened for another case or with other limits');
    return events('ended').length ? 'ended' : 'open';
  });
  if (cut === 'ended') return result();
  if (cut === 'open') {
    const done = new Set(events('finished').map((e) => e.attempt));
    for (const { attempt } of events('started')) if (!done.has(attempt)) finish(attempt, null, null, null);
    return over('interrupted');
  }

  // One clock for the whole session, however many attempts it has.
  const until = clock.nowMs() + l.maxWallMs, timer = new AbortController(), alarm = setTimeout(() => timer.abort(), l.maxWallMs);
  const signal = AbortSignal.any([timer.signal, ...(tools.signal ? [tools.signal] : [])]);
  const stopped = (): RepairEnd | null => (tools.signal?.aborted ? 'cancelled' : timer.signal.aborted || clock.nowMs() >= until ? 'timeout' : null);
  /** Somebody who takes no notice of the signal is not waited for. */
  const within = <T>(work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const leave = (): void => reject(new Error('stopped'));
    if (signal.aborted) leave(); else signal.addEventListener('abort', leave, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
  const tried = new Set<string>();
  let previous: AttemptFeedback | null = null;
  try {
    for (let attempt = 1; attempt <= l.maxAttempts; attempt++) {
      const early = stopped();
      if (early) return over(early);
      const held = db.transaction(() => {
        mine();
        const answer = budget.reserve({ key: holdKey(attempt), taskId, currency: l.currency, micros: l.maxMicrosPerAttempt });
        if (answer.ok) record('started', attempt, {});
        return answer.ok;
      });
      if (!held) return over('budget_refused');
      let proposed: Awaited<ReturnType<Proposer['propose']>>;
      try { proposed = await within(tools.proposer.propose({ attempt, previous }, signal)); } catch { finish(attempt, null, null, null); return over(stopped() ?? 'proposer_failed'); }
      const { change } = proposed, cost = Number.isSafeInteger(proposed.costMicros) && proposed.costMicros! >= 0 ? proposed.costMicros : null, id = changeDigest(change);
      const settle = (feedback: AttemptFeedback | null): RepairEnd | null => { finish(attempt, id, feedback, cost); return cost === null ? 'cost_unknown' : cost > l.maxMicrosPerAttempt ? 'cost_exceeded' : null; };
      if (tried.has(id)) return over(settle(null) ?? 'no_progress');
      tried.add(id);
      let trial: Awaited<ReturnType<RepairTools['trial']>>, judged: Awaited<ReturnType<RepairTools['judge']>> | null = null;
      try {
        trial = await within(tools.trial(change, signal));
        if (trial.verdict === 'repaired') judged = await within(tools.judge(change, signal));
      } catch (error) {
        const end = settle(null) ?? stopped();
        if (end) return over(end);
        over('case_invalid');
        throw error;
      }
      // Both have to speak about this change. An answer about another one is none.
      if (trial.digests.change !== id || (judged && judged.digests.change !== id)) { settle(null); over('case_invalid'); throw new AxalError('REPAIR_OTHER_CHANGE', 'the trial or the judge spoke about another change'); }
      previous = { trial: trial.verdict, judge: judged?.verdict ?? null, codes: [...new Set([...trial.issues, ...(judged?.issues ?? [])].map((i) => i.code))].sort() };
      const end = settle(previous) ?? stopped();
      if (end) return over(end);
      if (HOPELESS.has(trial.verdict) || (judged && HOPELESS.has(judged.verdict))) return over('case_invalid');
      if (trial.verdict === 'repaired' && judged?.verdict === 'repaired') { found = change; return over('proposed', id); }
    }
    return over('exhausted');
  } catch (error) {
    if (error === LATE) { found = null; return result(); }
    throw error;
  } finally { clearTimeout(alarm); }
}
