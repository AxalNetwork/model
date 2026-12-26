import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, scanValue, validateRecord } from '#shared';
import { actor, POLICY, SOURCE_SHA } from '#test-support/records';
import { assertPlan, assertProfile, KIND_RULES, makePlan, OperationEngine, preview, receiptOf, releaseBlockers, stateDigest, wranglerConflicts, type Candidate, type Change, type MockExecutor, type Plan, type WranglerFacts } from '../index.ts';
import type { Environment } from '../../observations/index.ts';
import { finish, interruptions, lab, PROFILE, tenExercises, type Lab } from '../../testing/exercises.ts';
import { approvalOf, buildArtifact, fullChange, QUEUE, TARGET } from '../../testing/platform.ts';

const refuses = (code: string) => (e: unknown) => { assert.equal((e as { code?: string }).code, code); return true; };
const next: Change = { kind: 'worker.deploy', artifact: buildArtifact('next') };
async function ready(change: Change = next, l: Lab = lab()): Promise<Lab & { eng: OperationEngine; p: Plan }> { const p = await l.plan(change); const eng = l.engine(); eng.submit(p, approvalOf(l.who, p)); return { ...l, eng, p }; }

test('ten deployments and ten recoveries in a row, with matching digests and nothing in production', async (t) => {
  const r = await tenExercises(); t.diagnostic(JSON.stringify(r));
  assert.deepEqual([r.deployed, r.recovered, r.digestsMatch, r.productionEffects], [10, 10, 10, 0]);
});
test('an interruption at any point ends in the planned state, the old state or a call for a person', async (t) => {
  const r = await interruptions(); t.diagnostic(JSON.stringify(r));
  assert.deepEqual(r.inconsistent, []); assert.equal(r.finished, r.runs); assert.equal(r.repeatedChanges, 0, 'no change is ever sent twice');
  assert.equal(r.runs, 95); assert.ok(r.asPlanned > 0 && r.restored > 0 && r.needsPerson > 0);
});

test('the same state and wish give the same plan, and an edited plan is refused', async () => {
  const l = lab(); const a = await l.plan(next); const b = await l.plan(next);
  assert.deepEqual(a, b); assert.deepEqual(scanValue(a), []);
  assert.deepEqual(a.steps.map((s) => s.do.action), ['upload_version', 'deploy_version']); assert.equal(a.execution.mode, 'mock');
  assert.ok(a.difference.length > 0 && a.owner && a.preconditions.length && a.postconditions.length && a.recovery.mode);
  for (const edit of [{ target: { ...a.target, environment: 'production' as const } }, { artifact: buildArtifact('evil') }, { execution: { mode: 'mock' as const }, impact: 'low' as const, owner: 'me' }]) assert.throws(() => assertPlan({ ...a, ...edit }), refuses('PLAN_CHANGED'));
});

test('migrations, secrets, deletion, DNS, WAF, Access and anything outside development never run', async () => {
  const never: Change[] = [
    { kind: 'database.migrate', files: [{ name: '1.sql', digest: `sha256:${'0'.repeat(64)}`, additive: true }], oldCodeCompatible: 'yes' }, { kind: 'database.restore', to: 'bookmark' }, { kind: 'dns.set', host: 'home', record: 'A', proxied: true },
    { kind: 'access.set', host: 'admin', policy: 'bypass' }, { kind: 'waf.set', phase: 'http_ratelimit', action: 'block' }, { kind: 'secret.set', name: 'API_TOKEN' }, { kind: 'resource.delete', name: 'uploads' }, { kind: 'route.set', routes: ['x.example.test'], customDomain: true },
  ];
  const l = lab(); const eng = l.engine();
  for (const change of never) {
    const p = await l.plan(change); assert.equal(p.execution.mode, 'disabled', change.kind); assert.equal(p.steps.length, 0);
    assert.equal((await preview(p, l.platform)).verdict, 'blocked'); assert.throws(() => eng.submit(p, approvalOf(l.who, p)), refuses('EXECUTION_DISABLED'));
  }
  for (const environment of ['production', 'staging', 'preview'] as Environment[]) { const p = await l.plan(next, { ...TARGET, environment }); assert.throws(() => eng.submit(p, approvalOf(l.who, p)), refuses('EXECUTION_DISABLED')); }
  await assert.rejects(l.plan(next, { ...TARGET, environment: 'prod' as Environment }), refuses('ENVIRONMENT_UNKNOWN'));
  await assert.rejects(l.plan({ kind: 'shell.run', command: 'x' } as unknown as Change), refuses('CHANGE_UNKNOWN'));
  await assert.rejects(l.plan({ kind: 'constructor' } as unknown as Change), refuses('CHANGE_UNKNOWN'));
  assert.equal(l.platform.applied.length, 0);
  assert.throws(() => new OperationEngine({ db: l.db, port: { ...l.platform, kind: 'live' } as unknown as MockExecutor, rules: l.who.rules, clock: l.clock, holder: 'x', scopeIsCurrent: () => true }), refuses('LIVE_EXECUTION_DISABLED'));
  assert.equal(Object.keys(KIND_RULES).length, 14);
});

test('unsafe plans are refused before anyone has to approve them', async () => {
  const l = lab(); const old = l.platform.state.versions[0]!;
  const cases: [string, Change][] = [
    ['NOTHING_TO_CHANGE', { kind: 'worker.deploy', artifact: old.artifact }], ['ARTIFACT_INVALID', { kind: 'worker.deploy', artifact: { digest: 'latest', commitSha: 'main' } }], ['DURABLE_OBJECT_MIGRATION', { ...next, durableObjectTag: 'v2' } as Change],
    ['VERSION_NOT_AVAILABLE', { kind: 'worker.rollback', artifactDigest: buildArtifact('never').digest }], ['NO_DEAD_LETTER_QUEUE', { kind: 'queue.set', queue: 'jobs', settings: { ...QUEUE, deadLetterQueue: null } }],
    ['BINDING_INVALID', { ...next, bindings: { DB: { type: 'd1', value: '11111111-1111-4111-8111-111111111111/x' } } } as Change], ['NAME_INVALID', { kind: 'storage.create', name: '../x' }], ['SECRET_IN_PLAN', { ...next, bindings: { K: { type: 'text', value: `ghp_${'a'.repeat(36)}` } } } as Change],
    ['ARTIFACT_REUSED', { kind: 'binding.set', name: 'X', binding: { type: 'ai', value: 'ai' }, artifact: old.artifact }],
  ];
  for (const [code, change] of cases) await assert.rejects(l.plan(change), refuses(code), code);
  l.platform.state.versions.push({ artifact: buildArtifact('older'), bindings: {}, durableObjectTag: 'v0' }, { artifact: buildArtifact('orphan'), bindings: { F: { type: 'r2', value: 'deleted-bucket' } }, durableObjectTag: 'v1' });
  await assert.rejects(l.plan({ kind: 'worker.rollback', artifactDigest: buildArtifact('older').digest }), refuses('DURABLE_OBJECT_MIGRATION'));
  await assert.rejects(l.plan({ kind: 'worker.rollback', artifactDigest: buildArtifact('orphan').digest }), refuses('BOUND_RESOURCE_GONE'));
  l.platform.state.live = [{ artifact: old.artifact, percentage: 90 }, { artifact: buildArtifact('older'), percentage: 10 }];
  await assert.rejects(l.plan(next), refuses('SPLIT_DEPLOYMENT'));
  const read = await l.platform.read(TARGET); l.clock.advance(16 * 60_000);
  assert.throws(() => makePlan({ project: 'p', change: next, target: TARGET, from: read, requestedBy: 'agent:x' }, { clock: l.clock, profile: PROFILE }), refuses('STATE_TOO_OLD'));
});

test('a version older than the hundred newest cannot be deployed', async () => {
  const l = lab(); for (let i = 0; i < 100; i += 1) l.platform.state.versions.unshift({ artifact: buildArtifact(`n${i}`), bindings: {}, durableObjectTag: 'v1' });
  l.platform.state.live = [{ artifact: buildArtifact('n99'), percentage: 100 }];
  await assert.rejects(l.plan({ kind: 'worker.rollback', artifactDigest: buildArtifact('v0').digest }), refuses('VERSION_NOT_AVAILABLE'));
  assert.equal((await l.plan({ kind: 'worker.rollback', artifactDigest: buildArtifact('n0').digest })).steps.length, 1);
});

test('a preview reads only, and sees a changed state', async () => {
  const l = lab(); const p = await l.plan(fullChange('next')); const look = await preview(p, l.platform);
  assert.equal(look.verdict, 'would_apply'); assert.equal(look.requests.length, 4); assert.equal(l.platform.calls, 0);
  l.platform.state.routes = []; assert.deepEqual((await preview(p, l.platform)).blockers, ['STATE_CHANGED']);
  assert.deepEqual((await preview(p, { read: async () => { throw new Error('x'); } })).blockers, ['STATE_UNREADABLE']);
});

test('approvals: only a person, this exact plan, in time, not revoked, and not the one who asked', async () => {
  const cases: [string, (l: Lab, p: Plan) => ReturnType<typeof approvalOf>][] = [
    ['NOT_ALLOWED', (l, p) => approvalOf(l.who, p, { actor: actor('policy', 'auto') })], ['SUBJECT_CHANGED', (l, p) => approvalOf(l.who, p, { subject: { rel: 'subject', kind: 'Artifact', id: p.id, digest: `sha256:${'0'.repeat(64)}` } })],
    ['ACTION_NOT_GRANTED', (l, p) => approvalOf(l.who, p, { actions: ['cloudflare.queue.set'] })], ['NOT_AUTHENTIC', (l, p) => { const d = approvalOf(l.who, p); l.who.revoked.add(d.digest); return d; }], ['OWN_REQUEST', (l, p) => approvalOf(l.who, p, { actor: actor('human', 'asker'), requestedBy: 'agent:x' })],
    ['EXPIRED', (l, p) => { const d = approvalOf(l.who, p); l.clock.advance(90_000_000); return d; }], ['APPROVAL_STALE', (l, p) => { const d = approvalOf(l.who, p); l.clock.advance(5 * 3_600_000); return d; }],
  ];
  for (const [code, approve] of cases) {
    const l = lab(); let p = await l.plan(next);
    if (code === 'OWN_REQUEST') p = makePlan({ project: p.project, change: next, target: TARGET, from: await l.platform.read(TARGET), requestedBy: 'human:asker' }, { clock: l.clock, profile: PROFILE });
    assert.throws(() => l.engine().submit(p, approve(l, p)), refuses(code), code); assert.equal(l.platform.calls, 0);
  }
});

test('an approval that ends between the steps takes the change back', async () => {
  for (const [reason, act] of [['NOT_AUTHENTIC', (l: Lab) => l.who.revoked.add([...l.db.all('SELECT decision FROM cf_operations')].map((r) => (JSON.parse(String(r['decision'])) as { digest: string }).digest)[0]!)], ['STOPPED', (l: Lab) => l.engine('other').stop('incident')], ['APPROVAL_STALE', (l: Lab) => l.clock.advance(5 * 3_600_000)]] as const) {
    const s = await ready(fullChange('next')); const before = stateDigest(s.platform.state);
    s.platform.beforeRead.set(s.platform.reads + 6, () => act(s)); // after the deployment, before the triggers
    const r = await finish(s, s.eng, s.p.id);
    assert.deepEqual([r.state, r.reason], ['recovered', reason]); assert.equal(stateDigest(s.platform.state), before);
  }
});

test('when the session ends in the middle, nothing more is sent, not even the way back', async () => {
  const s = await ready(fullChange('next')); s.platform.beforeRead.set(s.platform.reads + 6, () => { s.scope.live = false; });
  const r = await finish(s, s.eng, s.p.id); const calls = s.platform.calls;
  assert.deepEqual([r.state, r.reason], ['needs_person', 'SCOPE_REVOKED']); await s.eng.run(s.p.id); assert.equal(s.platform.calls, calls);
});

test('permission that ends while the state is read stops the request', async () => {
  for (const [reason, end] of [['SCOPE_REVOKED', (l: Lab) => { l.scope.live = false; }], ['STOPPED', (l: Lab) => l.engine('other').stop('x')]] as const) {
    const s = await ready(); s.platform.beforeRead.set(s.platform.reads + 2, () => end(s));
    assert.deepEqual([(await s.eng.run(s.p.id)).reason, s.platform.calls], [reason, 0]);
  }
  const back = await ready(); back.platform.unhealthy.add(buildArtifact('next').digest); // the way back: reads 7 to 9 follow the failed check
  back.platform.beforeRead.set(back.platform.reads + 8, () => { back.scope.live = false; });
  assert.deepEqual([(await back.eng.run(back.p.id)).reason, back.platform.calls], ['SCOPE_REVOKED', 2]);
});

test('a stop voids every earlier approval, and only a person can lift it', async () => {
  const s = await ready(); s.clock.advance(1_000); s.eng.stop('incident');
  assert.deepEqual([(await s.eng.run(s.p.id)).state, s.platform.calls], ['refused', 0]);
  const stop = s.eng.stopped(s.p.project)!; s.clock.advance(1_000);
  assert.throws(() => s.eng.allow(approvalOf(s.who, s.p), s.p.project), refuses('SCOPE_MISMATCH'));
  s.eng.allow(s.who.approve(stop, 'cloudflare.resume'), s.p.project); assert.equal(s.eng.stopped(s.p.project), null);
  const again = await s.plan({ kind: 'worker.deploy', artifact: buildArtifact('later') });
  assert.throws(() => s.eng.submit(again, approvalOf(s.who, again, { createdAt: '2026-12-24T12:00:00.500Z' })), refuses('APPROVAL_BEFORE_STOP'));
  s.eng.submit(again, approvalOf(s.who, again)); assert.equal((await s.eng.run(again.id)).state, 'succeeded');
});

test('a state that changed since the plan costs nothing, and one that changes during it stops the work', async () => {
  const stale = await ready(); stale.platform.state.routes = ['elsewhere/*'];
  assert.deepEqual([(await stale.eng.run(stale.p.id)).reason, stale.platform.calls], ['STALE_STATE', 0]);
  const during = await ready(fullChange('next')); during.platform.beforeRead.set(during.platform.reads + 6, () => { during.platform.state.storage.push('someone-elses'); });
  const r = await finish(during, during.eng, during.p.id);
  assert.deepEqual([r.state, r.reason], ['needs_person', 'CONCURRENT_CHANGE']);
  assert.ok(during.platform.state.storage.includes('someone-elses'), 'the work of others is left alone');
});

test('no answer: the change is looked up, never sent again, and "not yet" is not "no"', async () => {
  for (const [fault, end] of [['lost_after', 'succeeded'], ['late', 'succeeded'], ['lost_before', 'recovered']] as const) {
    const s = await ready(); s.platform.faults.set(2, fault);
    const first = await s.eng.run(s.p.id);
    if (fault !== 'lost_after') { assert.deepEqual([first.state, first.reason], ['unknown', 'AMBIGUOUS_COMPLETION']); assert.equal((await s.eng.run(s.p.id)).state, 'unknown', 'too early to say'); }
    assert.equal((await finish(s, s.eng, s.p.id)).state, end, fault);
    assert.equal(s.platform.applied.filter((k) => k === `${s.p.id}:1:do`).length, fault === 'lost_before' ? 0 : 1);
  }
});

test('an unsettled operation blocks its target, and a finished one is only reported', async () => {
  const s = await ready(); s.platform.faults.set(2, 'late'); await s.eng.run(s.p.id);
  const other = await s.plan({ kind: 'storage.create', name: 'more' }); s.eng.submit(other, approvalOf(s.who, other));
  await assert.rejects(s.eng.run(other.id), refuses('TARGET_UNSETTLED'));
  const done = await finish(s, s.eng, s.p.id); const calls = s.platform.calls;
  assert.deepEqual(await s.eng.run(s.p.id), done); assert.deepEqual(s.eng.submit(s.p, approvalOf(s.who, s.p)), done); assert.equal(s.platform.calls, calls);
  await assert.rejects(s.eng.run('art_missing000'), refuses('NOT_FOUND'));
});

test('two processes: the second waits, and one that lost its lease sends nothing', async () => {
  const s = await ready(); const second = s.engine('engine-2');
  let taken: Promise<unknown> | undefined;
  s.platform.beforeRead.set(s.platform.reads + 1, () => { taken ??= assert.rejects(second.run(s.p.id), refuses('TARGET_BUSY')); });
  assert.equal((await s.eng.run(s.p.id)).state, 'succeeded'); await taken;

  const l = await ready(fullChange('next')); const heir = l.engine('engine-2'); let result: Promise<unknown> | undefined;
  l.platform.beforeRead.set(l.platform.reads + 2, () => { l.clock.advance(61_000); result ??= heir.run(l.p.id); });
  await assert.rejects(l.eng.run(l.p.id), refuses('LEASE_LOST')); await result;
  assert.equal(heir.result(l.p.id).state, 'succeeded'); assert.equal(new Set(l.platform.applied).size, l.platform.applied.length);
  const twice = await ready(); const both = await Promise.allSettled([twice.eng.run(twice.p.id), twice.eng.run(twice.p.id)]);
  assert.deepEqual(both.map((b) => b.status), ['fulfilled', 'rejected']);
});

test('a recovery that fails, a store that stays and an unknown health all end with a person or the old state', async () => {
  const broken = await ready(fullChange('next')); broken.platform.unhealthy.add(buildArtifact('next').digest); broken.platform.faults.set(5, 'refuse');
  const r = await finish(broken, broken.eng, broken.p.id); assert.deepEqual([r.state, r.reason], ['needs_person', 'RECOVERY_STEP_FAILED']);
  const store = await ready({ kind: 'storage.create', name: 'more' }); store.platform.healthKnown = false;
  assert.deepEqual([(await store.eng.run(store.p.id)).reason, store.platform.state.storage], ['LEFTOVER_RESOURCE', ['uploads', 'more']]);
  const blind = await ready(); blind.platform.healthKnown = false;
  assert.deepEqual([(await blind.eng.run(blind.p.id)).reason], ['RECOVERY_NOT_VERIFIED:HEALTH_UNKNOWN'], 'health that cannot be read is not good health');
});

test('the change of somebody else is never overwritten', async () => {
  const s = await ready(fullChange('next')); s.platform.beforeRead.set(s.platform.reads + 7, () => { s.platform.state.routes = ['theirs/*']; }); // just before the routes are set
  assert.equal((await finish(s, s.eng, s.p.id)).reason, 'CONCURRENT_CHANGE'); assert.deepEqual(s.platform.state.routes, ['theirs/*']); assert.equal(s.platform.calls, 2);
});

test('an answer that says yes is not enough: the state and the artifact have to show it', async () => {
  const silent = await ready(); silent.platform.faults.set(2, 'silent'); const before = stateDigest(silent.platform.state);
  assert.deepEqual([(await silent.eng.run(silent.p.id)).reason, (await finish(silent, silent.eng, silent.p.id)).state, stateDigest(silent.platform.state)], ['NOT_VISIBLE', 'recovered', before]);
  const wrong = await ready(); const probe = wrong.platform.probe.bind(wrong.platform); let first = true;
  wrong.platform.probe = async (t) => { const real = await probe(t); if (!first) return real; first = false; return { ...real, artifactDigest: buildArtifact('other').digest }; };
  assert.deepEqual([(await finish(wrong, wrong.eng, wrong.p.id)).state, wrong.eng.result(wrong.p.id).reason], ['recovered', 'WRONG_ARTIFACT_SERVES']);
});

test('a finished operation is never judged again after later changes', async () => {
  const s = await ready(); await s.eng.run(s.p.id); const calls = s.platform.calls; s.platform.unhealthy.add(buildArtifact('next').digest);
  assert.equal((await s.eng.run(s.p.id)).state, 'succeeded'); assert.equal(s.platform.calls, calls);
});

test('defence in depth: a policy decision, a forged production plan and an unreadable state', async () => {
  const l = lab(); const p = await l.plan(next); l.who.rules.deciders.mayDecide = () => true;
  assert.throws(() => l.engine().submit(p, approvalOf(l.who, p, { actor: actor('policy', 'auto') })), refuses('HUMAN_REQUIRED'));
  const { id: _, digest: __, ...body } = p; const forged = { ...body, target: { ...TARGET, environment: 'production' as const } }; const digest = digestOf(forged);
  const plan: Plan = { ...forged, id: deriveId('art', 'cloudflare-plan', digest), digest };
  assert.throws(() => l.engine().submit(plan, approvalOf(l.who, plan)), refuses('EXECUTION_DISABLED'));
  const s = await ready(); s.platform.read = async () => { throw new Error('down'); };
  assert.deepEqual([(await s.eng.run(s.p.id)).reason, s.platform.calls], ['STATE_UNREADABLE', 0]);
});

test('a changed row in the journal is not trusted', async () => {
  const s = await ready(); s.db.run("UPDATE cf_operations SET plan = replace(plan, '\"development\"', '\"production\"')");
  await assert.rejects(s.eng.run(s.p.id), refuses('PLAN_CHANGED')); assert.equal(s.platform.calls, 0);
});

test('receipts are valid shared records and say unknown when it is', async () => {
  const s = await ready(); const decision = approvalOf(s.who, s.p); const at = { startedAt: '2026-12-24T12:00:00.000Z', finishedAt: '2026-12-24T12:01:00.000Z', policyVersion: POLICY, sourceSha: SOURCE_SHA };
  s.platform.faults.set(2, 'late');
  const open = receiptOf(s.p, await s.eng.run(s.p.id), decision, at); const done = receiptOf(s.p, await finish(s, s.eng, s.p.id), decision, at);
  assert.deepEqual([open.status, open.effect, done.status, done.effect], ['unknown', 'unknown', 'succeeded', 'confirmed']);
  for (const x of [open, done]) assert.equal(validateRecord(x, { project: s.p.project, kind: 'OperationReceipt' }).ok, true);
});

const green: Candidate = { commitSha: 'c'.repeat(40), branch: 'main', behindCommits: 2, behindMs: 60_000, olderThanLive: false, rollbackClass: 'auto', checks: PROFILE.requiredChecks.map((c) => ({ ...c, headSha: 'c'.repeat(40), branch: 'main', event: 'push', attempt: 1, conclusion: 'success' })) };
test('a production plan is only a handoff to the StudioOS release, with its six checks', async () => {
  assertProfile(PROFILE); assert.equal(PROFILE.requiredChecks.length, 6);
  const l = lab(); const p = await l.plan(next, { ...TARGET, environment: 'production' });
  assert.equal(p.handoff?.workflow, '.github/workflows/cloudflare-worker-deploy.yml'); assert.equal(p.handoff.commitSha, buildArtifact('next').commitSha);
  assert.deepEqual((await preview(p, l.platform)).blockers, ['PRODUCTION_DISABLED', 'RELEASE_EVIDENCE_MISSING']);
  assert.deepEqual((await preview(p, l.platform, { candidate: green, profile: PROFILE })).blockers, ['PRODUCTION_DISABLED'], 'green checks do not unlock it');
  assert.deepEqual(releaseBlockers(green, PROFILE), []);
  const last = green.checks.at(-1)!;
  for (const [want, over] of [
    ['CHECK_MISSING:scan', { checks: green.checks.slice(0, -1) }], ['CHECK_NOT_GREEN:scan', { checks: [...green.checks, { ...last, attempt: 2, conclusion: null }] }], ['CHECK_NOT_TRUSTED:scan', { checks: [...green.checks.slice(0, -1), { ...last, headSha: 'd'.repeat(40) }] }],
    ['CHECK_NOT_TRUSTED:scan', { checks: [...green.checks, last] }], ['CHECK_NOT_GREEN:scan', { checks: [...green.checks.slice(0, -1), { ...last, conclusion: 'skipped' }] }], ['NOT_ON_RELEASE_BRANCH', { branch: 'feature' }], ['TOO_FAR_BEHIND', { behindCommits: 31 }], ['DISTANCE_UNKNOWN', { behindMs: null }], ['LIVE_VERSION_UNKNOWN', { olderThanLive: null }], ['OLDER_THAN_LIVE', { olderThanLive: true }], ['COMMIT_INVALID', { commitSha: 'main' }],
  ] as const) assert.ok(releaseBlockers({ ...green, ...over } as Candidate, PROFILE).includes(want), want);
});
test('a configuration that breaks the Wrangler rules of StudioOS is named', () => {
  const good: WranglerFacts = { name: 'studioos', main: 'cloudflare-worker/src/index.ts', workersDev: false, uploadSourceMaps: false, routes: [{ pattern: 'axal.vc', customDomain: true }, { pattern: 'app.axal.vc', customDomain: true }], environments: ['production', 'preview'], queues: PROFILE.queues };
  assert.deepEqual(wranglerConflicts(good, PROFILE), []);
  for (const [want, over] of [['WORKERS_DEV_MUST_BE_OFF', { workersDev: null }], ['SOURCE_MAPS_MUST_BE_OFF', { uploadSourceMaps: null }], ['PATH_ROUTE_BREAKS_ASSETS', { routes: [...good.routes, { pattern: 'axal.vc/api/*', customDomain: false }] }], ['CUSTOM_DOMAIN_MISSING', { routes: good.routes.slice(1) }], ['ENVIRONMENT_MISSING', { environments: [] }], ['WORKER_IDENTITY', { name: 'other' }], ['QUEUE_DIFFERS:studioos-job-queue', { queues: {} }]] as const) assert.ok(wranglerConflicts({ ...good, ...over } as WranglerFacts, PROFILE).includes(want), want);
});
