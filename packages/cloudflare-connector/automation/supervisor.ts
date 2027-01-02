import { AxalError, deriveId, nowUtc, parseUtc, type Clock, type Database, type Decision, type Migration } from '#shared';
import { refusalOf, type Rules } from '../../../src/coordination/index.ts';
import type { EvidenceItem } from '../../../src/diagnosis/index.ts';
import type { ReleaseHistory } from '../observations/index.ts';
import { preview, type MockExecutor, type OperationEngine, type Plan } from '../operations/index.ts';
import { alarmKey, type Incident } from './classify.ts';
import { resourceKey, type Verdict } from './detect.ts';
import { ACTIONS, propose, type Proposal } from './propose.ts';
import { recoveryOf, type Recovery } from './recovery.ts';
import type { IncidentTimeline, TimelineEntry } from './timeline.ts';

/** No setting turns this on. A change here is a decision of the owner under #40 and needs its own review. */
export const AUTONOMOUS_EXECUTION = false as const;

/**
 * open -> proposed -> approved -> executing -> verifying -> closed
 * A proposal without a change waits for a person at `proposed` and closes when the signal is normal again.
 */
export type IncidentState = 'open' | 'proposed' | 'approved' | 'executing' | 'verifying' | 'closed' | 'rejected' | 'expired' | 'blocked';
const LIVE: readonly IncidentState[] = ['open', 'proposed', 'approved', 'executing', 'verifying', 'blocked'];
const NEXT: Record<IncidentState, readonly IncidentState[]> = {
  open: ['proposed', 'closed', 'blocked'], proposed: ['approved', 'rejected', 'expired', 'closed', 'blocked'], approved: ['executing', 'expired', 'blocked'], executing: ['verifying', 'blocked'],
  verifying: ['closed', 'blocked'], closed: [], rejected: [], expired: [], blocked: ['closed'],
};
export type Episode = { episode: string; state: IncidentState; incident: Incident; proposal: Proposal | null; plan: Plan | null; executedAt: string | null; reason: string | null; repeats: number };

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'automation', sql: `
  CREATE TABLE cf_episodes (episode TEXT PRIMARY KEY, incident_id TEXT NOT NULL, state TEXT NOT NULL, incident TEXT NOT NULL, proposal TEXT, plan TEXT, decision TEXT, executed_at TEXT, reason TEXT, repeats INTEGER NOT NULL, opened_at TEXT NOT NULL) STRICT;
  CREATE UNIQUE INDEX cf_one_open ON cf_episodes (incident_id) WHERE state NOT IN ('closed','rejected','expired');
  CREATE TABLE cf_timeline (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, entry TEXT NOT NULL, sent INTEGER NOT NULL) STRICT;
` }, { id: 2, name: 'approved-scope', sql: 'CREATE TABLE cf_episode_scope (episode TEXT PRIMARY KEY REFERENCES cf_episodes(episode), scope TEXT) STRICT;' }];

export type SupervisorOptions = {
  db: Database; clock: Clock; rules: Rules; engine: OperationEngine; port: MockExecutor; timeline: IncidentTimeline;
  /** Upper bound for changes in 24 hours over all incidents. */
  maxChangesPerDay?: number;
};

/** Leads each incident through people. It proposes and checks, and it never decides. */
export class Supervisor {
  readonly #o: Required<SupervisorOptions>;
  constructor(options: SupervisorOptions) { this.#o = { maxChangesPerDay: 3, ...options }; this.#o.db.migrate('cloudflare_automation', MIGRATIONS); }

  /** Takes in the incidents of one round. A repeated alarm updates its open incident and starts nothing new. */
  take(incidents: readonly Incident[]): Episode[] {
    const { db, clock } = this.#o;
    const out = incidents.map((incident) => db.transaction(() => {
      const open = db.get("SELECT * FROM cf_episodes WHERE incident_id = ? AND state NOT IN ('closed','rejected','expired')", [incident.id]);
      if (open) {
        const episode = String(open['episode']);
        // Once people look at a proposal, the evidence under it stays as they saw it.
        const seen = JSON.parse(String(open['incident'])) as Incident; const alarms = new Map(seen.alarms.map((a) => [alarmKey(a), a]));
        // A new alarm joins the ones that have to be normal before the incident can close.
        for (const a of incident.alarms) { const old = alarms.get(alarmKey(a)); if (!old || old.until < a.until) alarms.set(alarmKey(a), a); }
        const merged = [...alarms.values()].sort((a, b) => (alarmKey(a) < alarmKey(b) ? -1 : 1));
        db.run('UPDATE cf_episodes SET incident = ? WHERE episode = ?', [JSON.stringify({ ...(open['state'] === 'open' ? incident : seen), alarms: merged }), episode]);
        db.run('UPDATE cf_episodes SET repeats = repeats + 1 WHERE episode = ?', [episode]);
        this.#note(episode, 'repeated', incident.class, incident.supporting);
        return this.get(episode);
      }
      const episode = deriveId('art', 'cloudflare-episode', incident.id, nowUtc(clock));
      db.run("INSERT INTO cf_episodes VALUES (?, ?, 'open', ?, NULL, NULL, NULL, NULL, NULL, 0, ?)", [episode, incident.id, JSON.stringify(incident), nowUtc(clock)]);
      this.#note(episode, 'detected', `${incident.class}:${incident.basis}`, incident.supporting);
      return this.get(episode);
    }));
    this.flush();
    return out;
  }

  /** Writes the proposal. For a change, `plan` turns the wish into an exact plan that a person can approve. */
  async propose(episode: string, previousArtifact: string | null, plan: (p: Proposal) => Promise<Plan>): Promise<Episode> {
    const now = this.#at(episode, 'open');
    const diagnosis = this.#o.timeline.diagnosis(episode);
    const proposal = propose(now.incident, { clock: this.#o.clock, diagnosis, previousArtifact });
    const exact = proposal.change ? await plan(proposal) : null;
    if (exact && (JSON.stringify(exact.change) !== JSON.stringify(proposal.change) || exact.target.environment !== 'development' || exact.target.account !== now.incident.account || exact.target.resource !== now.incident.resource)) throw new AxalError('PLAN_MISMATCH', 'the plan does something else than the proposal says');
    if (exact) { const look = await preview(exact, this.#o.port); if (look.verdict === 'blocked') return this.#move(episode, 'blocked', `PREVIEW:${look.blockers[0] ?? 'UNKNOWN'}`, 'blocked'); }
    this.#o.db.transaction(() => {
      this.#o.db.run('UPDATE cf_episodes SET proposal = ?, plan = ? WHERE episode = ?', [JSON.stringify(proposal), exact ? JSON.stringify(exact) : null, episode]);
      if (diagnosis) this.#note(episode, 'diagnosed', diagnosis.verdict, []);
      this.#set(episode, 'proposed', null, 'proposed', proposal.action);
    });
    this.flush();
    return this.get(episode);
  }

  /** A person's answer to the exact plan. Without a plan there is nothing to approve. A "no" also counts after a "yes". */
  decide(episode: string, decision: Decision): Episode {
    if (decision.outcome === 'denied') { const at = this.get(episode); if (['approved', 'executing', 'verifying'].includes(at.state)) return this.#object(at, decision); }
    const now = this.#at(episode, 'proposed');
    const subject = now.plan ?? null;
    if (!subject || !now.proposal) throw new AxalError('NOTHING_TO_APPROVE', 'this proposal changes nothing');
    // A "no" is always welcome. A "yes" during a stop would only wait for the moment somebody lifts it.
    if (decision.outcome !== 'denied' && this.#stopped(subject.project)) throw new AxalError('STOPPED', 'everything is stopped, so nothing can be approved');
    if (this.#late(now)) return this.#move(episode, 'expired', 'PROPOSAL_EXPIRED', 'expired');
    if (decision.outcome === 'denied') {
      if (decision.actor.type !== 'human' || decision.subject.digest !== subject.digest || this.#o.rules.deciders.isAuthentic(decision) !== true) throw new AxalError('NOT_AUTHENTIC', 'the answer does not belong to this plan');
      return this.#move(episode, 'rejected', 'REJECTED', 'rejected', 'REJECTED', decision.digest);
    }
    const refusal = refusalOf(this.#o.rules, decision, subject, subject.approval.action) ?? (decision.actor.type === 'human' ? null : 'HUMAN_REQUIRED');
    if (refusal) throw new AxalError(refusal, 'the decision does not cover this plan');
    this.#o.db.run('UPDATE cf_episodes SET decision = ? WHERE episode = ?', [JSON.stringify(decision), episode]);
    this.#o.db.run('INSERT OR REPLACE INTO cf_episode_scope VALUES (?, ?)', [episode, this.#o.engine.scopeNow()]);
    return this.#move(episode, 'approved', null, 'approved', subject.change.kind, decision.digest);
  }

  /** Good numbers do not make up for an approval that somebody took back. A change that stands on none needs a person. */
  #approvalGone(now: Episode): string | null {
    const plan = now.plan as Plan | null; if (plan === null || now.executedAt === null || !['verifying', 'blocked'].includes(now.state)) return null;
    return this.#o.engine.result(plan.id).state === 'succeeded' ? this.#o.engine.withdrawn(plan.id) : null;
  }

  /** Two people disagree, so the change does not go on. A finished one stays, and a person has to look at it. */
  #object(now: Episode, decision: Decision): Episode {
    this.#o.engine.object(now.plan as Plan, decision);
    if (now.state === 'executing') return now; // The next `execute` takes back what was done.
    return this.#move(now.episode, 'blocked', 'APPROVAL_DISPUTED', 'blocked', 'APPROVAL_DISPUTED', decision.digest);
  }

  /** Runs the approved plan in the mock. After a crash, calling it again continues the same operation. */
  async execute(episode: string): Promise<Episode> {
    const now = this.get(episode);
    if (now.state !== 'approved' && now.state !== 'executing') throw new AxalError('STATE_CONFLICT', `an incident that is ${now.state} has nothing to run`);
    const plan = now.plan as Plan; const decision = JSON.parse(String(this.#row(episode)['decision'])) as Decision;
    if (now.state === 'approved') {
      if (this.#late(now)) return this.#move(episode, 'expired', 'PROPOSAL_EXPIRED', 'expired');
      // The person agreed to a change under the grants of that moment. With other grants the question is a new one.
      const then = this.#o.db.get('SELECT scope FROM cf_episode_scope WHERE episode = ?', [episode])?.['scope'] ?? null;
      if (then !== this.#o.engine.scopeNow()) return this.#move(episode, 'blocked', 'SCOPE_CHANGED', 'blocked');
      if (this.#changesToday() >= this.#o.maxChangesPerDay) return this.#move(episode, 'blocked', 'DAILY_LIMIT', 'blocked');
      try { this.#o.engine.submit(plan, decision); } catch (error) { return this.#move(episode, 'blocked', codeOf(error), 'blocked'); }
      this.#o.db.run('UPDATE cf_episodes SET executed_at = ? WHERE episode = ?', [nowUtc(this.#o.clock), episode]);
      this.#move(episode, 'executing', null, 'executed', `${plan.change.kind}:started`);
    }
    const result = await this.#o.engine.run(plan.id);
    if (result.state === 'running' || result.state === 'unknown') return this.get(episode);
    // The clock for new evidence starts when the change has ended, not when it began. One that was taken back or got stuck is a change as well.
    if (result.state !== 'refused' && result.finishedAt !== null) this.#o.db.run('UPDATE cf_episodes SET executed_at = ? WHERE episode = ?', [result.finishedAt, episode]);
    if (result.state !== 'succeeded') return this.#move(episode, 'blocked', result.reason ?? result.state, result.state === 'recovered' ? 'recovered' : 'blocked');
    return this.#move(episode, 'verifying', null, 'executed', `${plan.change.kind}:complete`);
  }

  /**
   * Closes an incident when later evidence shows that its signal is normal. Old, missing or mixed
   * evidence closes nothing. After a change, the window must lie after it and be about the live version.
   */
  verify(episode: string, verdicts: readonly Verdict[], releases: Readonly<Record<string, ReleaseHistory>> = {}): Episode {
    const now = this.get(episode); const taken = this.#approvalGone(now);
    if (taken !== null) return now.state === 'blocked' && now.reason === taken ? now : this.#move(episode, 'blocked', taken, 'blocked');
    if (!['open', 'proposed', 'verifying', 'blocked'].includes(now.state)) throw new AxalError('STATE_CONFLICT', `an incident that is ${now.state} cannot be verified`);
    const r = this.recovery(episode, verdicts, releases);
    const written = this.#o.db.transaction(() => {
      // Another process can have added an alarm since the look. Then the answer is about an incident that is no more.
      if (JSON.stringify(this.get(episode)) !== JSON.stringify(now)) return false;
      if (r.state === 'not_recovered') this.#remember(now, r);
      if (r.state === 'not_recovered' && now.state === 'verifying') this.#set(episode, 'blocked', 'NOT_REPAIRED', 'blocked', 'NOT_REPAIRED');
      if (r.state === 'recovered') this.#set(episode, 'closed', null, 'closed', 'EVERY_SIGNAL_NORMAL');
      return true;
    });
    if (!written) return this.verify(episode, verdicts, releases);
    this.flush(); return this.get(episode);
  }
  /** A bad hour that was seen stays seen. Only a later one can show that the signal is normal. */
  #remember(now: Episode, r: Recovery): void {
    const bad = new Map(r.alarms.map((a) => [a.alarm, a.state === 'anomaly' ? a.windowTo : null]));
    const alarms = now.incident.alarms.map((a) => { const to = bad.get(alarmKey(a)) ?? null; return to === null ? a : { ...a, until: to }; });
    this.#o.db.run('UPDATE cf_episodes SET incident = ? WHERE episode = ?', [JSON.stringify({ ...now.incident, alarms }), now.episode]);
  }
  /** What `verify` would find, and what is still missing. It changes nothing. */
  recovery(episode: string, verdicts: readonly Verdict[], releases: Readonly<Record<string, ReleaseHistory>> = {}): Recovery {
    const now = this.get(episode); const key = resourceKey(now.incident);
    const started = this.#o.db.get("SELECT min(json_extract(entry, '$.at')) AS at FROM cf_timeline WHERE json_extract(entry, '$.incident') = ? AND json_extract(entry, '$.type') = 'executed'", [episode])?.['at'];
    const operation = now.plan && now.executedAt !== null ? this.#o.engine.result(now.plan.id) : null;
    const changed = now.executedAt !== null && operation !== null && operation.state !== 'refused';
    const recovery = recoveryOf(now.incident, verdicts, { clock: this.#o.clock, history: Object.hasOwn(releases, key) ? releases[key] : undefined, change: changed ? { startedAt: typeof started === 'string' ? started : now.executedAt!, completedAt: now.executedAt! } : null });
    if (operation && ['running', 'unknown', 'needs_person'].includes(operation.state)) {
      return { ...recovery, state: recovery.state === 'not_recovered' ? 'not_recovered' : 'unproven', reasons: [...recovery.reasons, `operation: ${operation.state.toUpperCase()}`].sort() };
    }
    return recovery;
  }

  /** Stops every change at once. It needs no approval and works twice. Watching goes on. */
  stop(reason: string): void {
    this.#o.engine.stop(reason);
    for (const row of this.#o.db.all("SELECT episode FROM cf_episodes WHERE state = 'approved'")) this.#move(String(row['episode']), 'blocked', 'STOPPED', 'blocked');
  }

  /**
   * Ends the work on one incident. Anyone may do it. Before the change it only blocks. During the change the engine
   * takes back what it did at the next `execute`. After the change there is nothing to cancel: that needs a new plan.
   */
  cancel(episode: string, reason: string): Episode {
    const now = this.get(episode);
    if (now.state === 'blocked' && now.reason === 'CANCELLED') return now;
    if (now.state === 'executing') { this.#o.engine.cancel((now.plan as Plan).id, reason); return this.get(episode); }
    if (now.state !== 'open' && now.state !== 'proposed' && now.state !== 'approved') throw new AxalError('STATE_CONFLICT', `an incident that is ${now.state} has nothing to cancel`);
    return this.#move(episode, 'blocked', 'CANCELLED', 'blocked');
  }

  /** What a stop left. `inFlight` is work whose first change was sent: run it once more so that it ends in a known state. */
  standing(project: string): { stopped: boolean; blocked: string[]; inFlight: string[]; waitingForAPerson: string[] } {
    const of = (state: IncidentState, reason?: string): string[] => this.list().filter((e) => e.state === state && (reason === undefined || e.reason === reason)).map((e) => e.episode);
    return { stopped: this.#stopped(project), blocked: of('blocked', 'STOPPED'), inFlight: of('executing'), waitingForAPerson: of('proposed') };
  }

  get(episode: string): Episode {
    const r = this.#row(episode);
    const parse = <T>(v: unknown): T | null => (typeof v === 'string' ? JSON.parse(v) as T : null);
    return { episode, state: r['state'] as IncidentState, incident: parse<Incident>(r['incident']) as Incident, proposal: parse<Proposal>(r['proposal']), plan: parse<Plan>(r['plan']), executedAt: r['executed_at'] === null ? null : String(r['executed_at']), reason: r['reason'] === null ? null : String(r['reason']), repeats: Number(r['repeats']) };
  }
  list(): Episode[] { return this.#o.db.all('SELECT episode FROM cf_episodes ORDER BY opened_at, episode').map((r) => this.get(String(r['episode']))); }
  /** Hands waiting entries to the timeline. If it is down, the work goes on and the entries wait. */
  flush(): number {
    for (const row of this.#o.db.all('SELECT id, entry FROM cf_timeline WHERE sent = 0 ORDER BY seq')) {
      try { this.#o.timeline.append(JSON.parse(String(row['entry'])) as TimelineEntry); } catch { break; }
      this.#o.db.run('UPDATE cf_timeline SET sent = 1 WHERE id = ?', [String(row['id'])]);
    }
    return Number(this.#o.db.get('SELECT count(*) AS n FROM cf_timeline WHERE sent = 0')?.['n']);
  }

  #row(episode: string): Record<string, unknown> { const r = this.#o.db.get('SELECT * FROM cf_episodes WHERE episode = ?', [episode]); if (!r) throw new AxalError('NOT_FOUND', 'there is no such incident'); return r; }
  #at(episode: string, state: IncidentState): Episode { const now = this.get(episode); if (now.state !== state) throw new AxalError('STATE_CONFLICT', `the incident is ${now.state}, not ${state}`); return now; }
  /** The stop is stored, so a new process sees it. If it cannot be read, everything counts as stopped. */
  #stopped(project: string): boolean { try { return this.#o.engine.stopped(project) !== null; } catch { return true; } }
  #late(e: Episode): boolean { return e.proposal !== null && this.#o.clock.nowMs() >= parseUtc(e.proposal.expiresAt); }
  #changesToday(): number { return Number(this.#o.db.get('SELECT count(*) AS n FROM cf_episodes WHERE executed_at > ?', [new Date(this.#o.clock.nowMs() - 86_400_000).toISOString()])?.['n']); }
  #move(episode: string, to: IncidentState, reason: string | null, type: TimelineEntry['type'], code?: string, decision: string | null = null): Episode {
    this.#o.db.transaction(() => this.#set(episode, to, reason, type, code ?? reason ?? to, decision));
    this.flush();
    return this.get(episode);
  }
  #set(episode: string, to: IncidentState, reason: string | null, type: TimelineEntry['type'], code: string, decision: string | null = null): void {
    const from = this.#row(episode)['state'] as IncidentState;
    if (!NEXT[from].includes(to)) throw new AxalError('STATE_CONFLICT', `an incident cannot go from ${from} to ${to}`);
    this.#o.db.run('UPDATE cf_episodes SET state = ?, reason = ? WHERE episode = ?', [to, reason, episode]);
    this.#note(episode, type, code, [], decision);
  }
  #note(episode: string, type: TimelineEntry['type'], words: string, evidence: EvidenceItem[], decision: string | null = null): void {
    const { account, resource, environment } = this.get(episode).incident; const code = words.toUpperCase().replace(/[^A-Z0-9:]+/g, '_');
    const seq = Number(this.#o.db.get('SELECT count(*) AS n FROM cf_timeline')?.['n']) + 1;
    const id = deriveId('art', 'cloudflare-timeline', episode, seq);
    this.#o.db.run('INSERT INTO cf_timeline VALUES (?, ?, ?, 0)', [id, seq, JSON.stringify({ id, incident: episode, subject: { kind: 'resource', account, resource, environment }, at: nowUtc(this.#o.clock), type, code, decision, evidence } satisfies TimelineEntry)]);
  }
}
export const isLive = (state: IncidentState): boolean => LIVE.includes(state);
const codeOf = (error: unknown): string => (error instanceof AxalError ? error.code : 'UNKNOWN');
export const mayRunAlone = (action: keyof typeof ACTIONS): false => { void ACTIONS[action]; return AUTONOMOUS_EXECUTION; };
