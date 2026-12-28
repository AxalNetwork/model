/** Credentials and rate under pressure (#65): waiting, failures, many sessions, and what an error may say. No real credential. */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { toUtc } from '../contracts.ts';
import { McpSession, type BudgetPort } from '../index.ts';
import { ownerKeys, signedManifest } from '../testing/credentials.ts';
import { id32, json } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, targetOf } from '../testing/world.ts';
import { CredentialHost, type CredentialHostOptions, type PermissionEvidence } from './credentials.ts';
import { credentialBinding, RequestQuota } from './quota.ts';
import { MemoryRate, RATE_WINDOW_MS, SharedState } from './rate.ts';

const MIN = 60_000, HOUR = 60 * MIN;
const ALPHA = 'synthetic-credential-alpha', BETA = 'synthetic-credential-beta';
type World = ConnectorWorld;
/** Two accounts with a token each, and hosts that share one state. */
function setup(options: Partial<CredentialHostOptions> = {}, checks = 1000) {
  const w = new ConnectorWorld(), state = new SharedState(':memory:', w.clock), quota = new RequestQuota(':memory:', w.clock);
  const audit: unknown[] = [];
  let vaultReads = 0;
  w.mock.tokens.set(ALPHA, { id: id32('token', '1'), status: 'active' });
  w.mock.tokens.set(BETA, { id: id32('token', '2'), status: 'active' });
  for (const [ref, account] of [['alpha-read', w.alpha], ['beta-read', w.beta]] as const) quota.open({ project: 'project-a', accountId: account.id, environment: 'production', binding: credentialBinding(ref) }, checks);
  const store = { read: async (name: string) => { vaultReads += 1; return name === 'alpha-token-1' ? ALPHA : BETA; } };
  const make = (more: Partial<CredentialHostOptions> = {}) => new CredentialHost({ store, rest: w.mock, owners: ownerKeys, clock: w.clock, budget: quota, state, rate: state, audit: (e) => { audit.push(e); }, ...options, ...more });
  const alpha = signedManifest(w, 'alpha-read'), beta = signedManifest(w, 'beta-read', { secretRef: 'beta-token-1', tokenId: id32('token', '2'), accountId: w.beta.id, zones: w.beta.zones.map((z) => String(z['id'])), rateGroup: 'beta-account' });
  const connect = (credentials: CredentialHost, more: Parameters<World['connect']>[0] = {}) => w.connect({ targets: (a, b) => [targetOf(a, 'main', 'alpha-read', ['api', 'web']), targetOf(b, 'other', 'beta-read', ['api', 'web'])], ...more, host: { credentials, rate: state, ...more.host } }).connector;
  const checksSent = () => w.mock.sent.filter((s) => s.path.endsWith('/tokens/verify')).length;
  return { w, state, quota, audit, make, alpha, beta, connect, checksSent, vaultReads: () => vaultReads };
}
const read = async (c: ReturnType<World['connect']>['connector'], target = 'main', id = 'workers.list') => { const a = await c.invoke(id, { target }); return a.ok ? 'OK' : a.code; };
const verifying = (r: object) => 'path' in r && String(r.path).endsWith('/tokens/verify');

test('a pause that a check is told about stops the reads of that account in every host, and of no other', async () => {
  for (const pause of [json({}, 429, { 'retry-after': '120' }), json({ success: true, errors: [], result: { id: id32('token', '1'), status: 'active' } }, 200, { ratelimit: '"default";r=0;t=120' })]) {
    const s = setup(), [one, two] = [s.make(), s.make()];
    for (const h of [one, two]) { await h.install(s.alpha); await h.install(s.beta); }
    const [a, b] = [s.connect(one), s.connect(two)];
    s.w.clock.advance(8 * MIN);
    // The check happens for a renewal, half way through the lease, which still holds.
    s.w.mock.fault = (r) => (verifying(r) && String('path' in r && r.path).includes(s.w.alpha.id) ? pause : undefined);
    const before = s.w.mock.sent.length;
    assert.deepEqual([await read(a), s.w.mock.sent.length - before], ['RATE_LIMITED', 1], 'only the check was sent');
    assert.deepEqual([await read(b), s.w.mock.sent.length - before], ['RATE_LIMITED', 1], 'the other host keeps the pause');
    assert.deepEqual([await read(a, 'other'), await read(b, 'other')], ['OK', 'OK'], 'the other account goes on');
    s.w.mock.fault = null;
    s.w.clock.advance(119_999);
    assert.equal(await read(b), 'RATE_LIMITED');
    s.w.clock.advance(1);
    assert.equal(await read(b), 'OK');
  }
});

test('checks, policy reads and reads all take a place in one shared rate', async () => {
  const s0 = setup(), { manifest: m } = s0.alpha;
  let policies = 0;
  const evidence = (w: World) => ({ read: async (): Promise<PermissionEvidence> => { policies += 1; return { tokenId: m.tokenId, status: 'active', permissionGroups: m.permissionGroups, accountId: m.accountId, zones: m.zones, observedAt: toUtc(w.clock.nowMs()) }; } });
  const s = setup({ requestsPerWindow: 3 });
  const host = s.make({ evidence: evidence(s.w) });
  await host.install(s.alpha);
  assert.deepEqual([s.checksSent(), policies], [1, 1]);
  const c = s.connect(host, { limits: { requestsPerWindow: 3 } });
  assert.deepEqual([await read(c), await read(c)], ['OK', 'RATE_LIMITED'], 'one check, one policy and one read are three');
  // With room for the check only, the policy is not read, and without the policy there is no lease.
  const t = setup({ requestsPerWindow: 1 });
  await assert.rejects(t.make({ evidence: evidence(t.w) }).install(t.alpha), { code: 'CREDENTIAL_UNAVAILABLE' });
  assert.deepEqual([t.checksSent(), policies], [1, 1]);
  assert.deepEqual(t.quota.report().find((q) => q.accountId === t.w.alpha.id)?.answered, 1);
});

test('after a failed check the next one waits longer each time, whoever calls and however often', async () => {
  for (const kind of ['provider', 'vault', 'refusal'] as const) {
    let vaultDown = false;
    const s = setup();
    const store = { read: async () => { if (vaultDown) throw new Error('down'); return ALPHA; } };
    const host = s.make({ store });
    await host.install(s.alpha);
    const c = s.connect(host);
    s.w.clock.advance(20 * MIN);
    if (kind === 'vault') vaultDown = true;
    s.w.mock.fault = (r) => (kind !== 'vault' && verifying(r) ? json({}, kind === 'provider' ? 503 : 401) : undefined);
    const start = s.w.clock.nowMs(), tries: number[] = [];
    let attempts = 0;
    const counting = s.state.reserve.bind(s.state);
    s.state.reserve = (keys) => { if (keys.length === 1) { attempts += 1; tries.push((s.w.clock.nowMs() - start) / 1000); } return counting(keys); };
    for (let i = 0; i < 400; i += 1) { assert.equal(await read(c), 'CREDENTIAL_UNAVAILABLE'); s.w.clock.advance(500); }
    assert.deepEqual(tries, [0, 1, 3, 7, 15, 31, 63, 123, 183], kind);
    assert.equal(attempts, 9, '400 calls, nine checks');
    // It recovers by itself, and starts again with short pauses.
    vaultDown = false; s.w.mock.fault = null;
    s.w.clock.advance(MIN);
    assert.equal(await read(c), 'OK', kind);
  }
});

test('a vault that hangs and ignores its signal does not block the credential for good', async () => {
  let hang: ((secret: string) => void) | null = null, hanging = false;
  const s = setup();
  const host = s.make({ checkTimeoutMs: 20, store: { read: () => (hanging ? new Promise<string>((resolve) => { hang = resolve; }) : Promise.resolve(ALPHA)) } });
  await host.install(s.alpha);
  const c = s.connect(host);
  s.w.clock.advance(20 * MIN);
  hanging = true;
  const before = s.checksSent();
  assert.equal(await read(c), 'CREDENTIAL_UNAVAILABLE');
  const late = hang as ((secret: string) => void) | null;
  assert.ok(late);
  late(ALPHA);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([s.checksSent(), host.status()[0]?.state], [before, 'expired'], 'an answer that comes too late starts nothing');
  hanging = false;
  s.w.clock.advance(1000);
  assert.equal(await read(c), 'OK');
  // The same for a first installation, and for one that the caller stops.
  hanging = true;
  await assert.rejects(s.make({ checkTimeoutMs: 20, store: { read: () => new Promise(() => {}) } }).install(s.alpha), { code: 'CREDENTIAL_UNAVAILABLE' });
  await assert.rejects(s.make().install(s.alpha, AbortSignal.abort()), { code: 'CREDENTIAL_UNAVAILABLE' });
});

test('a lease that ends while a call waits sends nothing more', async () => {
  // While the call waits for its next attempt.
  const s = setup(), host = s.make();
  await host.install(s.alpha);
  const waiting = s.connect(host, { host: { retry: { attempts: 3, maxWaitMs: HOUR, sleep: async () => { s.w.clock.advance(16 * MIN); } } } });
  s.w.mock.fault = (r) => (verifying(r) ? undefined : json({}, 503));
  let before = s.w.mock.sent.length;
  assert.deepEqual([await read(waiting), s.w.mock.sent.length - before], ['CREDENTIAL_UNAVAILABLE', 1]);
  // While the vault returns the secret for the read.
  const t = setup();
  let slow = false;
  const slowHost = t.make({ store: { read: async () => { if (slow) t.w.clock.advance(16 * MIN); return ALPHA; } } });
  await slowHost.install(t.alpha);
  slow = true; before = t.w.mock.sent.length;
  assert.deepEqual([await read(t.connect(slowHost)), t.w.mock.sent.length - before], ['CREDENTIAL_UNAVAILABLE', 0]);
  // Between two pages.
  const u = setup(), paged = u.make();
  await paged.install(u.alpha);
  u.w.mock.fault = (r, _, make) => { if (verifying(r)) return undefined; const page = make(); u.w.clock.advance(16 * MIN); return page; };
  before = u.w.mock.sent.length;
  assert.deepEqual([await read(u.connect(paged), 'main', 'd1.list'), u.w.mock.sent.length - before], ['CREDENTIAL_UNAVAILABLE', 1], 'also the page that came is withheld');
});

test('a session that was idle gets its tools back, with one check, and only while the grant allows a read', async () => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  for (const first of ['tools/list', 'tools/call'] as const) {
    const s = setup(), host = s.make();
    await host.install(s.alpha); await host.install(s.beta);
    const { connector, grant } = s.w.connect({ host: { credentials: host, rate: s.state } }), session = new McpSession(connector);
    const send = async (method: string) => (await session.handle({ jsonrpc: '2.0', id: 1, method, params: { ...(method === 'tools/call' ? { name: 'cloudflare_workers_list', arguments: { target: 'main' } } : {}), _meta: meta } })) as { result?: { tools?: unknown[]; isError?: boolean }; error?: { code: number } };
    const count = async () => (await send('tools/list')).result?.tools?.length;
    assert.equal(await count(), 39);
    const before = s.checksSent();
    // Also in the second half of the lease, when a read would renew it.
    for (const minutes of [0, 10]) { s.w.clock.advance(minutes * 60_000); assert.equal(await count(), 39); assert.equal(s.checksSent(), before, 'a lease that holds is not checked for a list'); }
    s.w.clock.advance(HOUR);
    const answer = await send(first);
    assert.ok(first === 'tools/list' ? answer.result?.tools?.length === 39 : answer.result && !answer.result.isError, first);
    assert.equal(s.checksSent() - before, 1, 'the credential of a target outside this profile is left alone');
    // A provider that is down costs one check, however often a client asks.
    s.w.clock.advance(HOUR);
    s.w.mock.fault = () => json({}, 503);
    for (let i = 0; i < 20; i += 1) { assert.equal(await count(), 1); assert.equal((await send('tools/call')).error?.code, -32602); }
    assert.equal(s.checksSent() - before, 2);
    s.w.mock.fault = null;
    s.w.clock.advance(HOUR);
    assert.ok(s.w.security.revoke({ type: 'grant', id: grant.id }).ok);
    assert.equal(await count(), 1);
    assert.equal(s.checksSent() - before, 2, 'without a grant, no credential is checked');
  }
});

test('many sessions at once cause one check for each host and stay inside one limit', async () => {
  const s = setup(), hosts = [s.make(), s.make()];
  for (const h of hosts) await h.install(s.alpha);
  s.w.clock.advance(20 * MIN);
  const before = s.checksSent(), sent = s.w.mock.sent.length;
  const connectors = hosts.map((h) => s.connect(h, { limits: { requestsPerWindow: 12 } }));
  const sessions = Array.from({ length: 24 }, (_, i) => new McpSession(connectors[i % 2]!));
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const got = await Promise.all(sessions.map(async (x, i) => { const a = (await x.handle({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'cloudflare_workers_list', arguments: { target: 'main' }, _meta: meta } })) as { result: { isError?: boolean; content: { text: string }[] } }; return a.result.isError ? (JSON.parse(a.result.content[0]!.text) as { code: string }).code : 'OK'; }));
  assert.equal(s.checksSent() - before, 2);
  assert.ok(s.w.mock.sent.length - sent <= 12, String(s.w.mock.sent.length - sent));
  assert.equal(got.filter((x) => x === 'OK').length, s.w.mock.sent.length - sent - 2);
  assert.ok(got.every((x) => ['OK', 'RATE_LIMITED', 'BUSY'].includes(x)) && got.includes('OK'), got.join());
});

test('checks, attempts and pages together cannot send more than the two budgets allow', async () => {
  const s = setup({}, 4), host = s.make();
  await host.install(s.alpha);
  const reads = new RequestQuota(':memory:', s.w.clock);
  const budget: BudgetPort = { money: 'unknown', admit: (a) => { reads.open(a, 7); return reads.admit(a); }, settle: (id, outcome) => { reads.settle(id, outcome); } };
  const c = s.connect(host, { host: { budget, retry: { attempts: 5, maxWaitMs: HOUR, sleep: async (ms) => { s.w.clock.advance(ms); } } } });
  // Every answer is a fault, a short pause, or a refusal that makes the next call check the token again.
  let n = 0;
  s.w.mock.fault = (r) => { n += 1; return verifying(r) ? undefined : [json({}, 503), json({}, 429, { 'retry-after': '1' }), json({}, 401)][n % 3]; };
  for (let i = 0; i < 60; i += 1) { await read(c, 'main', i % 2 ? 'd1.list' : 'workers.list'); s.w.clock.advance(MIN); }
  assert.deepEqual([s.checksSent(), s.w.mock.sent.length - s.checksSent()], [4, 7]);
  assert.equal(s.quota.report().find((q) => q.accountId === s.w.alpha.id && q.binding.startsWith('credential:'))?.remaining, 0);
});

test('a shared state that fails lets no check and no read through', async () => {
  const s = setup(), host = s.make();
  await host.install(s.alpha);
  const c = s.connect(host), before = s.w.mock.sent.length;
  s.state.close();
  assert.notEqual(await read(c), 'OK');
  await assert.rejects(host.install(s.alpha));
  assert.equal(s.w.mock.sent.length, before);
});

test('a file of a later version is not opened, and an earlier one keeps what it knows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-state-')), w = new ConnectorWorld();
  try {
    for (const [name, open] of [['state.db', (p: string) => new SharedState(p, w.clock)], ['quota.db', (p: string) => new RequestQuota(p, w.clock)]] as const) {
      const path = join(dir, name), first = open(path);
      if (first instanceof SharedState) { first.revoke('token'); first.close(); } else { first.open({ project: 'p', accountId: 'a', environment: 'staging', binding: 'b' }, 5); first.dispose(); }
      const set = (v: number) => { const db = new DatabaseSync(path); db.exec(`PRAGMA user_version = ${v}`); db.close(); };
      set(2);
      assert.throws(() => open(path), { code: 'STATE_UNAVAILABLE' }, name);
      // Files of 3.0 have no version yet.
      set(0);
      const again = open(path);
      if (again instanceof SharedState) { assert.ok(again.isRevoked('token')); again.close(); } else { assert.equal(again.report()[0]?.maxRequests, 5); again.dispose(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('both rate states are apart for each account and pause only the group they were told about', () => {
  const w = new ConnectorWorld();
  for (const r of [new MemoryRate(w.clock), new SharedState(':memory:', w.clock)]) {
    r.block('group:alpha-account', 1000);
    for (let i = 0; i < 5; i += 1) assert.equal(r.reserve([{ key: 'group:beta-account', max: 5 }]), 0);
    assert.deepEqual([r.waitMs([{ key: 'group:alpha-account', max: 5 }]), r.waitMs([{ key: 'group:beta-account', max: 5 }])], [1000, RATE_WINDOW_MS]);
  }
});

test('no failure repeats a credential: not to the caller, the audit, the status, a session or a file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-redaction-'));
  const leak = () => { throw Object.assign(new Error(`Bearer ${ALPHA} was refused`), { code: ALPHA, cause: ALPHA }); };
  try {
    const seen: string[] = [];
    const note = (x: unknown): void => { seen.push(x instanceof Error ? `${x.message} ${x.stack} ${String((x as { code?: unknown }).code)} ${JSON.stringify(x)} ${String(x.cause)}` : JSON.stringify(x)); };
    for (const place of ['vault', 'check', 'policy', 'read', 'echo'] as const) for (const when of ['install', 'renewal'] as const) {
      const w = new ConnectorWorld(), state = new SharedState(join(dir, `${place}-${when}.db`), w.clock), quota = new RequestQuota(join(dir, `${place}-${when}-quota.db`), w.clock);
      const s = setup();
      let on = when === 'install';
      const { manifest: m } = s.alpha;
      quota.open({ project: 'project-a', accountId: s.w.alpha.id, environment: 'production', binding: credentialBinding('alpha-read') }, 100);
      const host = s.make({
        state, rate: state, budget: quota,
        store: { read: async () => (on && place === 'vault' ? leak() : ALPHA) },
        evidence: { read: async () => (on && place === 'policy' ? leak() : { tokenId: m.tokenId, status: 'active', permissionGroups: m.permissionGroups, accountId: m.accountId, zones: m.zones, observedAt: toUtc(s.w.clock.nowMs()) }) },
      });
      s.w.mock.fault = (r) => { if (!on) return undefined; if (place === 'check' && verifying(r)) leak(); if (place === 'read' && !verifying(r)) leak(); return place === 'echo' && !verifying(r) ? json({ success: false, errors: [{ code: 1, message: ALPHA }] }, 400) : undefined; };
      await host.install(s.alpha).catch(note);
      on = true;
      s.w.clock.advance(16 * MIN);
      const answer = await s.connect(host).invoke('workers.list', { target: 'main' });
      assert.equal(answer.ok, false, `${place} ${when}`);
      note(answer); note(host.status()); note(s.audit); note(host); note(quota.report()); note(s.w.security.engine.audit.entries());
      await host.withCredential('alpha-read', async () => 'lent').then(note, note);
      state.close(); quota.dispose();
    }
    assert.ok(seen.length > 60 && seen.every((x) => !x.includes(ALPHA)), seen.find((x) => x.includes(ALPHA))?.slice(0, 300));
    for (const f of readdirSync(dir)) assert.ok(!readFileSync(join(dir, f)).includes(ALPHA), f);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
