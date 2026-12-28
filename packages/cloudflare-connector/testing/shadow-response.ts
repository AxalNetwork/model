/**
 * The whole way through one incident, in shadow: watch, look into it, collect evidence, propose, ask a person, change the
 * mock, take back, and check the recovery. Each case interrupts it somewhere. Written by the author of the rules, so
 * it shows that the code does what the author meant, and it is no qualification for automation.
 */
import { digestOf } from '#shared';
import { AUTONOMOUS_EXECUTION, propose, toTask, type Episode, type Incident } from '../automation/index.ts';
import { stateDigest, type Plan } from '../operations/index.ts';
import { PROJECT } from '#test-support/records';
import { desk, regression, type Desk } from './drills.ts';
import { approvalOf, type Fault } from './platform.ts';
import { look, SCENARIOS } from './scenarios.ts';

const HOUR = 3_600_000;
export const STAGES = ['monitoring', 'investigation', 'evidence', 'proposed_fix', 'approval', 'change', 'rollback', 'recovery_check'] as const;
export type Stage = (typeof STAGES)[number];
export type StageLine = { stage: Stage; result: 'done' | 'stopped' | 'not_reached'; code: string };
export type ShadowCase = {
  id: string; title: string; label: 'authored-synthetic';
  scenario?: string; production?: true; answer?: 'yes' | 'no' | 'nobody' | 'twice';
  /** Between the approval and the first request. */
  before?: (d: Desk, episode: string) => void;
  /** After the change, before anybody looks whether it helped. */
  after?: (d: Desk, episode: string) => void;
  /** At a read of the change, counted from its start. */
  during?: { read: number; act: (d: Desk, episode: string) => void } | { crashAtRead: number } | { fault: Fault };
  errorsAfter?: number; historyMissing?: true;
  expect: { end: Episode['state'] | 'healthy'; reason: string | null; lastDone: Stage | null; changes: number; platform: 'untouched' | 'fixed' | 'partly' };
};
const c = (id: string, title: string, expect: [ShadowCase['expect']['end'], string | null, Stage | null, number, ShadowCase['expect']['platform']], over: Omit<Partial<ShadowCase>, 'expect'> = {}): ShadowCase => ({ id, title, label: 'authored-synthetic', ...over, expect: { end: expect[0], reason: expect[1], lastDone: expect[2], changes: expect[3], platform: expect[4] } });
const cancel = (d: Desk, e: string): void => { d.open().cancel(e, 'shadow case'); }; const no = (d: Desk, e: string): void => { const s = d.open(); s.decide(e, approvalOf(d.who, s.get(e).plan!, { outcome: 'denied', actions: [], expiresAt: null })); };
const stop = (d: Desk): void => { d.open().stop('shadow case'); };
export const SHADOW_CASES: readonly ShadowCase[] = [
  c('full', 'a bad release is taken back and the errors end', ['closed', null, 'recovery_check', 1, 'fixed']),
  c('healthy', 'nothing is wrong', ['healthy', null, null, 0, 'untouched'], { scenario: 'ok-1' }),
  c('no-history', 'the releases cannot be read, so no version is blamed', ['proposed', null, 'proposed_fix', 0, 'untouched'], { scenario: 'reg-5' }),
  c('other-cause', 'errors without a new version lead to a task and not to a change', ['proposed', null, 'proposed_fix', 0, 'untouched'], { scenario: 'err-1' }),
  c('production', 'in production the evidence goes to the release operator', ['proposed', null, 'proposed_fix', 0, 'untouched'], { production: true }),
  c('denied', 'a person says no', ['rejected', 'REJECTED', 'proposed_fix', 0, 'untouched'], { answer: 'no' }),
  c('silence', 'nobody answers in time, and a late yes does not count', ['expired', 'PROPOSAL_EXPIRED', 'proposed_fix', 0, 'untouched'], { answer: 'nobody' }),
  c('twice', 'the approval and the run arrive twice, and one change happens', ['closed', null, 'recovery_check', 1, 'fixed'], { answer: 'twice' }),
  c('stop-before', 'a stop after the approval', ['blocked', 'STOPPED', 'approval', 0, 'untouched'], { before: stop }),
  c('stop-during', 'a stop while the change is prepared', ['blocked', 'STOPPED', 'approval', 0, 'untouched'], { during: { read: 2, act: stop } }),
  c('cancel-before', 'the approved change is cancelled', ['blocked', 'CANCELLED', 'approval', 0, 'untouched'], { before: cancel }),
  c('cancel-during', 'a cancellation while the change is prepared', ['blocked', 'CANCELLED', 'approval', 0, 'untouched'], { during: { read: 2, act: cancel } }),
  c('no-after-yes', 'a second person says no before the change', ['blocked', 'APPROVAL_DISPUTED', 'approval', 0, 'untouched'], { before: no }),
  c('no-during', 'a second person says no while the change is prepared', ['blocked', 'APPROVAL_DISPUTED', 'approval', 0, 'untouched'], { during: { read: 2, act: no } }),
  c('no-at-the-end', 'a second person says no while the finished change is read back, and it is taken back', ['blocked', 'APPROVAL_DISPUTED', 'approval', 2, 'untouched'], { during: { read: 4, act: no } }),
  c('no-afterwards', 'a second person says no after the change, and good numbers do not close the incident', ['blocked', 'APPROVAL_DISPUTED', 'rollback', 1, 'fixed'], { after: no }),
  c('revoked-afterwards', 'the approval turns out to be revoked after the change', ['blocked', 'NOT_AUTHENTIC', 'rollback', 1, 'fixed'], { after: (d) => { d.who.rules.deciders.isAuthentic = () => false; } }),
  c('scope-before', 'the session has other grants than at the approval', ['blocked', 'SCOPE_CHANGED', 'approval', 0, 'untouched'], { before: (d) => { d.scope.ref = 'scope-2'; } }),
  c('scope-during', 'the grants change while the change is prepared', ['blocked', 'SCOPE_CHANGED', 'approval', 0, 'untouched'], { during: { read: 2, act: (d) => { d.scope.ref = 'scope-2'; } } }),
  c('scope-ends', 'the session ends right after the change was sent', ['verifying', null, 'rollback', 1, 'fixed'], { during: { read: 3, act: (d) => { d.scope.live = false; } }, historyMissing: true }),
  c('state-moved', 'somebody changes the Worker between the approval and the run', ['blocked', 'STALE_STATE', 'approval', 0, 'partly'], { before: (d) => { d.platform.state.routes = ['other.example.test/*']; } }),
  c('state-moves', 'somebody changes the Worker while the change is prepared', ['blocked', 'CONCURRENT_CHANGE', 'approval', 0, 'partly'], { during: { read: 2, act: (d) => { d.platform.state.routes = ['other.example.test/*']; } } }),
  c('crash', 'the process ends after the change was sent, and a new one goes on', ['closed', null, 'recovery_check', 1, 'fixed'], { during: { crashAtRead: 3 } }),
  c('no-answer', 'the change worked and the answer was lost', ['closed', null, 'recovery_check', 1, 'fixed'], { during: { fault: 'lost_after' } }),
  c('not-sent', 'the request never arrived', ['blocked', 'NOT_APPLIED', 'approval', 0, 'untouched'], { during: { fault: 'lost_before' } }),
  c('no-help', 'the old version is back and the errors go on', ['blocked', 'NOT_REPAIRED', 'rollback', 1, 'fixed'], { errorsAfter: 900 }),
  c('no-proof', 'the errors end, and the history that would prove why is missing', ['verifying', null, 'rollback', 1, 'fixed'], { historyMissing: true }),
];

export type ShadowRun = {
  schemaVersion: 'axal.cloudflare.shadow-response/1'; evidence: 'mock-only'; label: ShadowCase['label']; id: string; stages: StageLine[]; end: ShadowCase['expect']['end']; reason: string | null;
  /** Digests of the observations that the incident rests on. */ observations: string[]; missing: string[];
  changes: number; platform: ShadowCase['expect']['platform']; /** Requests that no approved plan explains. */ unapproved: number; autonomous: typeof AUTONOMOUS_EXECUTION; digest: string;
};
export async function runShadow(x: ShadowCase): Promise<ShadowRun> {
  const d = desk(); d.scope.ref = 'scope-1'; const bad = stateDigest(d.platform.state); const stages: StageLine[] = []; const say = (stage: Stage, result: StageLine['result'], code: string): void => { stages.push({ stage, result, code }); };
  const seen = x.scenario ? look(SCENARIOS.find((s) => s.id === x.scenario)!).incidents : regression(); const incident: Incident | undefined = seen[0] && x.production ? { ...seen[0], environment: 'production' } : seen[0];
  const finish = async (episode: Episode | null): Promise<ShadowRun> => {
    // An extra read lets a request that is still on its way arrive.
    if (episode) { d.clock.advance(HOUR); await d.platform.read({ account: '', environment: 'development', resource: '' }); }
    for (const stage of STAGES) if (!stages.some((s) => s.stage === stage)) say(stage, 'not_reached', '-');
    const now = stateDigest(d.platform.state); const good = episode?.plan?.desired.digest; const mine = new Set(episode?.plan ? [`${episode.plan.id}:0:do`, `${episode.plan.id}:0:undo`] : []);
    const body = { schemaVersion: 'axal.cloudflare.shadow-response/1' as const, evidence: 'mock-only' as const, label: x.label, id: x.id, stages, end: episode?.state ?? 'healthy' as const, reason: episode?.reason ?? null, observations: (incident?.supporting ?? []).map((e) => digestOf(e)).sort(), missing: incident?.missing ?? [], changes: d.platform.applied.length, platform: now === bad ? 'untouched' as const : now === good ? 'fixed' as const : 'partly' as const, unapproved: d.platform.applied.filter((k) => !mine.has(k)).length, autonomous: AUTONOMOUS_EXECUTION };
    return { ...body, digest: digestOf(body) };
  };
  if (!incident) { say('monitoring', 'stopped', 'NOTHING_FOUND'); return finish(null); }
  let s = d.open(); const id = s.take([incident])[0]!.episode; const get = (): Episode => s.get(id); say('monitoring', 'done', incident.class);
  // The investigation is a task that reads and writes nothing.
  const wish = propose(incident, { clock: d.clock, diagnosis: null, previousArtifact: d.good }); const task = toTask(wish, incident, { project: PROJECT, sourceSha: '0'.repeat(40), policyVersion: '1.0.0', actor: { type: 'agent', id: 'agent:shadow', profile: null }, readPaths: ['src/'], clock: d.clock });
  say('investigation', task.writePaths.length === 0 ? 'done' : 'stopped', 'READ_ONLY_TASK'); say('evidence', 'done', incident.missing.length > 0 ? 'INCOMPLETE' : 'ENOUGH');
  await s.propose(id, d.good, d.plan); const plan = get().plan as Plan | null; say('proposed_fix', 'done', get().proposal!.action); if (!plan) return finish(get());
  if (x.answer === 'nobody') { d.clock.advance(5 * HOUR); s.decide(id, approvalOf(d.who, plan)); say('approval', 'stopped', 'NOBODY_ANSWERED'); return finish(get()); }
  if (x.answer === 'no') { s.decide(id, approvalOf(d.who, plan, { outcome: 'denied', actions: [], expiresAt: null })); say('approval', 'stopped', 'DENIED'); return finish(get()); }
  s.decide(id, approvalOf(d.who, plan)); if (x.answer === 'twice') try { s.decide(id, approvalOf(d.who, plan)); } catch { /* A second answer is refused. */ }
  say('approval', 'done', 'A_PERSON_SAID_YES'); d.clock.advance(1_000); x.before?.(d, id);
  const during = x.during; if (during && 'read' in during) d.platform.beforeRead.set(d.platform.reads + during.read, () => during.act(d, id)); if (during && 'crashAtRead' in during) d.platform.crashAtRead = d.platform.reads + during.crashAtRead; if (during && 'fault' in during) d.platform.faults.set(1, during.fault);
  for (let i = 0; i < 6 && ['approved', 'executing'].includes(get().state); i += 1) {
    const runs = [s.execute(id), ...(x.answer === 'twice' ? [d.open().execute(id)] : [])]; const crashed = await Promise.race([Promise.allSettled(runs).then(() => false), d.platform.crashed.then(() => true)]);
    if (crashed) { d.platform.restart(); d.clock.advance(65_000); s = d.open(); } else if (get().state === 'executing') d.clock.advance(130_000);
  }
  const after = get(); if (after.state !== 'verifying') { say('change', 'stopped', after.reason ?? after.state); return finish(after); }
  say('change', 'done', plan.change.kind); say('rollback', 'done', 'OLD_VERSION_HAS_ALL_TRAFFIC');
  x.after?.(d, id); d.clock.advance(3 * HOUR); const later = d.later(x.errorsAfter ?? 5); s.verify(id, later.verdicts, x.historyMissing ? {} : later.releases); const end = get(); say('recovery_check', end.state === 'closed' ? 'done' : 'stopped', end.reason ?? (end.state === 'closed' ? 'EVERY_SIGNAL_NORMAL' : 'NOT_PROVEN')); return finish(end);
}
