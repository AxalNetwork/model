import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { canonicalize, digestOf, ManualClock, openDatabase, type AxalError } from '#shared';
import { attest, attestationRefusal, isGenuineEntry, loadPolicy, parseDirectory, parsePolicy, withDigest, type CapabilityGrant, type GrantBundle, type PolicyDocument } from './index.ts';
import { directoryDocument, HOUR, keyIdOf, PROJECT, signerOf, START, TASK_ID, World } from './testing.ts';

const read = { capabilities: ['source.read'], resources: [{ type: 'path' as const, id: 'cloudflare-worker/src/' }], dataClasses: ['public_source' as const] };
const file = { type: 'path' as const, id: 'cloudflare-worker/src/index.ts', dataClass: 'public_source' as const };
const refusedCode = (w: World, bundle: GrantBundle): string | null => { const a = w.engine.admitGrant(bundle); return a.ok ? null : a.code; };
const hasCode = (code: string) => (e: unknown): boolean => (e as AxalError).code === code;

test('a grant is refused when it gives more than policy allows its holder', () => {
  const w = new World();
  const cases: [string, GrantBundle, string][] = [
    ['reader receives write', w.bundle(w.grant('agent:reader-1', { ...read, capabilities: ['patch.write'] })), 'CAPABILITY_NOT_PERMITTED'],
    ['writer receives review', w.bundle(w.grant('agent:writer-1', { ...read, capabilities: ['source.read', 'review.record'] })), 'CAPABILITY_NOT_PERMITTED'],
    ['agent receives publication', w.bundle(w.grant('agent:coordinator-1', { ...read, capabilities: ['handoff.publish_mock'] })), 'CAPABILITY_NOT_PERMITTED'],
    ['a forbidden capability', w.bundle(w.grant('agent:reader-1', { ...read, capabilities: ['venture.agent.run'] })), 'CAPABILITY_NOT_PERMITTED'],
    ['a wider data class', w.bundle(w.grant('agent:reader-1', { ...read, dataClasses: ['customer_data'] })), 'DATA_CLASS_FORBIDDEN'],
    ['longer than the limit', w.bundle(w.grant('agent:reader-1', { ...read, expiresAt: w.now(8 * 24 * HOUR) })), 'GRANT_TOO_LONG'],
    ['another project', w.bundle(w.grant('agent:reader-1', { ...read, project: 'another-project' })), 'PROJECT_MISMATCH'],
    ['another policy', w.bundle(w.grant('agent:reader-1', { ...read, policyVersion: 'policy-2025.1.0' })), 'POLICY_CHANGED'],
    ['an escaping path', w.bundle(w.grant('agent:reader-1', { ...read, resources: [{ type: 'path', id: '../' }] })), 'GRANT_INVALID'],
    ['an unknown principal', w.bundle(w.grant('agent:nobody', read)), 'PRINCIPAL_UNKNOWN'],
    ['a decider without the role', w.bundle(w.grant('agent:reader-1', read), 'human:observer-1'), 'DECIDER_NOT_ALLOWED'],
    ['a denied decision', w.bundle(w.grant('agent:reader-1', read), 'human:approver-1', { outcome: 'denied', actions: [] }), 'DECISION_MISMATCH'],
    ['a decision for something else', w.bundle(w.grant('agent:reader-1', read), 'human:approver-1', { actions: ['plan.run'] }), 'DECISION_MISMATCH'],
  ];
  for (const [name, bundle, code] of cases) assert.equal(refusedCode(w, bundle), code, name);
});

test('an approval is worth nothing without the approver\'s own signature', () => {
  const w = new World();
  const good = w.bundle(w.grant('agent:reader-1', read));
  // An agent can write a well-formed decision that names a person. The shared contract accepts it.
  assert.equal(refusedCode(w, { ...good, attestation: w.sign('agent:reader-1', 'decision', good.decision.digest) }), 'DECISION_FORGED');
  // It can also copy a real signature from another purpose.
  assert.equal(refusedCode(w, { ...good, attestation: w.sign('human:approver-1', 'review', good.decision.digest) }), 'DECISION_FORGED');
  // Or widen the grant after approval.
  const { digest: _digest, ...body } = good.grant;
  assert.equal(refusedCode(w, { ...good, grant: withDigest({ ...body, resources: [{ type: 'path', id: 'frontend/' }] }) as CapabilityGrant }), 'DECISION_MISMATCH');
  assert.equal(refusedCode(w, { ...good, grant: { ...good.grant, maxUses: 9999 } }), 'GRANT_INVALID');
  assert.equal(refusedCode(w, good), null);
  assert.equal(refusedCode(w, good), null, 'admitting the same grant again changes nothing');
});

test('path grants and signed requests reject nonportable path names', () => {
  const w = new World(), { grant } = w.issue('agent:reader-1', read);
  for (const id of ['C:/example', 'cloudflare-worker/src/example\n.ts', 'cloudflare-worker/src/example\u202e.ts']) {
    const invalid = w.grant('agent:reader-1', { ...read, resources: [{ type: 'path', id }] });
    assert.equal(refusedCode(w, w.bundle(invalid)), 'GRANT_INVALID');
    const answered = w.engine.authorize(w.signed(grant, 'source.read', { ...file, id }));
    assert.ok(!answered.allowed && answered.code === 'REQUEST_INVALID');
  }
});

test('a backdated or future decision is refused', () => {
  const w = new World();
  const grant = w.grant('agent:reader-1', read);
  const early = new ManualClock('2026-12-24T11:00:00.000Z');
  const { decision } = w.bundle(grant);
  assert.equal(refusedCode(w, { grant, decision, attestation: attest(signerOf('human:approver-1'), { purpose: 'decision', project: PROJECT, digest: decision.digest }, early) }), 'DECISION_FORGED');
  const later = w.bundle(grant, 'human:approver-1', { createdAt: w.now(2000) });
  assert.equal(refusedCode(w, later), 'DECISION_FORGED');
});

test('a revoked key invalidates what it signed earlier', () => {
  const w = new World();
  const { grant } = w.issue('agent:reader-1', read);
  assert.ok(w.engine.authorize(w.signed(grant, 'source.read', file)).allowed);
  w.clock.advance(1000);
  assert.ok(w.revoke({ type: 'key', id: keyIdOf('human:approver-1') }, 'human:approver-2').ok);
  const v = w.engine.authorize(w.signed(grant, 'source.read', file));
  assert.equal(!v.allowed && v.code, 'GRANT_REVOKED');
  const next = w.bundle(w.grant('agent:reader-1', read));
  assert.equal(refusedCode(w, next), 'DECISION_FORGED', 'the thief cannot issue more');
});

test('only the right principal can revoke, and anybody can stop the project', () => {
  const w = new World();
  const { grant } = w.issue('agent:reader-1', read);
  const code = (r: ReturnType<World['revoke']>) => (r.ok ? null : r.code);
  assert.equal(code(w.revoke({ type: 'grant', id: grant.id }, 'agent:writer-1')), 'REVOCATION_NOT_ALLOWED');
  assert.equal(code(w.revoke({ type: 'principal', id: 'agent:reader-1' }, 'agent:writer-1')), 'REVOCATION_NOT_ALLOWED');
  assert.equal(code(w.revoke({ type: 'project', id: 'another-project' })), 'REVOCATION_INVALID');
  const forged = w.revocation({ type: 'grant', id: grant.id });
  const refused = w.engine.revoke(forged.revocation, w.sign('agent:writer-1', 'revocation', forged.revocation.digest));
  assert.equal(!refused.ok && refused.code, 'REVOCATION_FORGED');
  assert.ok(w.engine.authorize(w.signed(grant, 'source.read', file)).allowed, 'refused revocations change nothing');
  assert.equal(code(w.revoke({ type: 'key', id: keyIdOf('agent:writer-2') }, 'agent:writer-2')), null, 'a principal can give up its own key');
  assert.equal(code(w.revoke({ type: 'project', id: PROJECT }, 'agent:reader-1')), null);
  assert.equal(w.engine.recheck('unknown'), 'REQUEST_INVALID');
});

test('after a project stop, only authority approved later works', () => {
  const w = new World();
  const before = w.issue('agent:reader-1', read).grant;
  assert.ok(w.revoke({ type: 'project', id: PROJECT }, 'agent:reader-1').ok);
  const sameInstant = w.bundle(w.grant('agent:reader-1', read));
  w.engine.admitGrant(sameInstant);
  const denied = (g: CapabilityGrant) => { const v = w.engine.authorize(w.signed(g, 'source.read', file)); return v.allowed ? null : v.code; };
  assert.equal(denied(sameInstant.grant), 'PROJECT_HALTED');
  w.clock.advance(1);
  assert.equal(denied(before), 'PROJECT_HALTED');
  assert.equal(denied(w.issue('agent:reader-1', read).grant), null);
});

test('recheck notices a revocation, an expiry and a lost lease during a long operation', () => {
  const start = (setup: (w: World, grant: CapabilityGrant) => void): string | null => {
    const w = new World();
    const { grant } = w.issue('agent:writer-1', { ...read, capabilities: ['patch.write'], expiresAt: w.now(HOUR) });
    const v = w.engine.authorize(w.signed(grant, 'patch.write', file, { fence: 1 }));
    assert.ok(v.allowed);
    assert.equal(w.engine.recheck(v.receipt.entry.digest), null);
    setup(w, grant);
    return w.engine.recheck(v.receipt.entry.digest);
  };
  assert.equal(start((w) => w.clock.advance(HOUR)), 'GRANT_EXPIRED');
  assert.equal(start((w, g) => { w.revoke({ type: 'grant', id: g.id }); }), 'GRANT_REVOKED');
  assert.equal(start((w) => { w.fence.current = null; }), 'FENCE_STALE');
  assert.equal(start((w) => { w.clock.advance(120_000); }), null, 'the age limit is for new requests');
});

test('an error in any port is a denial and never an exception that a caller could swallow', () => {
  const w = new World({ classify: () => { throw new Error('the index is down'); } });
  const { grant } = w.issue('agent:reader-1', read);
  const v = w.engine.authorize(w.signed(grant, 'source.read', file));
  assert.equal(!v.allowed && v.code, 'POLICY_ERROR');
  for (const junk of [null, 'x', 1, [], {}, { kind: 'AuthorizationRequest' }, { get id() { throw new Error('boom'); } }]) {
    const answer = w.engine.authorize({ request: junk, proof: junk });
    assert.equal(!answer.allowed && answer.code, 'REQUEST_INVALID');
  }
});

test('a denied request id stays used, but a stranger cannot burn it', () => {
  const w = new World();
  const { grant } = w.issue('agent:reader-1', read);
  const request = w.request(grant, 'source.read', file);
  assert.equal(w.engine.authorize(w.signRequest(request, 'agent:writer-1')).allowed, false);
  assert.ok(w.engine.authorize(w.signRequest(request)).allowed);
  const bad = w.request(grant, 'graph.query', { type: 'graph', id: 'x', dataClass: 'public_source' });
  assert.equal(w.engine.authorize(w.signRequest(bad)).allowed, false);
  const again = w.engine.authorize(w.signRequest(bad));
  assert.equal(!again.allowed && again.code, 'REQUEST_REPLAYED');
});

test('receipts are redacted, chained and signed', () => {
  const w = new World();
  const { grant } = w.issue('agent:reader-1', { ...read, resources: [{ type: 'path', id: 'docs/' }] });
  const secretName = 'docs/acquisition-of-example-gmbh.md';
  const allow = w.engine.authorize(w.signed(grant, 'source.read', { ...file, id: secretName }));
  const denied = w.engine.authorize(w.signed(grant, 'source.read', { ...file, id: 'frontend/acquisition.md' }));
  assert.ok(allow.allowed && !denied.allowed);
  assert.doesNotMatch(canonicalize(w.engine.audit.entries()), /acquisition/);
  assert.ok(isGenuineEntry(allow.receipt, w.engine.directory, 'policy:kernel'));

  // A receipt that says allow but was not written by the kernel.
  const { digest: _digest, ...body } = denied.receipt.entry;
  const changed = { ...body, body: { ...body.body, verdict: 'allow', code: null } };
  const forged = { ...changed, digest: digestOf(changed) };
  assert.equal(isGenuineEntry({ entry: forged, attestation: denied.receipt.attestation }, w.engine.directory, 'policy:kernel'), false);
  assert.equal(isGenuineEntry({ entry: forged, attestation: w.sign('agent:reader-1', 'audit', forged.digest) }, w.engine.directory, 'policy:kernel'), false);
  assert.equal(w.engine.recheck(forged.digest), 'REQUEST_INVALID');
});

test('the log refuses edits and shows them when the file was changed anyway', () => {
  const fresh = () => { const w = new World(); const { grant } = w.issue('agent:reader-1', read); for (let i = 0; i < 3; i += 1) w.engine.authorize(w.signed(grant, 'source.read', file)); return w; };
  const w = fresh();
  assert.throws(() => w.db.run('DELETE FROM security_audit WHERE sequence = 2'), /append-only/);
  assert.throws(() => w.db.run("UPDATE security_audit SET body = '{}'"), /append-only/);
  assert.ok(w.revoke({ type: 'connection', id: 'connection-1' }).ok);
  assert.throws(() => w.db.run('DELETE FROM security_revocations'), /append-only/, 'a revocation cannot be undone');
  const anchor = fresh().engine.audit.head();
  assert.ok(anchor);
  const damage = (sql: string): string[] => { const x = fresh(); x.db.run('DROP TRIGGER security_audit_no_update'); x.db.run('DROP TRIGGER security_audit_no_delete'); x.db.run(sql); return x.engine.audit.problems(x.engine.directory, anchor); };
  assert.deepEqual(damage('DELETE FROM security_audit WHERE sequence = 99'), []);
  assert.match(damage('DELETE FROM security_audit WHERE sequence = 2').join(), /out of sequence.*does not follow/);
  assert.match(damage(`UPDATE security_audit SET body = replace(body, '"allow"', '"deny"') WHERE sequence = 3`).join(), /3: forged or changed/);
  assert.match(damage('DELETE FROM security_audit WHERE sequence = 4').join(), /anchored entry is missing/, 'a cut tail needs the anchor');
});

test('authority survives a restart', () => {
  const clock = new ManualClock(START);
  const db = openDatabase(':memory:', { clock });
  const first = new World({ db, clock });
  const { grant } = first.issue('agent:reader-1', read);
  const signed = first.signed(grant, 'source.read', file);
  assert.ok(first.engine.authorize(signed).allowed);
  first.revoke({ type: 'grant', id: grant.id });
  const second = new World({ db, clock });
  const replay = second.engine.authorize(signed);
  assert.equal(!replay.allowed && replay.code, 'REQUEST_REPLAYED');
  assert.ok(second.engine.isRevoked('grant', grant.id));
  assert.deepEqual(second.engine.audit.problems(second.engine.directory), []);
});

test('the planner gets an authority that refuses unsigned decisions', () => {
  const w = new World();
  const authority = w.engine.plannerAuthority();
  const plan = w.decide({ kind: 'Artifact', id: 'art_00000000000000bb', digest: digestOf('plan') }, { decisionType: 'task_authorization', actions: ['plan.run'] });
  assert.equal(authority.isAuthentic(plan.decision), false, 'not admitted yet');
  assert.ok(w.engine.admitDecision(plan.decision, plan.attestation).ok);
  assert.equal(authority.isAuthentic(plan.decision), true);
  // A known id with other content is a forgery, whether or not its digest was recomputed.
  assert.equal(authority.isAuthentic({ ...plan.decision, actions: ['plan.cancel'] }), false);
  assert.equal(authority.isAuthentic({ ...plan.decision, digest: digestOf('other') }), false);
  w.clock.advance(1);
  assert.ok(w.revoke({ type: 'task', id: TASK_ID }).ok);
  assert.equal(authority.isAuthentic(plan.decision), false);
  assert.equal(authority.mayDecide('human:approver-1', 'plan.run'), true);
  for (const action of ['budget.reserve', 'model.pin', 'memory.admit', 'memory.resolve', 'memory.activate', 'research.read', 'rights.index', 'rights.store', 'rights.retrieve']) assert.equal(authority.mayDecide('human:approver-1', action), true);
  for (const [who, what] of [['human:observer-1', 'plan.run'], ['agent:coordinator-1', 'plan.run'], ['human:approver-1', 'product.deploy'], ['human:nobody', 'plan.run'], ['human:observer-1', 'budget.reserve'], ['agent:coordinator-1', 'model.pin'],
    ['human:approver-1', 'coordination.enable'], // no remote service may be switched on, so nobody can approve it
    ['agent:coordinator-1', 'memory.admit'], ['human:approver-1', 'rights.train'], ['human:approver-1', 'rights.commercial'], ['human:approver-1', 'rights.redistribute']] as const) // the repository owner has not opened these
    assert.equal(authority.mayDecide(who, what), false);
});

test('a policy or directory that contradicts itself does not load', () => {
  const base = JSON.parse(readFileSync(new URL('./policy.v1.json', import.meta.url), 'utf8')) as PolicyDocument;
  const first = base.capabilities[0];
  assert.ok(first);
  const broken = (over: Partial<PolicyDocument>) => assert.throws(() => parsePolicy({ ...base, ...over }), hasCode('POLICY_INVALID'));
  broken({ capabilities: [...base.capabilities, { ...first, id: 'product.merge' }] });
  broken({ capabilities: [...base.capabilities, { ...first, id: 'venture.read', plane: 'venture_agents' }] });
  broken({ capabilities: [...base.capabilities, { ...first, id: 'other.read', plane: 'venture_agents' }] });
  broken({ capabilities: [...base.capabilities, { ...first, id: 'other.read', dataClasses: ['customer_data'] }] });
  broken({ capabilities: [...base.capabilities, { ...first, id: 'other.read', dataClasses: ['sealed_evaluation'] }] });
  broken({ capabilities: [...base.capabilities, first] });
  broken({ decisions: [{ action: 'plan.run', roles: ['write'] }] });
  const doc = directoryDocument();
  const withRoles = (id: string, roles: string[]) => ({ ...doc, principals: doc.principals.map((p) => (p.id === id ? { ...p, roles } : p)) });
  for (const [id, roles] of [['agent:writer-1', ['write', 'review']], ['agent:writer-1', ['approve']], ['agent:writer-1', ['publish']], ['human:approver-1', ['approve', 'write']]] as const) assert.throws(() => parseDirectory(withRoles(id, [...roles])), hasCode('DIRECTORY_INVALID'));
  assert.throws(() => parseDirectory({ ...doc, principals: doc.principals.map((p) => ({ ...p, keys: doc.principals[0]?.keys })) }), hasCode('DIRECTORY_INVALID'), 'shared key');
});

test('the policy names all eight planes, and only the seven inside have capabilities', () => {
  const policy = loadPolicy();
  assert.equal(policy.planes.length, 8);
  assert.deepEqual(policy.planes.filter((p) => !p.inside).map((p) => p.id), ['venture_agents']);
  assert.ok(policy.capabilities.every((c) => c.effect !== 'write' || c.fence || ['review.record', 'handoff.prepare', 'handoff.publish_mock'].includes(c.id)), 'every other write needs a fence');
});

test('a signature is bound to its purpose, project, digest and key period', () => {
  const w = new World();
  const digest = digestOf('x');
  const check = (value: unknown, over: object = {}) => attestationRefusal(value, { directory: w.engine.directory, purpose: 'decision', digest, principalId: 'human:approver-1', nowMs: w.clock.nowMs(), skewMs: 0, isRevoked: () => false, ...over });
  const good = w.sign('human:approver-1', 'decision', digest);
  assert.equal(check(good), null);
  assert.equal(check(good, { purpose: 'review' }), 'PROOF_INVALID');
  assert.equal(check(good, { digest: digestOf('y') }), 'PROOF_INVALID');
  assert.equal(check(good, { principalId: 'human:approver-2' }), 'PROOF_INVALID');
  assert.equal(check({ ...good, project: 'another-project' }), 'PROOF_INVALID');
  assert.equal(check({ ...good, signedAt: '2026-12-24T11:59:59.000Z' }), 'PROOF_INVALID');
  assert.equal(check({ ...good, keyId: keyIdOf('human:approver-2') }), 'PROOF_INVALID');
  assert.equal(check(w.sign('human:approver-1', 'decision', digest, new ManualClock('2028-06-01T00:00:00.000Z')), { nowMs: Date.UTC(2029, 0) }), 'PROOF_INVALID', 'after the key ended');
  assert.equal(check(null), 'PROOF_INVALID');
});

test('an authority that changed after the allow is noticed by recheck, in every part', () => {
  const people = (change: (p: ReturnType<typeof directoryDocument>['principals']) => ReturnType<typeof directoryDocument>['principals']) => ({ ...directoryDocument(), principals: change(directoryDocument().principals) });
  const cases: [string, (w: World, digest: string) => string | null][] = [
    ['PRINCIPAL_REVOKED', (w, digest) => { w.revoke({ type: 'principal', id: 'agent:reader-1' }); return w.engine.recheck(digest); }],
    ['KEY_REVOKED', (w, digest) => { w.revoke({ type: 'key', id: keyIdOf('agent:reader-1') }); return w.engine.recheck(digest); }],
    ['PRINCIPAL_INACTIVE', (w, digest) => new World({ db: w.db, clock: w.clock, directory: people((all) => all.map((p) => (p.id === 'agent:reader-1' ? { ...p, active: false } : p))) }).engine.recheck(digest)],
    ['PRINCIPAL_UNKNOWN', (w, digest) => new World({ db: w.db, clock: w.clock, directory: people((all) => all.filter((p) => p.id !== 'agent:reader-1')) }).engine.recheck(digest)],
    ['REQUEST_INVALID', (w, digest) => { w.db.run('DROP TRIGGER security_requests_no_update'); w.db.run("UPDATE security_requests SET body = replace(body, 'index.ts', 'other.ts')"); return w.engine.recheck(digest); }],
  ];
  for (const [code, change] of cases) {
    const w = new World();
    const verdict = w.engine.authorize(w.signed(w.issue('agent:reader-1', read).grant, 'source.read', file));
    assert.ok(verdict.allowed);
    assert.equal(w.engine.recheck(verdict.receipt.entry.digest), null);
    assert.equal(change(w, verdict.receipt.entry.digest), code);
  }
});

test('a wrong resource type, an ungranted data class and a grant of an older policy are refused', () => {
  const w = new World();
  const code = (over: Parameters<World['issue']>[1], resource: Parameters<World['signed']>[2]): string => { const v = w.engine.authorize(w.signed(w.issue('agent:reader-1', over).grant, 'source.read', resource)); return v.allowed ? 'ALLOWED' : v.code; };
  assert.equal(code(read, { type: 'artifact', id: 'art_0000000000000001', dataClass: 'public_source' }), 'RESOURCE_NOT_PERMITTED');
  assert.equal(code({ ...read, dataClasses: ['internal_engineering'] }, file), 'DATA_CLASS_NOT_GRANTED');
  const { grant } = w.issue('agent:reader-1', read);
  const document = JSON.parse(readFileSync(new URL('./policy.v1.json', import.meta.url), 'utf8')) as PolicyDocument;
  const next = new World({ db: w.db, clock: w.clock, policy: parsePolicy({ ...document, version: 'policy-2027.1.0' }) });
  const old = next.engine.authorize(next.signed(grant, 'source.read', file, { policyVersion: 'policy-2027.1.0' }));
  assert.equal(!old.allowed && old.code, 'POLICY_CHANGED');
});

test('an exact approval is for one subject and one task, for a day, by somebody who may still approve', () => {
  const id = 'art_00000000000000aa';
  const digest = digestOf('packet');
  const attempt = (o: { approve?: Parameters<World['decide']>[1]; subjectId?: string; waitMs?: number; directory?: unknown } = {}): string => {
    const w = new World();
    const grant = w.grant('system:publisher-1', { capabilities: ['handoff.publish_mock'], resources: [{ type: 'artifact', id }], dataClasses: ['task_state'], expiresAt: w.now(72 * HOUR) });
    assert.ok(w.engine.admitGrant(w.bundle(grant, 'human:approver-1', { expiresAt: w.now(72 * HOUR) })).ok);
    const d = w.decide({ kind: 'Artifact', id: o.subjectId ?? id, digest }, { decisionType: 'publication', actions: ['handoff.publish_mock'], expiresAt: w.now(72 * HOUR), ...o.approve }, 'human:approver-2');
    assert.ok(w.engine.admitDecision(d.decision, d.attestation).ok);
    w.clock.advance(o.waitMs ?? 0);
    const use = o.directory ? new World({ db: w.db, clock: w.clock, directory: o.directory }) : w;
    const v = use.engine.authorize(use.signed(grant, 'handoff.publish_mock', { type: 'artifact', id, dataClass: 'task_state' }, { approval: { decisionId: d.decision.id, subjectId: o.subjectId ?? id, subjectDigest: digest } }));
    return v.allowed ? 'ALLOWED' : v.code;
  };
  assert.equal(attempt(), 'ALLOWED');
  assert.equal(attempt({ subjectId: 'art_00000000000000bb' }), 'APPROVAL_STALE');
  assert.equal(attempt({ approve: { taskId: 'task_00000000000000ff' } }), 'APPROVAL_STALE');
  assert.equal(attempt({ waitMs: 24 * HOUR - 1 }), 'ALLOWED');
  assert.equal(attempt({ waitMs: 24 * HOUR }), 'APPROVAL_EXPIRED', 'whatever the decision itself says');
  const document = directoryDocument();
  const demoted = { ...document, principals: document.principals.map((p) => (p.id === 'human:approver-2' ? { ...p, roles: ['read'] } : p)) };
  assert.match(attempt({ directory: demoted }), /^APPROVAL_FORGED$/);
});

test('a grant cannot live longer by claiming a later start', () => {
  const w = new World();
  const day = 24 * HOUR;
  const attempt = (over: object): string | null => refusedCode(w, w.bundle(w.grant('agent:reader-1', { ...read, ...over }), 'human:approver-1', { expiresAt: w.now(400 * day) }));
  assert.equal(attempt({ createdAt: w.now(360 * day), notBefore: w.now(), expiresAt: w.now(367 * day) }), 'GRANT_TOO_LONG');
  assert.equal(attempt({ createdAt: w.now(1), expiresAt: w.now(day) }), 'GRANT_TOO_LONG');
  assert.equal(attempt({ createdAt: w.now(-day), notBefore: w.now(), expiresAt: w.now(6 * day) }), null);
});

test('an audit entry that holds nothing is reported, and the check goes on', () => {
  const w = new World();
  w.engine.audit.append('tool', { a: 1 });
  w.engine.audit.append('tool', { a: 2 });
  w.db.run('DROP TRIGGER security_audit_no_update');
  w.db.run("UPDATE security_audit SET body = 'null' WHERE sequence = 1");
  assert.deepEqual(w.engine.audit.problems(w.engine.directory), ['1: unreadable', '2: does not follow the entry before it']);
});
