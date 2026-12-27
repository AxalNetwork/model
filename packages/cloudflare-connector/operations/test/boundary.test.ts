/** What never leaves the engine, readable differences, the dry run, and the checks before a rollback. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, scanValue } from '#shared';
import { configurationDiff, dispatchBlockers, dryRun, preview, rollbackOptions, type Change, type Plan, type WorkerState } from '../index.ts';
import { finish, lab } from '../../testing/exercises.ts';
import { approvalOf, buildArtifact, fullChange, QUEUE } from '../../testing/platform.ts';

const refuses = (code: string) => (e: unknown) => (e as { code?: string }).code === code;
/** A plan somebody edited and then gave a new digest. */
const forge = (plan: Plan, over: Partial<Plan>): Plan => { const { id: _i, digest: _d, ...body } = { ...plan, ...over }; const digest = digestOf(body); return { ...body, id: deriveId('art', 'cloudflare-plan', digest), digest }; };
const route: Change = { kind: 'route.set', routes: ['other.example.test/*'], customDomain: false };
const NEVER: Change[] = [
  { kind: 'dns.set', host: 'home', record: 'A', proxied: true }, { kind: 'waf.set', phase: 'http_ratelimit', action: 'block' }, { kind: 'access.set', host: 'admin', policy: 'bypass' }, { kind: 'secret.set', name: 'API_TOKEN' }, { kind: 'resource.delete', name: 'uploads' },
  { kind: 'database.migrate', files: [], oldCodeCompatible: 'yes' }, { kind: 'database.restore', to: 'bookmark' }, { kind: 'route.set', routes: ['x.example.test'], customDomain: true },
];

test('a forged plan for a forbidden change is refused before anything is sent, also with the approval of a person', async () => {
  const l = lab(); const engine = l.engine(); const real = await l.plan(route); assert.deepEqual(dispatchBlockers(real), []);
  for (const change of NEVER) {
    const forged = forge(real, { change, approval: { action: `cloudflare.${change.kind}`, maxAgeMs: real.approval.maxAgeMs } });
    assert.throws(() => engine.submit(forged, approvalOf(l.who, forged)), refuses('EXECUTION_DISABLED'), change.kind); assert.equal(dryRun(forged, l.platform.state).verdict, 'blocked'); assert.equal((await preview(forged, l.platform)).verdict, 'blocked');
  }
  assert.equal(l.platform.calls, 0);
});
test('each rule of the boundary refuses on its own', async () => {
  const l = lab(); const p = await l.plan(route); const [step] = p.steps; const other = (await l.plan({ kind: 'storage.create', name: 'files' })).steps; assert.ok(step);
  for (const [code, over] of [
    ['DNS_DISABLED', { change: NEVER[0]!, approval: { action: 'cloudflare.dns.set', maxAgeMs: 1 } }], ['CUSTOM_DOMAIN_CREATES_DNS', { change: { ...route, customDomain: true } as Change }], ['NOT_DEVELOPMENT', { target: { ...p.target, environment: 'staging' } }], ['PLAN_DISABLED', { execution: { mode: 'disabled', reasons: ['x'] } }],
    ['APPROVAL_RULE_CHANGED', { approval: { ...p.approval, maxAgeMs: p.approval.maxAgeMs + 1 } }], ['APPROVAL_RULE_CHANGED', { approval: { ...p.approval, action: 'cloudflare.queue.set' } }], ['STEP_NOT_ALLOWED', { steps: other }], ['STEP_NOT_ALLOWED', { steps: [] }], ['STEP_NOT_ALLOWED', { steps: [{ ...step, undo: other[0]!.do }] }], ['CHANGE_UNKNOWN', { change: { kind: 'constructor' } as unknown as Change }],
  ] as [string, Partial<Plan>][]) assert.ok(dispatchBlockers(forge(p, over)).includes(code), code);
});
test('an allowed kind with steps that the change does not ask for is refused at the first look', async () => {
  const l = lab(); const engine = l.engine(); const p = await l.plan(route); const evil = await l.plan({ ...route, routes: ['evil.example.test/*'] } as Change);
  const forged = forge(p, { steps: evil.steps, desired: evil.desired }); engine.submit(forged, approvalOf(l.who, forged));
  const r = await finish(l, engine, forged.id); assert.deepEqual([r.state, r.reason, l.platform.calls], ['refused', 'STEPS_NOT_FROM_CHANGE', 0]);
  assert.deepEqual((await preview(forged, l.platform)).blockers, ['STEPS_NOT_FROM_CHANGE']); assert.deepEqual(dryRun(forged, l.platform.state).blockers, ['STEPS_NOT_FROM_CHANGE']);
});

test('a rollback needs the exact version at the moment it runs, and not only when it was planned', async () => {
  const l = lab(); const engine = l.engine(); const good = l.platform.state.versions[0]!.artifact.digest; const bad = buildArtifact('bad');
  l.platform.state.versions.unshift({ artifact: bad, bindings: {}, durableObjectTag: 'v1' }); l.platform.state.live = [{ artifact: bad, percentage: 100 }];
  const p = await l.plan({ kind: 'worker.rollback', artifactDigest: good }); engine.submit(p, approvalOf(l.who, p));
  l.platform.state.versions = l.platform.state.versions.filter((v) => v.artifact.digest !== good);
  assert.deepEqual((await preview(p, l.platform)).blockers, ['VERSION_NOT_AVAILABLE'], 'the live state is unchanged, so only the version shows it');
  const r = await finish(l, engine, p.id); assert.deepEqual([r.state, r.reason, l.platform.calls], ['refused', 'VERSION_NOT_AVAILABLE', 0]);
});
test('the versions to go back to are listed with the reason against each', () => {
  const l = lab(); const s = l.platform.state; const [now] = s.versions; const add = (name: string, over = {}) => ({ artifact: buildArtifact(name), bindings: {}, durableObjectTag: 'v1', ...over });
  s.versions = [now!, add('fine'), add('migrated', { durableObjectTag: 'v0' }), add('orphan', { bindings: { F: { type: 'r2', value: 'gone' } } }), ...Array.from({ length: 97 }, (_, i) => add(`n${i}`))];
  const list = rollbackOptions(s); assert.equal(list.length, 100); assert.deepEqual(list.slice(0, 3).map((o) => o.refusal), [null, 'DURABLE_OBJECT_MIGRATION', 'BOUND_RESOURCE_GONE']);
  assert.deepEqual([list.at(-2)?.refusal, list.at(-1)?.refusal], [null, 'VERSION_NOT_AVAILABLE'], 'only the newest hundred can be deployed');
  s.live = [{ artifact: now!.artifact, percentage: 50 }, { artifact: buildArtifact('fine'), percentage: 50 }]; assert.ok(rollbackOptions(s).every((o) => o.refusal !== null)); assert.equal(rollbackOptions(s).length, 99);
});

test('a difference names each thing once, whatever the order, and asks the right question', () => {
  const l = lab(); const a = l.platform.state; const next = buildArtifact('next');
  const b: WorkerState = { ...structuredClone(a), versions: [{ artifact: next, bindings: { DB: { type: 'd1', value: 'other-db' }, NEW: { type: 'ai', value: 'ai' } }, durableObjectTag: 'v1' }, ...a.versions], live: [{ artifact: next, percentage: 100 }], routes: ['new.example.test/*'], queues: { jobs: { ...QUEUE, maxRetries: 1, deadLetterQueue: null } }, storage: [...a.storage, 'fresh'] };
  const d = configurationDiff(a, b); assert.deepEqual(d.map((c) => `${c.change} ${c.what} ${c.name.replace(/^sha256:.*/, 'digest')}: ${c.notes.join()}`).sort(), [
    'added binding NEW: ', 'added route new.example.test/*: ', 'added storage fresh: STAYS_AFTER_A_RECOVERY', 'added version digest: ', 'changed binding DB: OTHER_DATA_BEHIND_THE_SAME_NAME', 'changed queue jobs: FAILED_MESSAGES_ARE_DELETED,FEWER_RETRIES',
    'removed binding JOBS: CODE_MAY_STILL_USE_IT', 'removed route dev.example.test/*: THIS_ADDRESS_LOSES_THE_WORKER', 'removed version digest: ',
  ]);
  assert.deepEqual(configurationDiff(a, { ...a, routes: [...a.routes].reverse(), queues: Object.fromEntries(Object.entries(a.queues).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).reverse())])) as WorkerState['queues'] }), []);
  assert.deepEqual(configurationDiff(a, { ...a, queues: {} }).map((c) => c.notes), [['MESSAGES_WAIT_WITHOUT_A_CONSUMER']]);
  const [now] = a.live; assert.deepEqual(configurationDiff(a, { ...a, live: [...a.live, { artifact: next, percentage: 0 }] }), [], 'a version without traffic is no difference');
  const split = { ...b, live: [{ artifact: now!.artifact, percentage: 50 }, { artifact: next, percentage: 50 }] }; assert.deepEqual(configurationDiff(split, split), []); assert.deepEqual(configurationDiff(b, split).filter((c) => c.what === 'binding').map((c) => c.change), ['removed', 'removed'], 'split traffic has no single set of bindings');
  const text = structuredClone(b); text.versions[0]!.bindings['DB'] = { type: 'text', value: 'x' }; assert.deepEqual(configurationDiff(b, text).map((c) => c.notes), [['OTHER_DATA_BEHIND_THE_SAME_NAME']]);
  const back = configurationDiff(b, a); assert.deepEqual(back.map((c) => c.name).sort(), d.map((c) => c.name).sort());
});

test('a dry run is the same every time, touches nothing, and shows the way back from every step', async () => {
  const l = lab(); const p = await l.plan(fullChange('next')); const before = structuredClone(l.platform.state); const calls = [l.platform.reads, l.platform.calls]; const a = dryRun(p, l.platform.state);
  assert.deepEqual(a, dryRun(structuredClone(p), structuredClone(before))); assert.deepEqual(l.platform.state, before); assert.deepEqual([l.platform.reads, l.platform.calls], calls); assert.deepEqual(scanValue(a), []);
  assert.equal(a.verdict, 'would_apply'); assert.deepEqual(a.steps.map((s) => s.ifItStopsHere), p.steps.map(() => 'old_state')); assert.equal(a.steps[0]?.before, p.previous.digest); assert.equal(a.steps.at(-1)?.after, p.desired.digest); a.steps.slice(1).forEach((s, i) => assert.equal(s.before, a.steps[i]?.after));
  assert.deepEqual(a.leftovers, [`version:${p.artifact?.digest}`]); assert.deepEqual(a.approval, { action: 'cloudflare.worker.deploy', subject: p.digest, by: 'human', notBy: 'agent:planner-1', maxAgeMs: p.approval.maxAgeMs });
  const store = dryRun(await l.plan({ kind: 'storage.create', name: 'files' }), l.platform.state); assert.deepEqual([store.steps[0]?.ifItStopsHere, store.leftovers], ['person', ['storage:files']]);
  assert.throws(() => dryRun({ ...p, owner: 'me' }, before), refuses('PLAN_CHANGED'));
  const stale = dryRun(p, { ...before, routes: [] }); assert.deepEqual([stale.blockers, stale.steps, stale.changes, stale.leftovers], [['STATE_CHANGED'], [], [], []]);
});
test('what the dry run says is what the mock does', async () => {
  for (const change of [fullChange('next'), route, { kind: 'queue.set', queue: 'jobs', settings: { ...QUEUE, maxRetries: 5 } }, { kind: 'storage.create', name: 'files' }] as Change[]) {
    const l = lab(); const engine = l.engine(); const p = await l.plan(change); const old = structuredClone(l.platform.state); const said = dryRun(p, old); engine.submit(p, approvalOf(l.who, p));
    assert.equal((await finish(l, engine, p.id)).state, 'succeeded'); assert.deepEqual(configurationDiff(old, l.platform.state), said.changes); assert.ok(said.changes.length > 0);
  }
});
