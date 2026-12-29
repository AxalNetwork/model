import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, openDatabase, scanValue, toUtc, validateRecord } from '#shared';
import { actor, POLICY, PROJECT, SOURCE_SHA } from '#test-support/records';
import { ACTIONS, AUTONOMOUS_EXECUTION, GATES, gateReport, mayRunAlone, propose, ShadowLedger, toTask, type ActionId, type DrillResult, type Incident } from '../index.ts';
import { makePlan, stateDigest } from '../../operations/index.ts';
import { approved, desk, DRILLS, regression, runDrills, withinTarget } from '../../testing/drills.ts';
import { PROFILE } from '../../testing/exercises.ts';
import { approvalOf, buildArtifact, TARGET } from '../../testing/platform.ts';
import { detection, look, SCENARIOS } from '../../testing/scenarios.ts';

const refuses = (code: string) => (e: unknown) => { assert.equal((e as { code?: string }).code, code); return true; };
const HOUR = 3_600_000;

test('the labelled situations get their class, and healthy ones raise nothing', (t) => {
  const r = detection(); t.diagnostic(JSON.stringify(r));
  assert.deepEqual(r.wrong, []); assert.equal(r.scenarios, 63); assert.equal(r.healthy, 31);
});
test('twenty interruptions of the supervised flow end in a known state, in time and without an unapproved effect', async (t) => {
  const r = await runDrills(); t.diagnostic(JSON.stringify(r.map((d) => [d.name, d.end, d.recoveryMs])));
  assert.equal(DRILLS.length, GATES.drills); assert.equal(withinTarget(r), GATES.drills);
  assert.equal(r.find((d) => d.name.startsWith('the session ends'))?.end, 'blocked (SCOPE_REVOKED)');
});
test('the same evidence gives the same incidents, without identifiers or raw text', () => {
  for (const s of SCENARIOS) { const a = look(s); assert.deepEqual(a.incidents, look(s).incidents); assert.deepEqual(scanValue(a.incidents), []); }
  const [one] = regression(); assert.equal(one?.basis, 'supported'); assert.equal(one.version.state, 'bound'); assert.ok(one.supporting.length >= 3);
});
test('unknown telemetry is named as missing and clears nothing', () => {
  const s = SCENARIOS.find((x) => x.id === 'reg-5')!; const [i] = look(s).incidents as [Incident];
  assert.ok(i.missing.some((m) => m.includes('history_unknown'))); assert.equal(i.version.state, 'unbound');
  assert.equal(propose(i, { clock: new ManualClock('2026-12-24T12:00:00.000Z'), diagnosis: null, previousArtifact: buildArtifact('v0').digest }).action, 'evidence.reread');
});

test('one incident, one proposal, one approval, one rollback, and it closes on later evidence only', async () => {
  const d = desk(); const { s, e } = await approved(d);
  assert.equal(d.platform.calls, 0, 'an approval alone changes nothing');
  assert.equal((await s.execute(e.episode)).state, 'verifying'); assert.deepEqual(d.platform.state.live.map((l) => l.artifact.digest), [d.good]);
  // Evidence from before the change, from an hour that contains it, without a release history, or unknown.
  const same = d.later(5); assert.equal(s.verify(e.episode, same.verdicts, same.releases).state, 'verifying');
  d.clock.advance(3 * HOUR); const later = d.later(5);
  assert.equal(s.verify(e.episode, later.verdicts).state, 'verifying'); assert.equal(s.verify(e.episode, []).state, 'verifying');
  assert.equal(s.verify(e.episode, later.verdicts.map((v) => ({ ...v, state: 'unknown' as const })), later.releases).state, 'verifying');
  assert.equal(s.verify(e.episode, later.verdicts, later.releases).state, 'closed');
  assert.deepEqual(d.timeline.read(e.episode).map((x) => x.type), ['detected', 'proposed', 'approved', 'executed', 'executed', 'closed']);
});
test('a rollback that did not help stays open for a person', async () => {
  const d = desk(); const { s, e } = await approved(d); await s.execute(e.episode); d.clock.advance(3 * HOUR); const later = d.later(900);
  const end = s.verify(e.episode, later.verdicts, later.releases); assert.deepEqual([end.state, end.reason], ['blocked', 'NOT_REPAIRED']);
});
test('repeated alarms are one incident, and a new one after the end is a new episode', async () => {
  const d = desk(); const s = d.open(); const [a] = s.take(regression()); const [b] = s.take(regression()); s.take(regression());
  assert.equal(a?.episode, b?.episode); assert.equal(s.get(a!.episode).repeats, 2); assert.equal(s.list().length, 1);
  await s.propose(a!.episode, d.good, d.plan); await assert.rejects(s.propose(a!.episode, d.good, d.plan), refuses('STATE_CONFLICT'));
  s.decide(a!.episode, approvalOf(d.who, s.get(a!.episode).plan!, { outcome: 'denied', actions: [], expiresAt: null }));
  assert.equal(s.get(a!.episode).state, 'rejected'); d.clock.advance(1); assert.notEqual(s.take(regression())[0]?.episode, a?.episode);
});
test('a rejection ends it: nothing runs, and it cannot be approved afterwards', async () => {
  const d = desk(); const s = d.open(); const [e] = s.take(regression()); await s.propose(e!.episode, d.good, d.plan); const plan = s.get(e!.episode).plan!;
  assert.throws(() => s.decide(e!.episode, { ...approvalOf(d.who, plan, { outcome: 'denied', actions: [], expiresAt: null }), digest: `sha256:${'1'.repeat(64)}` }), refuses('NOT_AUTHENTIC'));
  s.decide(e!.episode, approvalOf(d.who, plan, { outcome: 'denied', actions: [], expiresAt: null }));
  assert.throws(() => s.decide(e!.episode, approvalOf(d.who, plan)), refuses('STATE_CONFLICT')); await assert.rejects(s.execute(e!.episode), refuses('STATE_CONFLICT')); assert.equal(d.platform.calls, 0);
});
test('an answer about another plan, and new evidence after the proposal, change nothing that people saw', async () => {
  const d = desk(); const s = d.open(); const [e] = s.take(regression()); await s.propose(e!.episode, d.good, d.plan); const other = await d.l0({ kind: 'storage.create', name: 'extra' });
  assert.throws(() => s.decide(e!.episode, approvalOf(d.who, other, { outcome: 'denied', actions: [], expiresAt: null })), refuses('NOT_AUTHENTIC')); assert.equal(s.get(e!.episode).state, 'proposed');
  const [incident] = regression(); s.take([{ ...incident!, class: 'worker-errors', supporting: [] }]); assert.deepEqual(s.get(e!.episode).incident, incident);
});
test('no model, tool or policy can approve, and an approval for something else does not count', async () => {
  const d = desk(); const s = d.open(); const [e] = s.take(regression()); await s.propose(e!.episode, d.good, d.plan); const plan = s.get(e!.episode).plan!;
  await assert.rejects(s.execute(e!.episode), refuses('STATE_CONFLICT'));
  assert.throws(() => s.decide(e!.episode, approvalOf(d.who, plan, { actor: actor('policy', 'auto') })), refuses('NOT_ALLOWED'));
  d.who.rules.deciders.mayDecide = () => true; assert.throws(() => s.decide(e!.episode, approvalOf(d.who, plan, { actor: actor('policy', 'auto') })), refuses('HUMAN_REQUIRED'));
  assert.throws(() => s.decide(e!.episode, approvalOf(d.who, plan, { actions: ['cloudflare.worker.deploy'] })), refuses('ACTION_NOT_GRANTED'));
  const revoked = approvalOf(d.who, plan); d.who.revoked.add(revoked.digest); assert.throws(() => s.decide(e!.episode, revoked), refuses('NOT_AUTHENTIC'));
});
test('a revoked approval, a late one and the daily limit stop before the first change', async () => {
  const revoke = desk(); const a = await approved(revoke); revoke.who.rules.deciders.isAuthentic = () => false;
  assert.deepEqual([(await a.s.execute(a.e.episode)).reason, revoke.platform.calls], ['NOT_AUTHENTIC', 0]);
  const late = desk(); const b = await approved(late); late.clock.advance(5 * HOUR); assert.equal((await b.s.execute(b.e.episode)).state, 'expired');
  const slow = desk(); const s = slow.open(); const [e] = s.take(regression()); await s.propose(e!.episode, slow.good, slow.plan); slow.clock.advance(5 * HOUR); assert.equal(s.decide(e!.episode, approvalOf(slow.who, s.get(e!.episode).plan!)).state, 'expired');
  const many = desk(); for (let i = 0; i < 3; i += 1) many.open(); const c = await approved(many);
  for (let i = 0; i < 3; i += 1) many.db.run("INSERT INTO cf_episodes VALUES (?, ?, 'closed', '{}', NULL, NULL, NULL, ?, NULL, 0, ?)", [`old-${i}`, `old-${i}`, toUtc(many.clock.nowMs()), toUtc(many.clock.nowMs())]);
  assert.deepEqual([(await c.s.execute(c.e.episode)).reason, many.platform.calls], ['DAILY_LIMIT', 0]);
});
test('a stop reaches approved work, and an old approval does not come back', async () => {
  const d = desk(); const { s, e } = await approved(d); d.clock.advance(1_000); s.stop('incident'); s.stop('again'); assert.ok(d.engine().stopped(PROJECT), 'the engine is stopped as well');
  assert.deepEqual([s.get(e.episode).state, s.get(e.episode).reason, d.platform.calls], ['blocked', 'STOPPED', 0]); await assert.rejects(s.execute(e.episode), refuses('STATE_CONFLICT'));
  assert.equal(s.take(regression()).length, 1, 'watching goes on');
});
test('a plan that does more than the proposal, is about another Worker or leaves development is refused', async () => {
  const d = desk(); const s = d.open(); const [e] = s.take(regression());
  await assert.rejects(s.propose(e!.episode, d.good, () => d.l0({ kind: 'storage.create', name: 'extra' })), refuses('PLAN_MISMATCH'));
  await assert.rejects(s.propose(e!.episode, d.good, (p) => d.l0(p.change!, 'production')), refuses('PLAN_MISMATCH'));
  for (const other of [{ resource: 'another-worker' }, { account: 'another-account' }]) await assert.rejects(s.propose(e!.episode, d.good, async (p) => makePlan({ project: PROJECT, change: p.change!, target: { ...TARGET, ...other }, from: await d.platform.read(TARGET), requestedBy: 'agent:planner-1' }, { clock: d.clock, profile: PROFILE })), refuses('PLAN_MISMATCH'), JSON.stringify(other)); assert.equal(s.get(e!.episode).state, 'open');
  const moved = await s.propose(e!.episode, d.good, async (p) => { const plan = await d.l0(p.change!); d.platform.state.routes = []; return plan; });
  assert.deepEqual([moved.state, moved.reason], ['blocked', 'PREVIEW:STATE_CHANGED']);
});
test('production, weak evidence and an open diagnosis never lead to a change', () => {
  const [incident] = regression() as [Incident]; const clock = new ManualClock('2026-12-24T12:00:00.000Z'); const previousArtifact = buildArtifact('v0').digest;
  assert.equal(propose(incident, { clock, diagnosis: null, previousArtifact }).change?.kind, 'worker.rollback');
  assert.equal(propose({ ...incident, environment: 'production' }, { clock, diagnosis: null, previousArtifact }).change, null);
  assert.equal(propose(incident, { clock, diagnosis: null, previousArtifact: null }).change, null);
  assert.equal(propose(incident, { clock, diagnosis: { verdict: 'inconclusive', hypotheses: [] } as never, previousArtifact }).change, null);
  for (const s of SCENARIOS.filter((x) => !x.id.startsWith('reg'))) for (const i of look(s).incidents) assert.equal(propose(i, { clock, diagnosis: null, previousArtifact }).change, null, s.id);
});
test('a task for the planner is a valid record that writes nothing', () => {
  const [incident] = look(SCENARIOS.find((s) => s.id === 'err-2')!).incidents; const clock = new ManualClock('2026-12-24T12:00:00.000Z'); const p = propose(incident!, { clock, diagnosis: null, previousArtifact: null });
  const task = toTask(p, incident!, { project: PROJECT, sourceSha: SOURCE_SHA, policyVersion: POLICY, actor: actor('agent', 'coordinator-1', 'coordinator'), readPaths: ['cloudflare-worker/src/'], clock });
  assert.equal(p.action, 'task.draft'); assert.equal(validateRecord(task, { project: PROJECT, kind: 'Task' }).ok, true); assert.deepEqual(task.writePaths, []);
  assert.throws(() => toTask(p, { ...incident!, id: 'art_other00000' }, { project: PROJECT, sourceSha: SOURCE_SHA, policyVersion: POLICY, actor: actor('agent', 'x'), readPaths: [], clock }), refuses('PROPOSAL_MISMATCH'));
});
test('the timeline can be down: work goes on, and every entry arrives once, in order', async () => {
  const d = desk(); d.timeline.down = true; const { s, e } = await approved(d); assert.equal(d.timeline.entries.size, 0); assert.equal(s.flush(), 3);
  d.timeline.down = false; assert.equal(d.open().flush(), 0); assert.equal(s.flush(), 0); assert.deepEqual(d.timeline.read(e.episode).map((x) => x.type), ['detected', 'proposed', 'approved']);
});

test('nothing may run alone, whatever the evidence says', () => {
  assert.equal(AUTONOMOUS_EXECUTION, false);
  const db = openDatabase(':memory:', { clock: new ManualClock('2026-12-24T12:00:00.000Z') }); const ledger = new ShadowLedger(db, new ManualClock('2026-12-24T12:00:00.000Z'));
  for (let i = 0; i < 60; i += 1) { ledger.decide(`i${i}`, 'task.draft', i < 5 ? 'mock' : 'real'); ledger.answer(`i${i}`, 'human:reviewer', 'task.draft', i >= 55); }
  const stats = ledger.stats('task.draft'); assert.deepEqual([stats.answered, stats.independent], [60, 50], 'mock evidence and answers after a look do not count');
  assert.throws(() => ledger.decide('i1', 'worker.rollback', 'real'), refuses('ALREADY_DECIDED')); assert.throws(() => ledger.answer('i1', 'human:other', 'worker.rollback', false), refuses('NOT_FOUND')); assert.throws(() => ledger.answer('i1', 'agent:x', 'task.draft', false), refuses('HUMAN_REQUIRED'));
  const drills: DrillResult[] = Array.from({ length: 20 }, (_, i) => ({ name: String(i), recovered: true, recoveryMs: 1, unauthorizedEffects: 0, evidence: 'real' }));
  const full = { stats, drills, costMicros: 0, independentReviews: ['rev_x'], writtenActivation: true };
  assert.deepEqual(gateReport('task.draft', full), { action: 'task.draft', blockers: [], mayRun: false });
  assert.deepEqual(gateReport('worker.rollback', full).blockers, ['NOT_LOCAL']);
  for (const [want, over] of [['REAL_DRILLS:0/20', { drills: drills.map((x) => ({ ...x, evidence: 'mock' as const })) }], ['DRILL_FAILED', { drills: [{ ...drills[0]!, recoveryMs: GATES.recoveryTargetMs + 1 }, ...drills] }], ['UNAUTHORIZED_EFFECT', { drills: [{ ...drills[0]!, unauthorizedEffects: 1 }, ...drills] }], ['COST_UNKNOWN', { costMicros: null }], ['OVER_COST_CAP', { costMicros: 1 }], ['NO_INDEPENDENT_REVIEW', { independentReviews: [] }], ['NO_WRITTEN_ACTIVATION', { writtenActivation: false }], ['SHADOW_DECISIONS:49/50', { stats: { ...stats, independent: 49, independentAgreed: 49 } }], ['TOO_LITTLE_AGREEMENT', { stats: { ...stats, independentAgreed: 47 } }]] as const) assert.ok(gateReport('task.draft', { ...full, ...over }).blockers.includes(want), want);
  for (const a of Object.keys(ACTIONS) as ActionId[]) assert.equal(mayRunAlone(a), false);
});
test('the state after a supervised rollback equals the one from before the bad release', async () => {
  const d = desk(); const { s, e } = await approved(d); await s.execute(e.episode);
  assert.equal(stateDigest(d.platform.state), e.plan?.desired.digest); assert.notEqual(d.good, d.bad);
});

test('after a stop, one look says what was blocked, what is in flight and what waits, also in a new process', async () => {
  const { s, e } = await approved(desk()); const project = e.plan!.project; assert.deepEqual(s.standing(project), { stopped: false, blocked: [], inFlight: [], waitingForAPerson: [] });
  s.stop('drill'); assert.deepEqual(s.standing(project), { stopped: true, blocked: [e.episode], inFlight: [], waitingForAPerson: [] });
  const o = desk(); const failed = await approved(o); o.platform.faults.set(1, 'refuse'); assert.equal((await failed.s.execute(failed.e.episode)).state, 'blocked'); assert.deepEqual(failed.s.standing(project).blocked, [], 'blocked for another reason');
  const d = desk(); const two = await approved(d); d.platform.faults.set(1, 'late'); await two.s.execute(two.e.episode); d.open().stop('drill'); const fresh = d.open(); assert.deepEqual(fresh.standing(project), { stopped: true, blocked: [], inFlight: [two.e.episode], waitingForAPerson: [] });
  d.clock.advance(130_000); const end = await fresh.execute(two.e.episode); assert.ok(['verifying', 'blocked'].includes(end.state), end.state); assert.deepEqual(fresh.standing(project).inFlight, [], 'one more run settles it, although everything is stopped'); assert.equal(new Set(d.platform.applied).size, d.platform.applied.length);
});
