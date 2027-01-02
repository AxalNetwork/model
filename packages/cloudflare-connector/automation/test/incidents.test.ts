import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, scanValue, toUtc } from '#shared';
import { detect, Escalation, ESCALATION, handOver, propose, RESOURCE_SIGNALS, RULES, simulateLocal, toResourceObservation, type Episode, type Incident, type NoticeSink, type Proposal, type ReleaseLink, type ResourceObservation, type Verdict, type Workspace } from '../index.ts';
import { unknown, versionRef, type Observation, type ReleaseHistory } from '../../observations/index.ts';
import { stateDigest } from '../../operations/index.ts';
import { approved, desk, regression } from '../../testing/drills.ts';
import { approvalOf } from '../../testing/platform.ts';
import { look, NOW, point, SCENARIOS } from '../../testing/scenarios.ts';
import { MemorySink, verifyReceipt } from '../../testing/sink.ts';

const refuses = (code: string) => (e: unknown) => { assert.equal((e as { code?: string }).code, code); return true; };
const HOUR = 3_600_000; const MINUTE = 60_000;
type At = { account?: string; environment?: Observation['resource']['environment']; hoursAgo?: number };
/** `now` is when the numbers were read. */
const errors = (n: number, at: At = {}, now = NOW): Observation[] => [point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: 1_000, ...at }, now), point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: n, unit: 'errors', ...at }, now)];
const dead = (n: number, at: At = {}, now = NOW): Observation[] => [point({ signal: 'queue.delivery', metric: 'messages', labels: { outcome: 'dlq' }, resource: 'jobs', value: n, unit: 'messages', ...at }, now)];
const only = (v: Verdict[], rule: string): Verdict => { const found = v.find((x) => x.rule === rule); assert.ok(found, rule); return found; };

test('two accounts with the same alias never share a number, a baseline or an incident', () => {
  const mixed = [...errors(200, { account: 'one' }), ...errors(1, { account: 'two' }), ...dead(9, { account: 'two' })]; const { verdicts, incidents } = look({ observations: mixed });
  assert.deepEqual(verdicts.filter((v) => v.rule === 'worker.error_share').map((v) => [v.account, v.state]), [['one', 'anomaly'], ['two', 'normal']]);
  assert.deepEqual(incidents.map((i) => [i.account, i.class]).sort(), [['one', 'worker-errors'], ['two', 'queue-delivery']]);
  // The total of the other account does not make a share.
  const [total, bad] = errors(200, { account: 'one' }) as [Observation, Observation]; const [foreign] = errors(0, { account: 'two' }) as [Observation];
  assert.equal(only(look({ observations: [bad, foreign] }).verdicts, 'worker.error_share').reason, 'TOTAL_UNKNOWN'); assert.ok(total);
  assert.equal(new Set(['one', 'two'].map((account) => look({ observations: errors(200, { account }) }).incidents[0]?.id)).size, 2);
  // The release of one account says nothing about the other.
  const history: ReleaseHistory = { state: 'read', complete: true, deployments: [{ at: toUtc(NOW - 9 * HOUR), versions: [{ ref: 'ver_a', percentage: 100 }] }] };
  const [other] = look({ observations: errors(200, { account: 'one' }), releases: { 'two/site-dev': history, 'site-dev': history } }).incidents; assert.deepEqual(other?.version, { state: 'unbound', reason: 'history_unknown' });
});
test('production and development with the same alias are two incidents', () => {
  const { incidents } = look({ observations: [...errors(200), ...dead(9, { environment: 'production' })] });
  assert.deepEqual(incidents.map((i) => i.environment).sort(), ['development', 'production']);
  const both = look({ observations: [...errors(1), ...errors(200, { environment: 'production' })] }).verdicts.filter((v) => v.rule === 'worker.error_share');
  assert.deepEqual(both.map((v) => [v.environment, v.state]), [['development', 'normal'], ['production', 'anomaly']]);
});
test('a window that ended long ago is unknown, however recently it was read', () => {
  const v = (hoursAgo: number, n: number) => only(detect(errors(n, { hoursAgo }), new ManualClock(NOW)), 'worker.error_share');
  assert.equal(v(4, 0).state, 'normal'); assert.deepEqual([v(5, 0).state, v(5, 0).reason], ['unknown', 'WINDOW_TOO_OLD']); assert.equal(v(5, 900).state, 'unknown');
});

/** The hour that ends `hours` after the scenarios. */
const at = (hours: number, observations: (o: At, now: number) => Observation[]): Verdict[] => detect(observations({}, NOW + hours * HOUR), new ManualClock(NOW + hours * HOUR));
test('an incident with two alarms closes only when both are normal again', () => {
  const d = desk(); const s = d.open(); const [i] = look({ observations: [...errors(200), ...dead(30)] }).incidents as [Incident]; assert.deepEqual(i.alarms.map((a) => a.rule), ['queue.dead_letters', 'worker.error_share']);
  const [e] = s.take([i]) as [Episode]; d.clock.advance(2 * HOUR);
  const state = (v: Verdict[]) => s.verify(e.episode, v).state; const good = at(2, (o, t) => errors(1, o, t)); const queue = at(2, (o, t) => dead(0, o, t));
  assert.equal(state(good), 'open', 'nobody read the queue'); const bad = [...good, ...at(2, (o, t) => dead(30, o, t))];
  // Its own incident, because one that has seen a bad hour does not forget it.
  const twin = desk(); const other = twin.open(); const [f] = other.take([i]) as [Episode]; twin.clock.advance(2 * HOUR); assert.equal(other.verify(f.episode, bad).state, 'open'); assert.deepEqual(other.get(f.episode).incident.alarms.map((a, n) => a.until === i.alarms[n]!.until), [false, true], 'only the bad signal needs a later hour'); assert.equal(other.verify(f.episode, [...good, ...queue]).state, 'open', 'the same hour, read again');
  const lost = at(2, (o, t) => dead(0, o, t).map((x) => ({ ...x, value: unknown('gaps', 0) }))); assert.equal(state([...good, ...lost]), 'open');
  assert.equal(state([...good, ...queue.map((v) => ({ ...v, account: 'other' }))]), 'open', 'the queue of another account');
  assert.equal(state([...good, ...queue.map((v) => ({ ...v, evidence: [] }))]), 'open', 'no evidence'); assert.equal(state([...good, ...at(0, (o, t) => dead(0, o, t))]), 'open', 'the window of the alarm itself');
  assert.equal(state([...good, ...queue]), 'closed');
});
test('an alarm that is seen again moves the moment after which it has to be normal', () => {
  const d = desk(); const s = d.open(); const [i] = look({ observations: errors(200) }).incidents as [Incident]; const [e] = s.take([i]) as [Episode]; d.clock.advance(3 * HOUR);
  const [alarm] = i.alarms; s.take([{ ...i, alarms: [{ ...alarm!, until: toUtc(NOW + 3 * HOUR) }] }]); assert.equal(s.verify(e.episode, at(3, (o, t) => errors(1, o, t))).state, 'open');
  d.clock.advance(HOUR); assert.equal(s.verify(e.episode, at(4, (o, t) => errors(1, o, t))).state, 'closed');
});
test('an alarm that joins later has to be normal too, and evidence that went stale closes nothing', () => {
  const d = desk(); const s = d.open(); const [one] = look({ observations: errors(200) }).incidents as [Incident]; const [two] = look({ observations: [...errors(200), ...dead(30)] }).incidents as [Incident]; assert.equal(one.id, two.id);
  const [e] = s.take([one]) as [Episode]; s.take([two]); s.take([one]); assert.equal(s.get(e.episode).incident.alarms.length, 2);
  d.clock.advance(2 * HOUR); const all = [...at(2, (o, t) => errors(1, o, t)), ...at(2, (o, t) => dead(0, o, t))]; d.clock.advance(2 * HOUR);
  assert.equal(s.verify(e.episode, all).state, 'open'); assert.equal(s.verify(e.episode, [...at(4, (o, t) => errors(1, o, t)), ...at(4, (o, t) => dead(0, o, t))]).state, 'closed');
});

const link: ReleaseLink = { repository: 'AxalNetwork/StudioOS', releaseSha: 'a'.repeat(40), evidenceDigest: `sha256:${'1'.repeat(64)}` };
test('a resource observation is given a release only when a deployment record shows it', () => {
  const ref = versionRef('dev-account', 'site-dev', 'v'); const steady: ReleaseHistory = { state: 'read', complete: true, readAt: toUtc(NOW), resource: errors(200)[0]!.resource, deployments: [{ at: toUtc(NOW - 9 * HOUR), versions: [{ ref, percentage: 100 }] }] };
  const release = (observations: Observation[], rule: string, history: ReleaseHistory | null, commits: Record<string, ReleaseLink> = { [ref]: link }) => toResourceObservation(only(look({ observations }).verdicts, rule), 'p', { releases: history ? { 'dev-account/site-dev': history, 'dev-account/jobs': history } : {}, commits })?.release;
  assert.deepEqual(release(errors(200), 'worker.error_share', steady), link);
  assert.equal(release(errors(200), 'worker.error_share', { ...steady, resource: { ...steady.resource!, environment: 'staging' } }), null);
  const { resource: _, ...unscoped } = steady;
  assert.equal(release(errors(200), 'worker.error_share', unscoped), null);
  for (const [why, history, commits] of [['no history', null, undefined], ['no record of the commit', steady, {}], ['unreadable', { state: 'unknown', reason: 'x' }, undefined], ['split', { ...steady, deployments: [{ at: toUtc(NOW - 9 * HOUR), versions: [{ ref, percentage: 90 }, { ref: 'ver_x', percentage: 10 }] }] }, undefined], ['mixed', { ...steady, deployments: [{ at: toUtc(NOW - HOUR / 2), versions: [{ ref, percentage: 100 }] }, ...steady.deployments] }, undefined]] as [string, ReleaseHistory | null, Record<string, ReleaseLink> | undefined][]) assert.equal(release(errors(200), 'worker.error_share', history, commits), null, why);
  const queueNamedLikeWorker = dead(9).map((o) => ({ ...o, resource: { ...o.resource, kind: 'queue' as const } })); assert.equal(release(queueNamedLikeWorker, 'queue.dead_letters', steady), null, 'a queue has no release');
});
test('development, shared and unknown readings are handed over, and every one that is not has a reason', () => {
  assert.equal(new Set(RULES.map((r) => toResourceObservation({ ...only(look({ observations: errors(200) }).verdicts, 'worker.error_share'), rule: r.id }, 'p', { releases: {}, commits: {} })?.signal)).size, RESOURCE_SIGNALS.length, 'every rule has its signal');
  const verdicts = SCENARIOS.flatMap((s) => look(s).verdicts); const accept = { admit: () => {} }; const context = { releases: {}, commits: {} };
  const all = handOver(verdicts, 'p', context, accept); assert.equal(all.sent.length, verdicts.length); assert.deepEqual([all.dropped, all.refused], [{}, {}]); assert.deepEqual(handOver(verdicts.filter((v) => v.resourceKind === 'worker').slice(0, 1), 'p', { releases: {}, commits: {} }, accept).unlinked, { history_unknown: 1 }); assert.deepEqual(scanValue(all.sent), []);
  assert.ok(all.sent.some((o) => o.samples === null) && all.sent.every((o) => o.samples !== 0), 'an unknown number of rows is not zero rows');
  for (const o of all.sent) {
    assert.equal(o.source, o.signal === 'billed-cost-usd-micros' ? 'cloudflare-billing' : 'cloudflare-metric');
    assert.equal(o.release, null); if (o.status === 'unknown') { assert.equal(o.value, null); assert.notEqual(o.gap, null); } if (o.status === 'normal') { assert.equal(o.completeness, 'complete'); assert.notEqual(o.value, null); }
    if (o.status === 'anomaly') assert.ok(o.threshold !== null && (o.value ?? o.lowerBound ?? -1) >= o.threshold, `${o.signal} ${o.value} ${o.threshold}`);
    if (o.status === 'normal' && o.threshold !== null) assert.ok((o.value ?? 0) < o.threshold, `${o.signal} ${o.value} ${o.threshold}`);
  }
  const shared = toResourceObservation(only(look({ observations: errors(200, { environment: 'shared' }) }).verdicts, 'worker.error_share'), 'p', context); assert.equal(shared?.environment, 'shared');
  const [v] = verdicts as [Verdict]; const lost = handOver([v, { ...v, rule: 'own.rule' }, { ...v, evidence: [] }], 'p', context, { admit: (o: ResourceObservation) => { throw Object.assign(new Error(o.signal), {}); } });
  assert.deepEqual([lost.sent.length, lost.dropped, lost.refused], [0, { 'no-signal': 1, 'no-evidence': 1 }, { UNKNOWN: 1 }]);
});
test('a sampled count tells its stored rows, and a count too small for one row does not say zero', () => {
  const rows = (n: number, interval: number | null) => { const observations = errors(n).map((o) => (interval === null ? o : { ...o, sampling: { state: 'sampled' as const, interval } })); return toResourceObservation(only(look({ observations }).verdicts, 'worker.error_share'), 'p', { releases: {}, commits: {} })?.samples; };
  assert.deepEqual([rows(200, 10), rows(3, 10), rows(0, 10), rows(200, null)], [20, null, null, null]);
});
test('entries for the timeline hold codes, a resource and no release', async () => {
  const d = desk(); const { e } = await approved(d); const entries = d.timeline.read(e.episode); assert.ok(entries.length > 2);
  for (const x of entries) { assert.match(x.code, /^[A-Z0-9_:]+$/); assert.deepEqual(x.subject, { kind: 'resource', account: 'dev-account', resource: 'site-dev', environment: 'development' }); assert.ok(!('release' in x)); }
  assert.match(entries.at(-1)?.decision ?? '', /^sha256:/); assert.equal(JSON.stringify(entries).includes('human:'), false);
});

function bell(over: { policy?: typeof ESCALATION; sink?: MemorySink } = {}) {
  const d = desk(); const s = d.open(); const sink = over.sink ?? new MemorySink(); const open = () => new Escalation({ db: d.db, clock: d.clock, sink, verify: verifyReceipt, ...(over.policy ? { policy: over.policy } : {}) });
  const codes = (list: { code: string; audience: string }[]) => list.map((n) => `${n.code} ${n.audience}`); return { d, s, sink, open, codes };
}
test('an incident goes up the ladder until a person answers, and a restart repeats nothing', () => {
  const { d, s, sink, open, codes } = bell(); const [e] = s.take(regression()) as [Episode]; let bell_ = open(); const tick = () => { bell_ = open(); return codes(bell_.tick(s.list())); };
  assert.deepEqual(tick(), ['OPENED on-call']); assert.deepEqual(tick(), []); d.clock.advance(15 * MINUTE); assert.deepEqual(tick(), ['ESCALATED incident-lead']); assert.deepEqual(tick(), []);
  assert.throws(() => bell_.acknowledge(e.episode, 'agent:helper'), refuses('HUMAN_REQUIRED')); assert.throws(() => bell_.acknowledge('art_other', 'human:lead'), refuses('NOT_FOUND')); bell_.acknowledge(e.episode, 'human:lead');
  d.clock.advance(3 * HOUR); assert.deepEqual(tick(), [], 'quiet after an answer'); d.clock.advance(HOUR); assert.deepEqual(tick(), ['ESCALATED on-call'], 'but not for ever'); d.clock.advance(HOUR); assert.deepEqual(tick(), ['ESCALATED incident-lead', 'ESCALATED owner']);
  assert.deepEqual(scanValue([...sink.notices.values()]), []); for (const n of sink.notices.values()) assert.deepEqual(Object.keys(n.subject), ['kind', 'account', 'resource', 'environment']);
});
test('"it is over" is said once, only for a closed incident, and only to people who heard of it', () => {
  const { d, s, open, codes } = bell(); const [i] = look({ observations: errors(200) }).incidents as [Incident]; const [e] = s.take([i]) as [Episode]; open().tick(s.list()); d.clock.advance(2 * HOUR);
  s.verify(e.episode, []); assert.ok(!codes(open().tick(s.list())).some((c) => c.startsWith('CLOSED')), 'missing evidence is no recovery'); s.verify(e.episode, at(2, (o, t) => errors(1, o, t)));
  assert.deepEqual([codes(open().tick(s.list())), codes(open().tick(s.list()))], [['CLOSED on-call'], []]);
  const [quiet] = s.take([i]) as [Episode]; d.clock.advance(2 * HOUR); s.verify(quiet.episode, at(4, (o, t) => errors(1, o, t))); assert.equal(s.get(quiet.episode).state, 'closed'); assert.deepEqual(codes(open().tick(s.list())), []);
});
test('a flood becomes one notice with a count, and nothing is lost', () => {
  const { d, s, sink, open, codes } = bell(); const [i] = regression() as [Incident]; s.take(Array.from({ length: 30 }, (_, n) => ({ ...i, id: `art_flood${n}` })));
  const list = open().tick(s.list()); assert.equal(codes(list).filter((c) => c.startsWith('OPENED')).length, 10); const held = list.filter((n) => n.code === 'HELD_BACK'); assert.ok(held.length <= 6 && held.length > 0); assert.ok((held.at(-1)?.count ?? 0) >= 16);
  assert.equal(Number(d.db.get('SELECT count(*) AS n FROM cf_notices WHERE held = 1')?.['n']), 20); assert.equal(sink.notices.size, list.length);
});
test('a sink that is down, or whose receipt is wrong, leaves the notice waiting; a live sink does not exist', () => {
  const { d, s, sink, open } = bell(); s.take(regression()); sink.down = true; open().tick(s.list()); assert.equal(open().flush(), 1); sink.down = false; sink.forge = true; assert.equal(open().flush(), 1); sink.forge = false; assert.equal(open().flush(), 0); assert.equal(sink.notices.size, 1);
  const make = (over: object) => () => new Escalation({ db: d.db, clock: d.clock, sink, verify: verifyReceipt, ...over });
  assert.throws(make({ sink: { kind: 'mail', put: () => { throw new Error('sent'); } } as unknown as NoticeSink }), refuses('LIVE_NOTIFICATION_DISABLED'));
  for (const levels of [[], [{ audience: 'owner', afterMs: 5 }], [{ audience: 'on-call', afterMs: 0 }, { audience: 'owner', afterMs: 0 }]]) assert.throws(make({ policy: { ...ESCALATION, levels } }), refuses('POLICY_INVALID'));
});
test('a blocked incident is told to the lead at once', async () => {
  const { d, s, open, codes } = bell(); const { e } = await approved(d, s); open().tick(s.list()); s.stop('x'); assert.deepEqual(codes(open().tick(s.list())), ['BLOCKED incident-lead']); assert.equal(s.get(e.episode).reason, 'STOPPED');
});

test('during a stop nobody can approve, also after a restart, but a person can still say no', async () => {
  const d = desk(); const s = d.open(); const [e] = s.take(regression()) as [Episode]; await s.propose(e.episode, d.good, d.plan); const plan = s.get(e.episode).plan!; const before = stateDigest(d.platform.state);
  d.engine('other').stop('incident'); const later = d.open(); assert.throws(() => later.decide(e.episode, approvalOf(d.who, plan)), refuses('STOPPED')); assert.equal(later.get(e.episode).state, 'proposed');
  d.db.run('ALTER TABLE cf_stop RENAME TO cf_stop_lost'); assert.throws(() => later.decide(e.episode, approvalOf(d.who, plan)), refuses('STOPPED'), 'a stop that cannot be read counts'); d.db.run('ALTER TABLE cf_stop_lost RENAME TO cf_stop');
  assert.equal(later.decide(e.episode, approvalOf(d.who, plan, { outcome: 'denied', actions: [], expiresAt: null })).state, 'rejected'); assert.deepEqual([d.platform.calls, stateDigest(d.platform.state)], [0, before]);
  const x = desk(); const a = await approved(x); x.engine('other').stop('incident'); assert.deepEqual([(await a.s.execute(a.e.episode)).reason, x.platform.calls], ['STOPPED', 0]);
});
test('a local action is tried on a copy and undone, and nothing else can be tried', () => {
  const clock = new ManualClock(NOW); const [i] = look({ observations: errors(200) }).incidents as [Incident]; const base = propose(i, { clock, diagnosis: null, previousArtifact: null }); const workspace: Workspace = { rereads: ['x'], merged: { a: ['b'] }, drafts: [] }; const frozen = JSON.stringify(workspace);
  for (const [action, part, into] of [['evidence.reread', 'rereads', undefined], ['task.draft', 'drafts', undefined], ['incident.merge', 'merged', 'a'], ['incident.merge', 'merged', 'new'], ['incident.merge', 'merged', 'constructor']] as const) {
    const p: Proposal = { ...base, action }; const r = simulateLocal(p, workspace, { stopped: false, ...(into ? { into } : {}) });
    assert.deepEqual([r.touched, r.reversible, r.executed], [[part], true, false], action); assert.notEqual(r.before, r.after); assert.deepEqual(r, simulateLocal(p, workspace, { stopped: false, ...(into ? { into } : {}) })); assert.equal(JSON.stringify(workspace), frozen);
  }
  const twice = simulateLocal({ ...base, action: 'task.draft' }, { ...workspace, drafts: [base.id] }, { stopped: false }); assert.deepEqual([twice.touched, twice.undone], [[], twice.before]);
  assert.throws(() => simulateLocal({ ...base, action: 'task.draft' }, workspace, { stopped: true }), refuses('STOPPED')); assert.throws(() => simulateLocal({ ...base, action: 'worker.rollback' }, workspace, { stopped: false }), refuses('NOT_LOCAL'));
  assert.throws(() => simulateLocal({ ...base, action: 'task.draft', change: { kind: 'worker.rollback', artifactDigest: 'x' } }, workspace, { stopped: false }), refuses('NOT_LOCAL'));
});
