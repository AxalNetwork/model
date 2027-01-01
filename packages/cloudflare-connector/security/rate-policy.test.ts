/** The rate policy in its file: who may start, what a change needs, and what happens when the file is not as it should be. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonicalize } from '../contracts.ts';
import type { BudgetPort } from '../architecture/types.ts';
import { ownerKeys, signedManifest } from '../testing/credentials.ts';
import { id32, json } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld } from '../testing/world.ts';
import { CredentialHost } from './credentials.ts';
import { credentialBinding, RequestQuota } from './quota.ts';
import { parseRatePolicies, parseRatePolicy, RATE_WINDOW_MS, ratePolicyDigest, type RatePolicy } from './policy.ts';
import { changeRatePolicy, exhaustedMs, MemoryRate, SharedState } from './rate.ts';

const code = (work: () => unknown): string => { try { work(); return 'OK'; } catch (e) { const { code: c = 'none' } = e as { code?: string }; assert.ok(!/[0-9a-f]{32}/.test((e as Error).message), 'an account id in an error'); return c; } };
const w = new ConnectorWorld(), [ALPHA, BETA] = [w.alpha.id, w.beta.id];
const policy = (change: Partial<RatePolicy> = {}): RatePolicy => ({ ...w.policies()[0]!, ...change });
function inFolder(run: (path: string) => void | Promise<void>): () => Promise<void> { return async () => { const dir = mkdtempSync(join(tmpdir(), 'connector-policy-')); try { await run(join(dir, 'state.db')); } finally { rmSync(dir, { recursive: true, force: true }); } }; }
const sql = (path: string, text: string): void => { const db = new DatabaseSync(path); try { db.exec(text); } finally { db.close(); } };
const read = async (c: ReturnType<ConnectorWorld['connect']>['connector']) => { const a = await c.invoke('workers.list', { target: 'main' }); return a.ok ? 'OK' : a.code; };

test('first startup waits for a separate process to release the SQLite journal lock', { timeout: 10_000 }, inFolder(async (path) => {
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    console.log('locked');
    setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 350);
  `, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const done = once(child, 'close');
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), done.then(() => [])]);
    assert.equal(String(ready).trim(), 'locked');
    const rate = new SharedState(path, w.clock, [policy()]);
    try { assert.equal(rate.scope(ALPHA, 'production').reserve('rest', 'workers.list'), 0); } finally { rate.close(); }
    assert.deepEqual(await done, [0, null]);
  } finally { child.kill(); await done; }
}));

test('a running process refuses a changed policy body or missing account binding', inFolder((path) => {
  const p = policy();
  const rate = new SharedState(path, w.clock, [p]);
  try {
    const scope = rate.scope(ALPHA, 'production');
    sql(path, "UPDATE policy SET body = '{}'");
    assert.throws(() => scope.reserve('rest', 'workers.list'), { code: 'STATE_CORRUPT' });
    const db = new DatabaseSync(path);
    try {
      db.prepare('UPDATE policy SET body = ?').run(canonicalize(parseRatePolicy(p)));
      db.exec('DELETE FROM covers');
    } finally { db.close(); }
    assert.throws(() => scope.reserve('rest', 'workers.list'), { code: 'STATE_CORRUPT' });
  } finally { rate.close(); }
}));

test('a policy names everything, stays below what Cloudflare allows, and has one digest whatever its order', () => {
  const good = policy();
  for (const [name, change] of Object.entries({
    version: { schemaVersion: '2.0.0' }, group: { rateGroup: 'Alpha Account' }, revision: { revision: 0 }, 'shorter window': { windowMs: RATE_WINDOW_MS - 1 }, 'longer than an hour': { windowMs: 3_600_001 },
    'above the provider': { requestsPerWindow: 1201 }, 'queries above the provider': { graphqlPerWindow: 301 }, none: { requestsPerWindow: 0 }, 'a part above the whole': { requestsPerWindow: 10 }, extra: { limit: 5 }, text: { requestsPerWindow: '600' }, infinite: { requestsPerWindow: Infinity },
    twice: { scopes: [good.scopes[0], good.scopes[0]] }, account: { scopes: [{ accountId: 'main', environment: 'production' }] }, environment: { scopes: [{ accountId: ALPHA, environment: 'live' }] },
  })) assert.equal(code(() => parseRatePolicy({ ...good, ...change })), 'RATE_POLICY_INVALID', name);
  assert.equal(ratePolicyDigest(good), ratePolicyDigest(Object.fromEntries(Object.entries({ ...good, scopes: [...good.scopes].reverse() }).reverse()) as RatePolicy));
  assert.notEqual(ratePolicyDigest(good), ratePolicyDigest(policy({ requestsPerWindow: 599 })));
  for (const none of [undefined, null, [], {}, 600]) assert.equal(code(() => parseRatePolicies(none)), 'RATE_POLICY_REQUIRED');
  assert.equal(code(() => parseRatePolicies([good, { ...w.policies()[1], rateGroup: good.rateGroup }])), 'RATE_POLICY_CONFLICT');
  assert.equal(code(() => parseRatePolicies([good, { ...good, rateGroup: 'alias' }])), 'RATE_POLICY_CONFLICT', 'a second name for the same account');
});

test('nothing starts without the policy, or with a count of its own', () => {
  const host = (more: object) => new CredentialHost({ store: { read: async () => '' }, rest: w.mock, owners: ownerKeys, clock: w.clock, budget: w.quota, rate: w.rate, ...more });
  assert.equal(code(() => host({})), 'OK');
  for (const rate of [undefined, {}, { reserve: () => 0, waitMs: () => 0, block: () => {} }]) {
    assert.equal(code(() => host({ rate })), 'RATE_POLICY_REQUIRED');
    assert.equal(code(() => w.connect({ host: { rate } as never })), 'RATE_POLICY_REQUIRED');
    assert.equal(code(() => w.hostReader({ host: { rate } as never })), 'RATE_POLICY_REQUIRED');
  }
  assert.equal(code(() => host({ requestsPerWindow: 600 })), 'RATE_POLICY_REQUIRED', 'the option of version 3');
  for (const limits of [{ requestsPerWindow: 600 }, { requestsPerOperation: 5 }]) assert.equal(code(() => w.connect({ limits: limits as never })), 'RATE_POLICY_REQUIRED');
  // The same limits in two places are twice the limit.
  assert.equal(code(() => w.connect({ host: { credentials: host({ rate: new MemoryRate(w.clock, w.policies()) }) } })), 'RATE_POLICY_CONFLICT');
  assert.equal(code(() => w.connect({ host: { credentials: host({}) } })), 'OK');
  assert.equal(code(() => w.connect({ host: { rate: new MemoryRate(w.clock, [w.policies()[1]!]) } })), 'RATE_POLICY_MISSING');
});

test('a copy of the state file is another count', inFolder((path) => {
  const a = new SharedState(path, w.clock, w.policies());
  assert.equal(new SharedState(path, w.clock, w.policies()).identity, a.identity);
  a.close();
  copyFileSync(path, `${path}.copy`);
  assert.notEqual(new SharedState(`${path}.copy`, w.clock, w.policies()).identity, a.identity);
}));

test('the policy in the file is the one in force: every difference stops the start, and says which way it goes', inFolder((path) => {
  const open = (p: RatePolicy) => code(() => new SharedState(path, w.clock, [p]).close());
  assert.equal(open(policy({ revision: 5 })), 'OK');
  assert.equal(open(policy({ revision: 5 })), 'OK', 'a restart');
  for (const change of [{ requestsPerWindow: 700 }, { requestsPerWindow: 500 }, { windowMs: 600_000 }, { graphqlPerWindow: 10 }, { requestsPerOperation: 10 }, { scopes: [{ accountId: ALPHA, environment: 'production' as const }] }]) assert.equal(open(policy({ revision: 5, ...change })), 'RATE_POLICY_CONFLICT', JSON.stringify(change).slice(0, 30));
  assert.equal(open(policy({ revision: 4 })), 'RATE_POLICY_OUTDATED');
  assert.equal(open(policy({ revision: 6 })), 'RATE_POLICY_CONFLICT', 'a start is no way to change it');
  assert.equal(open(policy({ rateGroup: 'alias' })), 'RATE_POLICY_CONFLICT', 'another name for the same account');
  assert.equal(open({ ...w.policies()[1]!, revision: 1 }), 'OK', 'another account has its own');
  // A refused start changed nothing, also when it named one good policy before the wrong one.
  assert.equal(code(() => new SharedState(path, w.clock, [{ ...policy(), rateGroup: 'gamma', scopes: [{ accountId: 'f'.repeat(32), environment: 'production' }] }, policy({ revision: 6 })])), 'RATE_POLICY_CONFLICT');
  assert.equal(open({ ...policy(), rateGroup: 'delta', scopes: [{ accountId: 'f'.repeat(32), environment: 'production' }] }), 'OK');
}));

test('a change needs the policy in force, a higher revision and a quiet window, and stops who still runs with the old one', inFolder(async (path) => {
  const world = new ConnectorWorld(), old = world.policies()[0]!, next = { ...old, revision: 2, requestsPerWindow: 700 };
  const running = new SharedState(path, world.clock, world.policies());
  const { connector } = world.connect({ host: { rate: running } });
  const change = (from: RatePolicy, to: RatePolicy) => code(() => changeRatePolicy(path, world.clock, from, to));
  assert.equal(await read(connector), 'OK');
  assert.throws(() => changeRatePolicy(path, world.clock, old, next), (e: { code?: string; message: string }) => e.code === 'RATE_POLICY_ACTIVE' && e.message.includes('300 seconds'));
  world.clock.advance(RATE_WINDOW_MS - 1);
  assert.equal(change(old, next), 'RATE_POLICY_ACTIVE');
  assert.equal(change(old, { ...next, windowMs: 600_000 }), 'RATE_POLICY_ACTIVE');
  world.clock.advance(1);
  assert.equal(change(old, { ...next, windowMs: 600_000 }), 'RATE_POLICY_ACTIVE', 'the longer of the two windows counts');
  assert.equal(change({ ...old, requestsPerWindow: 599 }, next), 'RATE_POLICY_CONFLICT');
  assert.equal(code(() => running.change(next, ratePolicyDigest(next))), 'RATE_POLICY_CONFLICT');
  assert.equal(change(old, { ...next, revision: 1 }), 'RATE_POLICY_CONFLICT');
  assert.equal(change(old, { ...next, scopes: world.policies()[1]!.scopes }), 'RATE_POLICY_CONFLICT', 'accounts of another group');
  // A pause that the provider asked for ends first.
  running.scope(old.scopes[0]!.accountId, 'production').block(1000);
  assert.equal(change(old, next), 'RATE_POLICY_ACTIVE');
  world.clock.advance(1000);
  assert.equal(change(old, next), 'OK');
  const before = world.mock.sent.length;
  assert.deepEqual([await read(connector), world.mock.sent.length], ['INTERNAL', before], 'the old process sends nothing more');
  assert.equal(JSON.stringify(world.security.engine.audit.entries().at(-1)).includes('RATE_POLICY_CHANGED'), true);
  assert.equal(code(() => new SharedState(path, world.clock, [old])), 'RATE_POLICY_OUTDATED');
  const now = new SharedState(path, world.clock, [next, world.policies()[1]!]);
  assert.equal(await read(world.connect({ host: { rate: now } }).connector), 'OK');
  assert.deepEqual(now.report().map((r) => [r.rateGroup, r.revision, r.sent, r.policyDigest]), [['alpha-account', 2, 1, ratePolicyDigest(next)], ['beta-account', 1, 0, ratePolicyDigest(world.policies()[1]!)]]);
  running.close(); now.close();
  assert.equal(code(() => changeRatePolicy(`${path}.typo`, world.clock, old, next)), 'STATE_UNAVAILABLE', 'a wrong name makes no new file');
}));

test('two groups become one when the first has retired', inFolder((path) => {
  const [a, b] = w.policies() as [RatePolicy, RatePolicy];
  new SharedState(path, w.clock, [a, b]).close();
  const both = { ...a, revision: 2, scopes: [...a.scopes, ...b.scopes] };
  assert.equal(code(() => changeRatePolicy(path, w.clock, a, both)), 'RATE_POLICY_CONFLICT');
  changeRatePolicy(path, w.clock, b, { ...b, revision: 2, scopes: [] });
  changeRatePolicy(path, w.clock, a, both);
  const s = new SharedState(path, w.clock, [both]);
  assert.equal(s.scope(BETA, 'production').rateGroup, a.rateGroup);
  s.close();
}));

test('a file that was changed, cut, replaced or lies about the time lets nothing through', async (t) => {
  const cases: [string, (path: string) => void, string][] = [
    ['a larger limit', (p) => sql(p, "UPDATE policy SET body = replace(body, '600', '900')"), 'STATE_CORRUPT'],
    ['a digest', (p) => sql(p, `UPDATE policy SET digest = '${ratePolicyDigest(policy({ requestsPerWindow: 700 }))}'`), 'STATE_CORRUPT'],
    ['a revision', (p) => sql(p, 'UPDATE policy SET revision = 9'), 'STATE_CORRUPT'],
    ['no policy text', (p) => sql(p, "UPDATE policy SET body = '{'"), 'STATE_CORRUPT'],
    ['a place moved', (p) => sql(p, "DELETE FROM covers WHERE environment = 'staging'"), 'STATE_CORRUPT'],
    ['another table', (p) => sql(p, 'DROP TABLE place; CREATE TABLE place (at INTEGER) STRICT'), 'STATE_CORRUPT'],
    ['a trigger that forgets', (p) => sql(p, 'CREATE TRIGGER forget AFTER INSERT ON place BEGIN DELETE FROM place; END'), 'STATE_CORRUPT'],
    ['no identity', (p) => sql(p, 'DELETE FROM state'), 'STATE_CORRUPT'],
    ['text', (p) => writeFileSync(p, 'not a database, and long enough to be read as one'.repeat(20)), 'STATE_UNAVAILABLE'],
    ['cut', (p) => truncateSync(p, 6000), 'STATE_UNAVAILABLE'],
    ['a page in the middle', (p) => {
      // Only a few bytes of the table of revoked tokens. Everything that the policy needs is still in order.
      const db = new DatabaseSync(p); const page = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'revoked'").get()?.['rootpage']), size = Number(db.prepare('PRAGMA page_size').get()?.['page_size']); db.close();
      const bytes = readFileSync(p); bytes.fill(255, (page - 1) * size, (page - 1) * size + 8); writeFileSync(p, bytes);
    }, 'STATE_UNAVAILABLE'],
    ['a later version', (p) => sql(p, 'PRAGMA user_version = 3'), 'STATE_UNAVAILABLE'],
  ];
  for (const [name, damage, want] of cases) await t.test(name, inFolder((path) => {
    new SharedState(path, w.clock, [policy()]).close();
    damage(path);
    const before = readFileSync(path);
    assert.equal(code(() => new SharedState(path, w.clock, [policy()])), want);
    if (want === 'STATE_UNAVAILABLE') assert.ok(readFileSync(path).equals(before), 'it is not repaired or written over');
  }));
  await t.test('while it runs', inFolder(async (path) => {
    const world = new ConnectorWorld(), state = new SharedState(path, world.clock, world.policies()), { connector } = world.connect({ host: { rate: state } });
    assert.equal(await read(connector), 'OK');
    const refused = async (why: string): Promise<void> => { const n = world.mock.sent.length; assert.equal(await read(connector), 'INTERNAL', why); assert.equal(world.mock.sent.length, n, why); assert.ok(JSON.stringify(world.security.engine.audit.entries().at(-1)).includes(why), why); };
    sql(path, `UPDATE place SET at = at + ${3_600_000}`);
    await refused('STATE_CORRUPT');
    sql(path, `UPDATE place SET at = at - ${3_600_000}`);
    assert.equal(await read(connector), 'OK');
    renameSync(path, `${path}.old`);
    await refused('STATE_REPLACED');
    new SharedState(path, world.clock, world.policies()).close();
    await refused('STATE_REPLACED');
    state.close();
  }));
});

/** The file as version 3.1 made it, and what a process of that version does with it. */
const V3 = `CREATE TABLE IF NOT EXISTS sent (key TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS sent_by_key ON sent (key, at);
  CREATE TABLE IF NOT EXISTS blocked (key TEXT PRIMARY KEY, until INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS revision (ref TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS revoked (token TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;`;
test('a file of version 3 is taken over when it is quiet, keeps revocations and revisions, and then stops version 3', async (t) => {
  for (const version of [0, 1]) await t.test(`version ${version} in the file`, inFolder((path) => {
    const world = new ConnectorWorld(), now = world.clock.nowMs(), open = () => code(() => new SharedState(path, world.clock, world.policies()).close());
    const old = new DatabaseSync(path);
    old.exec(`PRAGMA journal_mode = WAL; ${V3} PRAGMA user_version = ${version}`);
    const send = old.prepare('INSERT INTO sent (key, at) VALUES (?, ?)');
    send.run('group:alpha-account', now);
    old.exec(`INSERT INTO blocked VALUES ('group:alpha-account', ${now + 400_000}); INSERT INTO revision VALUES ('alpha-read', 7); INSERT INTO revoked VALUES ('token', ${now});`);
    assert.throws(() => new SharedState(path, world.clock, world.policies()), (e: { code?: string; message: string }) => e.code === 'STATE_IN_USE' && e.message.includes('400 seconds'));
    world.clock.advance(RATE_WINDOW_MS);
    assert.equal(open(), 'STATE_IN_USE', 'the pause of the provider still holds');
    // It was not touched, so version 3 goes on until somebody stops it.
    send.run('group:alpha-account', world.clock.nowMs());
    world.clock.advance(RATE_WINDOW_MS);
    const state = new SharedState(path, world.clock, world.policies());
    assert.deepEqual([state.revision('alpha-read'), state.isRevoked('token'), state.advance('alpha-read', 6)], [7, true, false]);
    assert.equal(state.report()[0]?.sent, 0);
    // The old process still has the file open, and another one starts.
    assert.throws(() => send.run('group:alpha-account', world.clock.nowMs()));
    assert.throws(() => sql(path, V3));
    old.close();
    assert.equal(open(), 'OK');
    state.close();
  }));
});

test('a process that dies while it holds the file loses nothing for the others, and one that hangs lets nothing through', inFolder(async (path) => {
  const world = new ConnectorWorld(), state = new SharedState(path, world.clock, world.policies()), { connector } = world.connect({ host: { rate: state } });
  assert.equal(await read(connector), 'OK');
  const script = `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(path)}); db.exec("BEGIN IMMEDIATE; DELETE FROM place; UPDATE policy SET digest = 'x'"); console.log('holds'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--no-warnings', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve) => { child.stdout.once('data', resolve); });
    const n = world.mock.sent.length;
    assert.deepEqual([await read(connector), world.mock.sent.length], ['INTERNAL', n], 'the file stays locked');
    const ended = new Promise((resolve) => { child.once('close', resolve); });
    child.kill('SIGKILL'); await ended;
    assert.equal(await read(connector), 'OK');
    assert.equal(state.report()[0]?.sent, 2, 'the change of the dead process never happened');
  } finally { child.kill('SIGKILL'); state.close(); }
}));

test('accounts and environments count apart, and nobody learns about one that is not theirs', async () => {
  const world = new ConnectorWorld(), rate = new MemoryRate(world.clock, world.policies({ requestsPerWindow: 2, graphqlPerWindow: 2, requestsPerOperation: 2 }));
  const [a, b] = [world.alpha.id, world.beta.id].map((id) => rate.scope(id, 'production'));
  assert.deepEqual([a!.reserve('rest', 'x'), a!.reserve('rest', 'x'), a!.reserve('rest', 'y') > 0, b!.reserve('rest', 'x')], [0, 0, true, 0]);
  assert.throws(() => rate.scope('e'.repeat(32), 'production'), (e: Error & { code?: string }) => e.code === 'RATE_POLICY_MISSING' && !e.message.includes('eeee') && !e.message.includes('account-'));
  // A project whose policy covers one account cannot count, or ask, in the other.
  assert.equal(code(() => new MemoryRate(world.clock, [world.policies()[0]!]).scope(BETA, 'production')), 'RATE_POLICY_MISSING');
  assert.ok(!JSON.stringify(rate.report()).includes(ALPHA));
  const queries = new MemoryRate(world.clock, world.policies({ graphqlPerWindow: 2 })).scope(ALPHA, 'production');
  assert.deepEqual([queries.reserve('graphql', 'x'), queries.reserve('graphql', 'y'), queries.reserve('graphql', 'z') > 0, queries.reserve('rest', 'z')], [0, 0, true, 0], 'queries have a limit of their own');
});

test('a credential of another group is not used, and a refused check costs neither budget nor vault', async () => {
  const world = new ConnectorWorld(), quota = new RequestQuota(':memory:', world.clock);
  world.credentials.claims.set('alpha-read', { ...world.credentials.claims.get('alpha-read')!, rateGroup: 'another' });
  const { connector } = world.connect();
  assert.deepEqual([await read(connector), connector.discover().length, world.mock.sent.length], ['CREDENTIAL_SCOPE', 0, 0]);
  const { signedManifest } = await import('../testing/credentials.ts');
  quota.open({ project: 'project-a', accountId: world.alpha.id, environment: 'production', binding: credentialBinding('alpha-read') }, 10);
  const rate = new MemoryRate(world.clock, world.policies());
  let vault = 0;
  const host = new CredentialHost({ store: { read: async () => { vault += 1; return 'synthetic-credential-alpha'; } }, rest: world.mock, owners: ownerKeys, clock: world.clock, budget: quota, rate });
  await assert.rejects(host.install(signedManifest(world, 'alpha-read', { rateGroup: 'another' })), { code: 'RATE_POLICY_CONFLICT' });
  rate.scope(world.alpha.id, 'production').block(60_000);
  await assert.rejects(host.install(signedManifest(world, 'alpha-read')), { code: 'CREDENTIAL_UNAVAILABLE' });
  assert.deepEqual([vault, quota.report()[0]?.remaining, world.mock.sent.length], [0, 10, 0]);
});

test('a read whose credential fails, or whose budget is used up, takes no place', async () => {
  const world = new ConnectorWorld(), rate = world.rate;
  const failing = world.connect({ host: { credentials: { describe: (ref) => world.credentials.describe(ref), withCredential: async () => { throw new Error('vault'); } } } }).connector;
  assert.notEqual(await read(failing), 'OK');
  const poor = world.connect({ host: { budget: { money: 'unknown', admit: () => ({ ok: false, code: 'BUDGET_EXHAUSTED', retryable: false }), settle: () => {} } } } as never).connector;
  assert.equal(await read(poor), 'BUDGET_EXHAUSTED');
  assert.deepEqual([rate.report()[0]?.sent, world.mock.sent.length], [0, 0]);
});

test('a provider pause survives another client and restart until the advertised second', inFolder(async (path) => {
  const world = new ConnectorWorld();
  const start = () => new SharedState(path, world.clock, world.policies());
  const a = start();
  try {
    world.mock.fault = () => json({}, 429, { 'retry-after': '2' });
    assert.equal(await read(world.connect({ host: { rate: a } }).connector), 'RATE_LIMITED');
  } finally { a.close(); }
  const b = start();
  try {
    const { connector } = world.connect({ host: { rate: b } });
    world.mock.fault = null;
    world.clock.advance(1999);
    assert.deepEqual([await read(connector), world.mock.sent.length], ['RATE_LIMITED', 1]);
    world.clock.advance(1);
    assert.deepEqual([await read(connector), world.mock.sent.length], ['OK', 2]);
  } finally { b.close(); }
}));

test('a pause that cannot be written down ends the call, and nothing is tried again', async () => {
  const world = new ConnectorWorld(), rate = new MemoryRate(world.clock, world.policies());
  const { connector } = world.connect({ host: { rate, retry: { attempts: 3, maxWaitMs: 1000, sleep: async () => {} } } });
  world.mock.fault = () => { rate.close(); return { status: 429, headers: { 'retry-after': '1' }, body: new Uint8Array() }; };
  assert.deepEqual([await read(connector), world.mock.sent.length], ['INTERNAL', 1]);
  assert.deepEqual([await read(connector), world.mock.sent.length], ['INTERNAL', 1]);
});

test('a task that may send nothing more takes no place of the shared window for a check of the credential', async () => {
  const w = new ConnectorWorld(), quota = new RequestQuota(':memory:', w.clock);
  const outcomes: string[] = [];
  w.mock.tokens.set('synthetic-credential-alpha', { id: id32('token', '1'), status: 'active' });
  const budget: BudgetPort = { money: 'unknown', admit: (a) => { quota.open({ project: a.project, accountId: a.accountId, environment: a.environment, binding: a.binding }, a.binding === credentialBinding('alpha-read') ? 100 : 2); return quota.admit(a); }, settle: (id, outcome) => { outcomes.push(outcome); quota.settle(id, outcome); } };
  let vault = true;
  const host = new CredentialHost({ store: { read: async () => { if (!vault) throw new Error('down'); return 'synthetic-credential-alpha'; } }, rest: w.mock, owners: ownerKeys, clock: w.clock, budget, rate: w.rate });
  await host.install(signedManifest(w, 'alpha-read'));
  const { connector } = w.connect({ host: { credentials: host, budget } });
  const sent = () => [w.rate.report()[0]?.sent, w.rate.report()[0]?.checks, w.mock.sent.length];
  const reads = () => { const q = quota.report().find((v) => v.binding !== credentialBinding('alpha-read')); return [q?.answered, q?.notSent, q?.open, q?.remaining]; };
  assert.deepEqual([await read(connector), reads()], ['OK', [1, 0, 0, 1]]);
  // The lease has ended and the vault fails. The read took its place before the check, was not sent, and has it back.
  w.clock.advance(16 * 60_000); vault = false;
  assert.deepEqual([await read(connector), reads()], ['CREDENTIAL_UNAVAILABLE', [1, 1, 0, 1]]);
  w.clock.advance(60_000); vault = true;
  assert.deepEqual([await read(connector), reads(), w.mock.sent.length], ['OK', [2, 1, 0, 0], 4], 'a check, a read, a check and a read');
  // Used up. Each lease ends, and the task asks again and again.
  for (let i = 0; i < 4; i += 1) {
    w.clock.advance(16 * 60_000);
    assert.equal(await read(connector), 'BUDGET_EXHAUSTED');
    assert.deepEqual(sent(), [0, 0, 4], 'nothing went out, and the window is free for others');
  }
  assert.deepEqual(outcomes.filter((o) => o === 'unknown'), []);
});

test('a call that is cancelled during the check of the credential gives its place back one time', async () => {
  const w = new ConnectorWorld(), settled: [string, string][] = [], stop = new AbortController();
  const budget: BudgetPort = { money: 'unknown', admit: (a) => ({ ok: true, id: `${a.page}/${a.attempt}` }), settle: (id, outcome) => { settled.push([id, outcome]); } };
  const { connector } = w.connect({ host: { budget, credentials: { describe: (ref) => w.credentials.describe(ref), withCredential: (ref, use) => w.credentials.withCredential(ref, use), prepare: async () => { stop.abort(); await new Promise(() => {}); } } } });
  const a = await connector.invoke('workers.list', { target: 'main' }, { signal: stop.signal });
  assert.deepEqual([a.ok ? 'OK' : a.code, settled, w.mock.sent.length, w.rate.report()[0]?.sent], ['CANCELLED', [['1/1', 'not_sent']], 0, 0]);
});

test('one limit without anything left stops the group, wherever it stands in the header', async () => {
  for (const [header, ms] of [
    ['"default";r=0;t=30', 30_000], ['"burst";r=5;t=1, "default";r=0;t=30', 30_000], ['"a";r=0;t=5, "b";r=0;t=30, "c";r=0;t=9', 30_000], ['"a";t=30;r=0', 30_000], ['"a"; r=0; t=30', 30_000], ['"a";r=0;w=60;t=30', 30_000],
    ['"a";r=5;t=30', 0], ['"a";r=10;t=30, "b";r=100;t=9', 0], ['"a";r=0', 0], ['', 0], ['r=0;t', 0],
  ] as const) assert.equal(exhaustedMs({ ratelimit: header }), ms, header);
  assert.equal(exhaustedMs({}), 0);
  const w = new ConnectorWorld(), { connector } = w.connect();
  w.mock.fault = (_, __, answer) => ({ ...answer(), headers: { ratelimit: '"burst";r=40;t=1, "default";r=0;t=30' } });
  assert.deepEqual([await read(connector), await read(connector), w.mock.sent.length], ['OK', 'RATE_LIMITED', 1]);
});

test('a provider that is down says when to come back: no attempt comes earlier, and the group is not stopped', async () => {
  const run = async (header: Record<string, string>, body?: Uint8Array) => {
    const w = new ConnectorWorld(), waits: number[] = [];
    const { connector } = w.connect({ host: { retry: { attempts: 3, maxWaitMs: 5000, sleep: async (ms) => { waits.push(ms); } } } });
    w.mock.fault = () => ({ ...json({ success: false, errors: [] }, 503, header), ...(body ? { body } : {}) });
    const a = await connector.invoke('workers.list', { target: 'main' });
    return [a.ok ? 'OK' : a.code, a.ok ? null : a.retryAfterMs, waits, w.mock.sent.length, w.rate.report()[0]?.waitMs];
  };
  assert.deepEqual(await run({ 'retry-after': '2' }), ['PROVIDER_UNAVAILABLE', 2000, [2000, 2000], 3, 0]);
  assert.deepEqual(await run({ 'retry-after': '2' }, new Uint8Array()), ['PROVIDER_UNAVAILABLE', 2000, [2000, 2000], 3, 0]);
  assert.deepEqual(await run({ 'retry-after': '60' }), ['PROVIDER_UNAVAILABLE', 60_000, [], 1, 0], 'longer than the host waits');
  for (const none of [{}, { 'retry-after': '0' }, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }]) assert.deepEqual(await run(none as Record<string, string>), ['PROVIDER_UNAVAILABLE', null, [250, 500], 3, 0], JSON.stringify(none));
});
