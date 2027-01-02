import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { systemClock, toUtc } from '../contracts.ts';
import type { RatePort, RestTransport } from '../architecture/types.ts';
import { ownerKeys, signedManifest } from '../testing/credentials.ts';
import { id32, json } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, READ_GROUPS, targetOf } from '../testing/world.ts';
import { syntheticKey } from '../../../security/testing.ts';
import { CredentialHost, type CredentialHostOptions, type PermissionEvidence } from './credentials.ts';
import { RATE_WINDOW_MS } from './policy.ts';
import { MemoryCredentialState, MemoryRate, SharedState } from './rate.ts';
import { credentialBinding, RequestQuota } from './quota.ts';
import { commandVault } from './vault.ts';
import { vaultProblems } from '../testing/vault-contract.ts';

const MIN = 60_000;
const SECRET = 'synthetic-credential-alpha', SECOND = 'synthetic-credential-beta';
const REF = 'alpha-read';

/** A world whose credentials come from a CredentialHost. The mock answers the verification like the provider. */
function setup(options: Partial<CredentialHostOptions> = {}) {
  const w = new ConnectorWorld();
  const vault = new Map([['alpha-token-1', SECRET], ['alpha-token-2', SECOND]]);
  w.mock.tokens.set(SECRET, { id: id32('token', '1'), status: 'active' });
  w.mock.tokens.set(SECOND, { id: id32('token', '2'), status: 'active' });
  const log: Record<string, unknown>[] = [];
  let reads = 0;
  // The checks of a credential have a budget of their own.
  const quota = new RequestQuota(':memory:', w.clock);
  const limit = (maxRequests: number, ref = REF) => quota.open({ project: 'project-a', accountId: w.alpha.id, environment: 'production', binding: credentialBinding(ref) }, maxRequests);
  if (!options.budget) limit(1000);
  const make = (more: Partial<CredentialHostOptions> = {}) => new CredentialHost({ budget: quota, rate: w.rate, store: { read: async (name) => { reads += 1; return vault.get(name) ?? Promise.reject(new Error(`no ${name}`)); } }, rest: w.mock, owners: ownerKeys, clock: w.clock, audit: (e) => { log.push(e); }, ...options, ...more });
  const host = make();
  const connect = (credentials = host, rate: RatePort = w.rate) => w.connect({ host: { credentials, rate } }).connector;
  return { w, vault, log, quota, limit, host, make, connect, reads: () => reads, verifications: () => w.mock.sent.filter((s) => s.path.endsWith('/tokens/verify')).length };
}
const list = async (c: ReturnType<ReturnType<typeof setup>['connect']>, id = 'workers.list', input = {}) => { const a = await c.invoke(id, { target: 'main', ...input }); return a.ok ? 'OK' : a.code; };

test('a credential works after a signed manifest and a verified token, and not before', async () => {
  const s = setup();
  assert.equal(await list(s.connect()), 'CREDENTIAL_UNAVAILABLE');
  assert.equal(s.w.mock.sent.length, 0);
  await s.host.install(signedManifest(s.w, REF));
  assert.equal(await list(s.connect()), 'OK');
  assert.deepEqual(s.w.mock.sent.map((r) => r.path), [`/accounts/${s.w.alpha.id}/tokens/verify`, `/accounts/${s.w.alpha.id}/workers/scripts`]);
  const [view] = s.host.status();
  assert.deepEqual([view?.state, view?.basis, view?.revision], ['active', 'owner-attested', 1]);
  assert.ok(!JSON.stringify([s.host.status(), s.log, s.host]).includes(SECRET), 'no secret in status, audit or the object');
  // A user token is verified at the other fixed path.
  const u = setup();
  await u.host.install(signedManifest(u.w, REF, { tokenType: 'user' }));
  assert.deepEqual(u.w.mock.sent.map((r) => r.path), ['/user/tokens/verify']);
});

test('a manifest that expires while the vault is open sends no verification request', async () => {
  const s = setup();
  const host = s.make({ store: { read: async () => { s.w.clock.advance(MIN); return SECRET; } } });
  await assert.rejects(host.install(signedManifest(s.w, REF, { expiresAt: toUtc(s.w.clock.nowMs() + MIN) })), { code: 'CREDENTIAL_UNAVAILABLE' });
  assert.equal(s.w.mock.sent.length, 0);
  assert.equal(s.quota.report()[0]?.remaining, 1000);
  assert.equal(host.describe(REF), null);
});

test('an audit failure does not activate or extend a credential lease', async () => {
  const s = setup();
  let auditWorks = false;
  const host = s.make({ leaseMs: MIN, audit: () => { if (!auditWorks) throw new Error(SECRET); } });
  const manifest = signedManifest(s.w, REF);
  await assert.rejects(host.install(manifest), (error: Error) => !String(error.stack).includes(SECRET));
  assert.equal(host.describe(REF), null);
  auditWorks = true;
  await host.install(manifest);
  const expiresAt = host.describe(REF)?.expiresAt;
  auditWorks = false;
  s.w.clock.advance(MIN / 2);
  await host.prepare(REF);
  assert.equal(host.describe(REF)?.expiresAt, expiresAt);
  s.w.clock.advance(MIN / 2);
  await assert.rejects(host.prepare(REF), { code: 'CREDENTIAL_UNAVAILABLE' });
  assert.equal(host.describe(REF), null);
});

test('a manifest is refused when it is unsigned, changed, too broad, outside its time or malformed', async () => {
  const s = setup();
  const good = signedManifest(s.w, REF);
  const now = s.w.clock.nowMs();
  const bad: [string, unknown][] = [
    ['another key', signedManifest(s.w, REF, {}, { key: syntheticKey('somebody') })], ['an unknown key id', signedManifest(s.w, REF, {}, { keyId: 'other-key' })],
    ['a wider permission', { ...good, manifest: { ...good.manifest, permissionGroups: [...good.manifest.permissionGroups, 'Billing Read'] } }],
    ['a write permission', signedManifest(s.w, REF, { permissionGroups: ['Workers Scripts Write'] })], ['a mixed permission', signedManifest(s.w, REF, { permissionGroups: [...READ_GROUPS, 'DNS Write'] })],
    ['an old one', signedManifest(s.w, REF, { expiresAt: toUtc(now) })], ['a future one', signedManifest(s.w, REF, { issuedAt: toUtc(now + 1) })], ['no time', signedManifest(s.w, REF, { expiresAt: 'soon' })],
    ['an unknown field', { ...good, manifest: { ...good.manifest, secret: 'x' } }], ['no signature', { manifest: good.manifest, keyId: 'owner-key' }], ['nothing', null], ['no project', { ...good, manifest: Object.fromEntries(Object.entries(good.manifest).filter(([k]) => k !== 'project')) }], ['an unknown environment', signedManifest(s.w, REF, { environment: 'prod' as never })], ['a wrong account', signedManifest(s.w, REF, { accountId: 'x' })],
  ];
  for (const [why, manifest] of bad) await assert.rejects(s.host.install(manifest), { code: 'MANIFEST_INVALID' }, why);
  assert.deepEqual([s.w.mock.sent.length, s.reads()], [0, 0], 'nothing was read or sent for a bad manifest');
});

test('a verification must name the token, say active and lie in its time; permissions never come from it', async () => {
  const id = id32('token', '1');
  const cases: [Record<string, unknown>, boolean][] = [
    [{ id, status: 'active' }, true], [{ id, status: 'active', expires_on: '2030-01-01T00:00:00Z', not_before: '2020-01-01T00:00:00Z' }, true],
    [{ id: id32('token', '9'), status: 'active' }, false], [{ id, status: 'disabled' }, false], [{ id, status: 'expired' }, false], [{ status: 'active' }, false], [{ id }, false],
    [{ id, status: 'active', expires_on: '2020-01-01T00:00:00Z' }, false], [{ id, status: 'active', not_before: '2030-01-01T00:00:00Z' }, false], [{ id, status: 'active', expires_on: 'never' }, false],
  ];
  for (const [answer, ok] of cases) {
    const s = setup();
    s.w.mock.tokens.set(SECRET, answer);
    const done = s.host.install(signedManifest(s.w, REF));
    await (ok ? done : assert.rejects(done, (e: { code?: string; message: string }) => e.code === (answer['expires_on'] === 'never' ? 'CREDENTIAL_UNAVAILABLE' : 'CREDENTIAL_REFUSED') && !e.message.includes(SECRET), JSON.stringify(answer)));
    assert.equal(s.host.describe(REF) !== null, ok);
  }
  // Groups in an answer change nothing: what the token may do is what the owner signed.
  const s = setup();
  s.w.mock.tokens.set(SECRET, { id, status: 'active', permission_groups: ['DNS Read'], policies: [] });
  await s.host.install(signedManifest(s.w, REF, { permissionGroups: ['Workers Scripts Read'] }));
  assert.deepEqual(s.host.describe(REF)?.permissionGroups, ['Workers Scripts Read']);
  assert.equal(await list(s.connect(), 'dns.records.list', { zone: 'shared.example' }), 'CREDENTIAL_SCOPE');
  for (const status of [401, 403, 404, 429, 500]) { const f = setup(); f.w.mock.fault = () => json({ success: false, errors: [{ message: SECRET }] }, status); await assert.rejects(f.host.install(signedManifest(f.w, REF)), (e: Error) => !String(e.stack).includes(SECRET)); }
});

test('what a read may touch is what profile, grant and credential all allow', async () => {
  const s = setup();
  const [shared] = s.w.alpha.zones;
  await s.host.install(signedManifest(s.w, REF, { zones: [String(shared?.['id'])], r2Jurisdictions: ['default'] }));
  const { connector } = s.w.connect({ host: { credentials: s.host }, targets: (a) => [{ ...targetOf(a, 'main', REF, ['api']), r2Jurisdictions: ['default', 'eu'] }] });
  const before = s.w.mock.sent.length;
  assert.equal(await list(connector, 'dns.records.list', { zone: 'alpha.example' }), 'CREDENTIAL_SCOPE');
  assert.equal(await list(connector, 'r2.list', { jurisdiction: 'eu' }), 'NOT_AVAILABLE', 'the profile names no bucket there');
  assert.equal(s.w.mock.sent.length, before);
  assert.equal(await list(connector, 'dns.records.list', { zone: 'shared.example' }), 'OK');
  const all = s.w.connect({ host: { credentials: s.host }, targets: (a) => [{ ...targetOf(a, 'main', REF, '*'), r2Jurisdictions: ['default', 'eu'] }] }).connector;
  assert.equal(await list(all, 'r2.list', { jurisdiction: 'eu' }), 'CREDENTIAL_SCOPE');
  assert.equal(await list(all, 'r2.list'), 'OK');
});

test('a lease ends, is renewed once for many calls, and holds through a fault but not through a refusal', async () => {
  const s = setup();
  await s.host.install(signedManifest(s.w, REF));
  const c = s.connect();
  s.w.clock.advance(MIN);
  assert.deepEqual([await list(c), s.verifications()], ['OK', 1]);
  s.w.clock.advance(7 * MIN);
  assert.deepEqual([await Promise.all([list(c), list(c), list(c)]), s.verifications()], [['OK', 'OK', 'OK'], 2]);
  // The provider is down for the renewal only. The old lease still has time.
  s.w.mock.fault = (r) => ('path' in r && r.path.endsWith('/verify') ? json({}, 503) : undefined);
  s.w.clock.advance(8 * MIN);
  assert.equal(await list(c), 'OK');
  s.w.clock.advance(8 * MIN);
  assert.deepEqual([s.host.status()[0]?.state, s.host.describe(REF)], ['expired', null]);
  await assert.rejects(s.host.withCredential(REF, async () => assert.fail('an expired lease lends nothing')), { code: 'CREDENTIAL_UNAVAILABLE' });
  assert.equal(await list(c), 'CREDENTIAL_UNAVAILABLE', 'the lease has ended');
  s.w.mock.fault = null;
  // Right after a failure nothing is sent. The second failure in a row makes it two seconds.
  const sent = s.verifications();
  s.w.clock.advance(1999);
  assert.deepEqual([await list(c), s.verifications()], ['CREDENTIAL_UNAVAILABLE', sent]);
  s.w.clock.advance(1);
  assert.equal(await list(c), 'OK');
  s.w.clock.advance(8 * MIN);
  s.w.mock.tokens.set(SECRET, { id: id32('token', '1'), status: 'disabled' });
  assert.equal(await list(c), 'CREDENTIAL_UNAVAILABLE', 'a refusal ends the lease at once');
  assert.equal(s.host.status()[0]?.state, 'none');
  // Neither the manifest nor the token can be outlived by a lease.
  const t = setup();
  t.w.mock.tokens.set(SECRET, { id: id32('token', '1'), status: 'active', expires_on: toUtc(t.w.clock.nowMs() + 2 * MIN) });
  await t.host.install(signedManifest(t.w, REF));
  assert.equal(t.host.status()[0]?.expiresAt, toUtc(t.w.clock.nowMs() + 2 * MIN));
  await t.host.install(signedManifest(t.w, REF, { revision: 2, expiresAt: toUtc(t.w.clock.nowMs() + MIN) }));
  assert.equal(t.host.status()[0]?.expiresAt, toUtc(t.w.clock.nowMs() + MIN));
  assert.throws(() => t.make({ leaseMs: 24 * 60 * MIN }), { code: 'LEASE_INVALID' });
});

test('a rotation is verified first, has no gap, and cannot be undone by an old manifest', async () => {
  const s = setup();
  const one = signedManifest(s.w, REF);
  const two = signedManifest(s.w, REF, { revision: 2, secretRef: 'alpha-token-2', tokenId: id32('token', '2') });
  await s.host.install(one);
  // The new token does not work yet: the old one goes on.
  s.w.mock.tokens.set(SECOND, { id: id32('token', '2'), status: 'disabled' });
  await assert.rejects(s.host.install(two));
  assert.equal(await list(s.connect()), 'OK');
  s.w.mock.tokens.set(SECOND, { id: id32('token', '2'), status: 'active' });
  await s.host.install(two);
  assert.deepEqual([s.host.status()[0]?.revision, await list(s.connect())], [2, 'OK']);
  await assert.rejects(s.host.install(one), { code: 'MANIFEST_INVALID' });
  await assert.rejects(s.host.install(signedManifest(s.w, REF, { revision: 2, zones: [] })), { code: 'MANIFEST_INVALID' }, 'the same revision with other content');
  await s.host.install(two);
});

test('a revocation stops the next request, also in the middle of a listing', async () => {
  const s = setup();
  await s.host.install(signedManifest(s.w, REF));
  const c = s.connect();
  s.w.mock.fault = (r) => { if ('path' in r && r.path.endsWith('/workers/scripts')) s.host.revoke(REF); return undefined; };
  assert.equal(await list(c), 'CREDENTIAL_UNAVAILABLE', 'the answer that arrives after the revocation is dropped');
  const before = s.w.mock.sent.length;
  assert.equal(await list(c), 'CREDENTIAL_UNAVAILABLE');
  assert.equal(s.w.mock.sent.length, before, 'refused before the transport');
  await assert.rejects(s.host.install(signedManifest(s.w, REF, { revision: 9 })), { code: 'MANIFEST_INVALID' }, 'the token stays revoked under another revision');
  assert.equal(s.log.at(-1)?.['event'], 'cloudflare.credential.revoked');
  assert.throws(() => s.host.revoke('unknown'), { code: 'CREDENTIAL_UNAVAILABLE' });
});

test('a refusal by the provider ends the lease, and the next call verifies again', async () => {
  const s = setup();
  await s.host.install(signedManifest(s.w, REF));
  const c = s.connect();
  s.w.mock.fault = (r) => ('path' in r && r.path.endsWith('/scripts') ? json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 401) : undefined);
  assert.equal(await list(c), 'PROVIDER_AUTH');
  assert.equal(s.host.status()[0]?.state, 'rejected');
  s.w.mock.fault = null;
  assert.deepEqual([await list(c), s.verifications()], ['OK', 2]);
});

test('another secret under the same name is not used until it is verified', async () => {
  const s = setup();
  await s.host.install(signedManifest(s.w, REF));
  s.vault.set('alpha-token-1', SECOND);
  const before = s.w.mock.sent.length;
  assert.equal(await list(s.connect()), 'CREDENTIAL_UNAVAILABLE');
  assert.equal(s.w.mock.sent.length, before);
  s.vault.delete('alpha-token-1');
  assert.equal(await list(s.connect()), 'CREDENTIAL_UNAVAILABLE');
});

test('with separate evidence, the policy of the token must equal the manifest', async () => {
  const w = new ConnectorWorld();
  const m = signedManifest(w, REF).manifest;
  const good: PermissionEvidence = { tokenId: m.tokenId, status: 'active', permissionGroups: [...m.permissionGroups].reverse(), accountId: m.accountId, zones: m.zones, observedAt: toUtc(w.clock.nowMs() - MIN) };
  const cases: [Partial<PermissionEvidence> | null, boolean][] = [
    [{}, true], [null, false], [{ permissionGroups: [...m.permissionGroups, 'Billing Read'] }, false], [{ permissionGroups: m.permissionGroups.slice(1) }, false], [{ zones: [] }, false],
    [{ accountId: w.beta.id }, false], [{ tokenId: id32('x') }, false], [{ status: 'disabled' }, false], [{ observedAt: toUtc(w.clock.nowMs() - 25 * 60 * MIN) }, false], [{ observedAt: toUtc(w.clock.nowMs() + MIN) }, false], [{ observedAt: 'x' }, false],
  ];
  for (const [change, ok] of cases) {
    const s = setup({ evidence: { read: async () => (change ? { ...good, ...change } : null) } });
    const done = s.host.install(signedManifest(s.w, REF));
    await (ok ? done : assert.rejects(done, { code: 'CREDENTIAL_REFUSED' }, JSON.stringify(change)));
    if (ok) assert.equal(s.host.status()[0]?.basis, 'owner-attested+policy-read');
  }
  const s = setup({ evidence: { read: async () => { throw new Error('down'); } } });
  await assert.rejects(s.host.install(signedManifest(s.w, REF)));
});

test('a credential that can look at tokens is never used for clients', async () => {
  const s = setup();
  await s.host.install(signedManifest(s.w, REF, { permissionGroups: [...READ_GROUPS, 'Account API Tokens Read'] }));
  const before = s.w.mock.sent.length;
  assert.equal(await list(s.connect()), 'CREDENTIAL_SCOPE');
  assert.equal(s.w.mock.sent.length, before);
});

test('a slow vault cannot send after a revocation, and a hanging verification ends the call', async () => {
  const s = setup();
  await s.host.install(signedManifest(s.w, REF));
  const slow = s.make({ store: { read: async () => { await new Promise((r) => setTimeout(r, 20)); return SECRET; } }, state: new MemoryCredentialState() });
  await slow.install(signedManifest(s.w, REF));
  const before = s.w.mock.sent.length;
  const call = list(s.connect(slow));
  setTimeout(() => slow.revoke(REF), 5);
  assert.equal(await call, 'CREDENTIAL_UNAVAILABLE');
  assert.equal(s.w.mock.sent.length, before);
  s.w.clock.advance(20 * MIN);
  s.w.mock.fault = () => new Promise(() => {});
  const { connector } = s.w.connect({ host: { credentials: s.host }, limits: { timeoutMs: 30 } });
  assert.equal(await list(connector), 'TIMEOUT');
});

test('a revocation through a second state handle stops the first read waiting on the vault', async (t) => {
  const s = setup();
  const dir = mkdtempSync(join(tmpdir(), 'credential-revocation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'rate.db');
  const rate = new SharedState(path, s.w.clock, s.w.policies());
  const operator = new SharedState(path, s.w.clock, s.w.policies());
  t.after(() => { operator.close(); rate.close(); });
  let revoke = false;
  let revokedAt = 0;
  const host = s.make({ rate, store: { read: async () => {
    if (revoke) {
      await Promise.resolve();
      operator.revoke(id32('token', '1'));
      revokedAt = performance.now();
    }
    return SECRET;
  } } });
  await host.install(signedManifest(s.w, REF));
  const before = s.w.mock.sent.length;
  revoke = true;
  assert.equal(await list(s.connect(host, rate)), 'CREDENTIAL_UNAVAILABLE');
  assert.equal(s.w.mock.sent.length, before);
  assert.ok(revokedAt > 0);
  t.diagnostic(`First read refused ${(performance.now() - revokedAt).toFixed(2)} ms after shared revocation committed`);
});

test('one policy decides about window, group and operation, and pauses add up to the longest', () => {
  const w = new ConnectorWorld(), r = new MemoryRate(w.clock, w.policies({ requestsPerWindow: 3, graphqlPerWindow: 2, requestsPerOperation: 2 }));
  const scope = r.scope(w.alpha.id, 'production'), beta = r.scope(w.beta.id, 'production');
  assert.deepEqual([scope.reserve('rest', 'a'), scope.reserve('rest', 'a')], [0, 0]);
  w.clock.advance(1000);
  assert.equal(scope.reserve('rest', 'a'), RATE_WINDOW_MS - 1000, 'the operation is full');
  assert.equal(scope.reserve('graphql', 'b'), 0, 'a refused request took nothing from the group');
  assert.equal(scope.reserve('check', 'credential.verify'), RATE_WINDOW_MS - 1000, 'the group is full, also for a check');
  assert.ok(scope.waitMs('rest', 'c') > 0);
  assert.equal(beta.waitMs('rest', 'a'), 0, 'another group has its own window');
  w.clock.advance(RATE_WINDOW_MS - 1000);
  assert.equal(scope.waitMs('rest', 'a'), 0, 'the first two have left the window');
  scope.block(5000); scope.block(10);
  assert.equal(scope.reserve('rest', 'a'), 5000, 'a shorter pause does not end a longer one');
  assert.equal(beta.reserve('rest', 'a'), 0);
  w.clock.advance(5000);
  assert.equal(scope.reserve('graphql', 'b'), 0);
  assert.equal(r.scope(w.alpha.id, 'staging').reserve('graphql', 'b'), 0, 'another environment counts operations apart');
  assert.ok(r.scope(w.alpha.id, 'staging').reserve('graphql', 'c') > 0, 'but the queries of the group together');
});

test('eight processes share one limit, one revocation and one revision', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-rate-'));
  const path = join(dir, 'state.db');
  try {
    const w = new ConnectorWorld(), policies = w.policies({ requestsPerWindow: 300, graphqlPerWindow: 1, requestsPerOperation: 3 });
    const state = new SharedState(path, systemClock, policies);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(state.advance('ref', 5), true);
    const script = join(dir, 'worker.mjs');
    writeFileSync(script, `import { SharedState } from ${JSON.stringify(new URL('./rate.ts', import.meta.url).href)};
      const s = new SharedState(${JSON.stringify(path)}, { nowMs: () => Date.now() }, ${JSON.stringify(policies)}), a = s.scope(${JSON.stringify(w.alpha.id)}, 'production');
      // All start at one moment, and race for three places of each of 110 operations, and for 300 of the group.
      process.stdout.write('ready\\n'); await new Promise((r) => process.stdin.once('data', r)); process.stdin.pause();
      let taken = 0; for (let i = 0; i < 110; i += 1) if (a.reserve('rest', 'operation' + i) === 0) taken += 1;
      if (process.argv[2] === '0') s.revoke('token');
      console.log(JSON.stringify([taken, s.advance('ref', 4), s.revision('ref')]));`);
    let ready = 0;
    const children = Array.from({ length: 8 }, (_, i) => spawn(process.execPath, ['--no-warnings', script, String(i)], { stdio: ['pipe', 'pipe', 'inherit'] }));
    const run = (p: (typeof children)[number]) => new Promise<[number, boolean, number]>((resolve, reject) => { let out = ''; p.stdout.on('data', (d) => { out += d; if (String(d).startsWith('ready') && (ready += 1) === children.length) for (const c of children) c.stdin.end('go'); }); p.on('close', (c) => (c === 0 ? resolve(JSON.parse(out.replace('ready\n', ''))) : reject(new Error(`exit ${c}`)))); });
    const results = await Promise.all(children.map(run));
    assert.equal(results.reduce((n, [taken]) => n + taken, 0), 300, '880 attempts, and exactly the limit got through');
    assert.ok(results.every(([, older, revision]) => !older && revision === 5));
    assert.equal(state.isRevoked('token'), true);
    const scope = state.scope(w.alpha.id, 'production');
    state.close();
    assert.throws(() => scope.reserve('rest', 'x'), 'a state that cannot be used lets nothing through');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two hosts with one state: a revocation or rotation in one counts in the other', async () => {
  const w = setup();
  const state = new SharedState(':memory:', w.w.clock, w.w.policies());
  const [a, b] = [w.make({ state, rate: state }), w.make({ state, rate: state })];
  await a.install(signedManifest(w.w, REF)); await b.install(signedManifest(w.w, REF));
  await a.install(signedManifest(w.w, REF, { revision: 2 }));
  assert.equal(b.status()[0]?.state, 'superseded');
  assert.equal(await list(w.connect(b, state)), 'CREDENTIAL_UNAVAILABLE');
  assert.equal(await list(w.connect(a, state)), 'OK');
  await b.install(signedManifest(w.w, REF, { revision: 2 }));
  // A third one that never saw revision 1 does not even verify it.
  const before = w.verifications();
  await assert.rejects(w.make({ state, rate: state }).install(signedManifest(w.w, REF)), { code: 'MANIFEST_INVALID' });
  assert.equal(w.verifications(), before);
  a.revoke(REF);
  assert.equal(await list(w.connect(b, state)), 'CREDENTIAL_UNAVAILABLE');
});

test('a state that fails stops the read before the transport', async () => {
  const s = setup();
  const state = new SharedState(':memory:', s.w.clock, s.w.policies());
  const { connector } = s.w.connect({ host: { rate: state } });
  state.close();
  assert.equal(await list(connector), 'INTERNAL');
  assert.equal(s.w.mock.sent.length, 0);
});

test('the vault reads through a fixed command without a shell, and an error does not repeat its output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-vault-'));
  const log = join(dir, 'log.json'), tool = join(dir, 'tool.mjs');
  try {
    // Stands in for the system's tool. No real vault was read.
    writeFileSync(tool, `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env) }));
      const ref = process.argv[3];
      if (ref === 'missing') { console.error('synthetic-secret-in-an-error'); process.exit(44); }
      if (ref === 'slow') await new Promise((r) => setTimeout(r, 5000));
      console.log(ref === 'odd' ? 'two\\nlines-of-synthetic-text' : ref === 'empty' ? '' : 'synthetic-secret-from-the-vault');`);
    const vault = commandVault({ command: [process.execPath, tool, 'lookup'], after: ['-w'], timeoutMs: 1500 });
    const signal = new AbortController().signal;
    assert.equal(await vault.read('alpha-token-1', signal), 'synthetic-secret-from-the-vault');
    const seen = JSON.parse(readFileSync(log, 'utf8')) as { args: string[]; env: string[] };
    assert.deepEqual(seen.args, ['lookup', 'alpha-token-1', '-w']);
    await commandVault({ command: [process.execPath, tool, 'lookup'] }, { env: { DBUS_SESSION_BUS_ADDRESS: 'synthetic' } }).read('alpha-token-1', signal);
    assert.ok((JSON.parse(readFileSync(log, 'utf8')) as typeof seen).env.includes('DBUS_SESSION_BUS_ADDRESS'));
    assert.ok(!seen.env.some((k) => /HOME|PATH|TOKEN|PROXY/i.test(k)), String(seen.env));
    for (const ref of ['missing', 'odd', 'empty', 'slow', '; rm -rf /', '-w', '$(id)', '../x', '']) await assert.rejects(vault.read(ref, signal), (e: { code?: string; stack?: string }) => e.code === 'CREDENTIAL_UNAVAILABLE' && !/synthetic-secret/.test(String(e.stack)), ref);
    await assert.rejects(vault.read('alpha-token-1', AbortSignal.abort()), { code: 'CREDENTIAL_UNAVAILABLE' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no part of a verification error reaches the caller', async () => {
  const leaky: RestTransport = { send: async (_, o) => { throw new Error(`failed with ${o.credential}`); } };
  const s = setup({ rest: leaky });
  await assert.rejects(s.host.install(signedManifest(s.w, REF)), (e: Error & { cause?: unknown }) => !String(e.stack).includes(SECRET) && e.cause === undefined);
});

test('a credential serves one project and one environment, and a rotation cannot move it', async () => {
  const s = setup();
  await s.host.install(signedManifest(s.w, REF));
  assert.deepEqual([s.host.describe(REF)?.project, s.host.describe(REF)?.environment, s.host.status()[0]?.project], ['project-a', 'production', 'project-a']);
  const before = s.w.mock.sent.length;
  const b = s.w.connect({ project: 'project-b', host: { credentials: s.host } }).connector;
  assert.deepEqual([await list(b), b.discover().length], ['CREDENTIAL_SCOPE', 0]);
  const staging = s.w.connect({ host: { credentials: s.host }, targets: (a) => [targetOf(a, 'main', REF, ['api'], 'staging')] }).connector;
  assert.deepEqual([await list(staging), staging.discover().length], ['CREDENTIAL_SCOPE', 0]);
  assert.equal(s.w.mock.sent.length, before);
  for (const change of [{ project: 'project-b' }, { environment: 'staging' as const }, { accountId: s.w.beta.id }]) await assert.rejects(s.host.install(signedManifest(s.w, REF, { revision: 2, ...change })), { code: 'MANIFEST_INVALID' }, JSON.stringify(change));
  assert.equal(s.w.mock.sent.length, before, 'a manifest for another scope is refused before verification');
  assert.equal(await list(s.connect()), 'OK', 'the old one still serves');
  await assert.rejects(s.host.install({ ...signedManifest(s.w, REF), manifest: { ...signedManifest(s.w, REF).manifest, schemaVersion: '1.0.0' } }), { code: 'MANIFEST_INVALID' }, 'an older form names no project');
});

test('a token is ended by its id alone, for every host with the same state', async () => {
  const s = setup();
  const state = new SharedState(':memory:', s.w.clock, s.w.policies());
  const [serving, operator] = [s.make({ state, rate: state }), s.make({ state, rate: state })];
  await serving.install(signedManifest(s.w, REF));
  operator.revokeToken(id32('token', '1'));
  assert.equal(await list(s.connect(serving, state)), 'CREDENTIAL_UNAVAILABLE');
  assert.equal(serving.status()[0]?.state, 'revoked');
  await assert.rejects(serving.install(signedManifest(s.w, REF, { revision: 2 })), { code: 'MANIFEST_INVALID' });
  assert.throws(() => operator.revokeToken('all'), { code: 'TOKEN_ID_INVALID' });
  assert.equal(s.log.at(-1)?.['event'], 'cloudflare.credential.revoked');
});

test('a call that ends stops the read of the vault', async () => {
  const s = setup();
  let ended = false, hang = false;
  const host = s.make({ store: { read: (_, signal) => (hang ? new Promise((_r, reject) => signal.addEventListener('abort', () => { ended = true; reject(new Error('stopped')); }, { once: true })) : Promise.resolve(SECRET)) } });
  await host.install(signedManifest(s.w, REF));
  hang = true;
  const { connector } = s.w.connect({ host: { credentials: host }, limits: { timeoutMs: 20 } });
  assert.deepEqual([await list(connector), ended], ['TIMEOUT', true]);
});

test('what the vault returns must look like a token before it goes into a header', async () => {
  for (const value of ['', 'short', 'two lines\nof synthetic text here', `${SECRET} `, `${SECRET}\r\nX-Other: 1`, null, 7]) {
    const s = setup({ store: { read: async () => value as string } });
    await assert.rejects(s.host.install(signedManifest(s.w, REF)), { code: 'CREDENTIAL_UNAVAILABLE' }, String(value));
    assert.equal(s.w.mock.sent.length, 0);
  }
});

test('every vault keeps the same contract, and the check of that contract finds a bad one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-vault-contract-')), tool = join(dir, 'tool.mjs');
  try {
    writeFileSync(tool, `if (process.argv[2] === 'alpha-token-1') console.log(${JSON.stringify(SECRET)}); else { console.error(${JSON.stringify(SECRET)}); process.exit(44); }`);
    const known = { ref: 'alpha-token-1', missing: 'no-such-token' };
    assert.deepEqual(await vaultProblems(commandVault({ command: [process.execPath, tool] }), known), []);
    const bad: [RegExp, Parameters<typeof vaultProblems>[0]][] = [
      [/not a token/, { read: async () => 'two\nlines of text here' }], [/missing secret/, { read: async () => SECRET }],
      [/repeats/, { read: async (ref) => { if (ref === known.ref) return SECRET; throw new Error(`not ${SECRET}`); } }],
      [/unsafe name/, { read: async (ref) => { if (ref === known.missing) throw new Error('none'); return SECRET; } }],
      [/ended call/, { read: async (ref) => { if (ref !== known.ref) throw new Error('none'); return SECRET; } }],
    ];
    for (const [want, store] of bad) assert.match((await vaultProblems(store, known)).join('; '), want);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
