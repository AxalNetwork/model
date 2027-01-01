/**
 * A second project installs the package into a repository of its own and uses it with its own identity, accounts and rules.
 * The clients here are simulated from recorded messages. What real clients did is in docs/integration.md.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256, systemClock } from '../contracts.ts';
import { INTERFACE_VERSION, RequestQuota } from '../index.ts';
import { buildAccount } from './mock-cloudflare.ts';
import { installConsumer, packConsumerDependencies } from '../tools/consumer.ts';
import { pack } from '../tools/pack.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const env = { PATH: '' };
type Message = { id?: unknown; method: string; capabilities?: object; progressToken?: number; cursor?: string; error?: number };
const patterns = (JSON.parse(readFileSync(new URL('client-patterns.json', import.meta.url), 'utf8')) as { clients: Record<string, { protocol: string; reads: string; messages: Message[] }> }).clients;
let work = '', repo = '';

before(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), 'second-project-')));
  const build = join(work, 'build');
  const packages = [...pack(build), ...packConsumerDependencies(build)];
  ({ app: repo } = installConsumer(join(work, 'orbit-notes'), packages, 'orbit-notes'));
  for (const f of ['host.mts', 'server.mts', 'check.mts']) cpSync(new URL(`../examples/second-project/${f}`, import.meta.url), join(repo, f));
  writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'NodeNext', strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, types: ['node'], typeRoots: [join(ROOT, 'node_modules/@types')] }, include: ['*.mts'] }));
  const compiled = spawnSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', repo], { encoding: 'utf8' });
  assert.equal(compiled.stdout + compiled.stderr, '');
});
after(() => rmSync(work, { recursive: true, force: true }));

const node = (...args: string[]) => spawnSync(process.execPath, ['--no-warnings', ...args], { cwd: repo, encoding: 'utf8', env, timeout: 30_000, input: '' });
/** One server process. `ask` sends a message and waits for the answer to it. */
function serve(t: TestContext, ...args: string[]) {
  const child = spawn(process.execPath, ['--no-warnings', 'server.mjs', ...args], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  child.stdin.on('error', () => {});
  t.after(async () => { child.kill('SIGKILL'); await closed; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = '';
  child.stderr.on('data', (d) => { errors += String(d); });
  const tell = (m: object): void => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`); };
  return {
    tell, errors: () => errors,
    ask: async (m: object): Promise<any> => { tell(m); const { value, done } = await lines.next(); if (done) throw new Error(`the server ended: ${errors}`); return JSON.parse(value) as unknown; },
    end: () => { child.stdin.end(); return closed; },
  };
}

test('the second project reads through its own rules, accounts and state files', () => {
  const run = node('check.mjs', 'state-check');
  assert.deepEqual([run.status, run.stderr], [0, '']);
  const { local, ...rest } = JSON.parse(run.stdout) as Record<string, any>;
  assert.deepEqual(rest, {
    version: INTERFACE_VERSION, project: 'orbit-notes', deniedRequests: 0, after: 'AUTHORITY_ENDED', system: true, accountShown: false, requests: 3, sent: 3, writes: 0,
    denied: { 'another target of the project': 'NOT_AVAILABLE', 'an operation without a rule': 'NOT_AVAILABLE', 'a schema without an approval': 'APPROVAL_REQUIRED', 'an account that the caller chose': 'INPUT_INVALID', 'a target that does not exist': 'NOT_AVAILABLE' },
  });
  assert.deepEqual([local.tools, local.marked], [['cloudflare_targets', 'cloudflare_workers_list'], [true, false, false]]);
  assert.ok(local.bytes < 4096);
  for (const f of ['state.db', 'quota.db', 'audit.jsonl', 'cursor.key']) assert.equal(statSync(join(repo, 'state-check', f)).mode & 0o777, 0o600, f);
  const log = readFileSync(join(repo, 'state-check/audit.jsonl'), 'utf8');
  assert.ok(log.includes('agent:notes-local') && !log.includes('synthetic-orbit'));
  // Another start uses the same files. The limits go on and do not start again.
  const again = JSON.parse(node('check.mjs', 'state-check').stdout) as { requests: number };
  assert.equal(again.requests, 6);
});

test('the installed connector refuses a busy predecessor fixture and restarts on a quiet migration without resetting authority', () => {
  // CI uses a versioned file fixture. The separate installed binary exercise also runs the exact 3.1 predecessor.
  cpSync(new URL('../examples/installed-transition.mjs', import.meta.url), join(repo, 'transition.mjs'));
  const folder = join(repo, 'migration-fixture'), file = join(folder, 'rate.db');
  mkdirSync(folder);
  const seed = new DatabaseSync(file), at = Date.parse('2026-12-28T08:00:00.000Z');
  try {
    seed.exec(`PRAGMA journal_mode = WAL; PRAGMA user_version = 1;
      CREATE TABLE sent (key TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
      CREATE INDEX sent_by_key ON sent (key, at);
      CREATE TABLE blocked (key TEXT PRIMARY KEY, until INTEGER NOT NULL) STRICT;
      CREATE TABLE revision (ref TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
      CREATE TABLE revoked (token TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;`);
    seed.prepare('INSERT INTO sent VALUES (?, ?)').run('group:papertrail-reads', at);
    seed.prepare('INSERT INTO blocked VALUES (?, ?)').run('group:papertrail-reads', at + 720_000);
    seed.prepare('INSERT INTO revision VALUES (?, ?)').run('meadow', 2);
    seed.prepare('INSERT INTO revoked VALUES (?, ?)').run(sha256('withdrawn before backup').slice(-32), at);
  } finally { seed.close(); }
  const original = readFileSync(file);
  const run = (now: number) => node('transition.mjs', folder, new Date(now).toISOString(), 'inspect');
  const refused = run(at + 300_000);
  assert.deepEqual([refused.status, refused.stderr], [2, '']);
  assert.deepEqual(JSON.parse(refused.stdout), { version: INTERFACE_VERSION, outcome: 'STATE_IN_USE', waitSeconds: 420, counts: { reads: 0, checks: 0, writes: 0, retries: 0 } });
  assert.deepEqual(readFileSync(file), original);
  const migrated = run(at + 720_000), restarted = run(at + 720_000);
  assert.deepEqual([migrated.status, migrated.stderr, restarted.status, restarted.stderr], [0, '', 0, '']);
  const view = JSON.parse(migrated.stdout);
  assert.equal(view.previousWithdrawal, true);
  assert.equal(view.revision, 2);
  assert.deepEqual(view, JSON.parse(restarted.stdout));
});

for (const [client, { protocol, reads, messages }] of Object.entries(patterns)) test(`simulated from recorded messages: ${client}`, { timeout: 60_000 }, async (t) => {
  const meta = (m: Message) => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': protocol, 'io.modelcontextprotocol/clientInfo': { name: 'simulated', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': m.capabilities ?? {}, ...(m.progressToken === undefined ? {} : { progressToken: m.progressToken }) } });
  const modern = protocol === '2026-07-28', s = serve(t, 'state-clients', 'agent:notes-reader', '3');
  const names: string[] = [];
  let next: string | undefined;
  for (const m of messages) {
    if (m.id === undefined) { s.tell({ method: m.method }); continue; }
    do {
      const params = m.method === 'initialize' ? { protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'simulated', version: '0' } } : { ...(m.cursor ? { cursor: next } : {}), ...(modern ? meta(m) : {}) };
      const a = await s.ask({ id: m.id, method: m.method, params });
      assert.equal(a.id, m.id);
      assert.equal(a.error?.code, m.error, m.method);
      if (m.method === 'tools/list') { names.push(...a.result.tools.map((t: { name: string }) => t.name)); next = a.result.nextCursor; }
    } while (m.cursor && next);
  }
  const all = ['cloudflare_targets', 'cloudflare_account_get', 'cloudflare_d1_list', 'cloudflare_kv_list', 'cloudflare_workers_list', 'cloudflare_workers_settings_get', 'cloudflare_zones_list'];
  assert.deepEqual(names, reads === 'all pages' ? all : all.slice(0, 3));
  // Then each does what no recording shows: it calls a tool of its page, and one that is not granted.
  const call = (name: string, args: object) => s.ask({ id: 99, method: 'tools/call', params: { name, arguments: args, ...(modern ? meta({ method: 'tools/call' }) : {}) } });
  assert.deepEqual((await call('cloudflare_d1_list', { target: 'live' })).result.structuredContent.items.map((i: { name: string }) => i.name), ['api', 'web']);
  assert.deepEqual((await call('cloudflare_d1_list', { target: 'staging' })).result.structuredContent.items.map((i: { name: string }) => i.name), ['api']);
  assert.equal((await call('cloudflare_r2_list', { target: 'live' })).error.code, -32602);
  assert.deepEqual([await s.end(), s.errors()], [0, '']);
});

test('the installed package chooses tools from the words of a request, inside the grant of the second project', () => {
  writeFileSync(join(repo, 'choose.mjs'), `
    import { callTool, McpSession, selectTools } from '@axalnetwork/cloudflare-connector';
    import { syntheticHost } from '@axalnetwork/cloudflare-connector/testing';
    const { connector, mock, authorization, clock } = syntheticHost(), limits = { maxBytes: 8000, outputSchemas: false };
    const p = await selectTools(connector, { text: 'kv namespaces of the shop' }, limits);
    const s = new McpSession(connector, { ...p.choice, discovery: { clock, maxBytes: p.maxBytes } });
    await s.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    const text = await s.text({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), { result } = JSON.parse(text);
    const outside = await callTool(connector, 'cloudflare_workers_list', { target: 'main' }, p.choice), sent = mock.sent.length;
    const inside = await callTool(connector, 'cloudflare_kv_list', { target: 'main' }, p.choice);
    authorization.active = false;
    const ended = await selectTools(connector, { text: 'kv namespaces of the shop' }, limits);
    console.log(JSON.stringify({ basis: p.basis, same: JSON.stringify(result.tools.map((t) => t.name)) === JSON.stringify(p.tools), kv: p.tools.includes('cloudflare_kv_list'), below: Buffer.byteLength(text) <= 8000, pages: [p.pages, 'nextCursor' in result], outside, sent, inside: inside.ok, ended: ended.tools }));`);
  const r = node('choose.mjs');
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout), { basis: 'text', same: true, kv: true, below: true, pages: [1, false], outside: null, sent: 0, inside: true, ended: ['cloudflare_targets'] });
});

test('two principals of one project get different tools, and an unknown one gets no server', { timeout: 60_000 }, async (t) => {
  const s = serve(t, 'state-two', 'agent:notes-staging');
  await s.ask({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
  const { result } = await s.ask({ id: 2, method: 'tools/list' });
  assert.deepEqual(result.tools.map((t: { name: string }) => t.name), ['cloudflare_targets', 'cloudflare_workers_list']);
  assert.deepEqual(result.tools[1].inputSchema.properties.target.enum, ['staging']);
  await s.end();
  assert.equal(node('server.mjs', 'state-two', 'agent:somebody').status, 2);
});

test('a wrong configuration stops the installed package before any request, with a code and without the value', () => {
  writeFileSync(join(repo, 'wrong.mjs'), `
    import { assertSeparated, coreOperations, createConnector, createRegistry, parseProfile } from '@axalnetwork/cloudflare-connector';
    import { buildAccount, targetOf } from '@axalnetwork/cloudflare-connector/testing';
    const a = buildAccount('secret-name'), good = () => ({ schemaVersion: '1.0.0', kind: 'CloudflareProjectProfile', project: 'orbit-notes', revision: 1, targets: [targetOf(a, 'live', 'orbit-live', ['api'])] });
    const code = (work) => { try { work(); return 'OK'; } catch (e) { return [e.code ?? e.name, JSON.stringify([e.message, e.code]).includes(a.id)]; } };
    const edit = (change) => { const p = good(); change(p); return code(() => parseProfile(p)); };
    console.log(JSON.stringify({
      good: edit(() => {}), version: edit((p) => { p.schemaVersion = '9.0.0'; }), extra: edit((p) => { p.token = 'x'; }), none: edit((p) => { p.targets = []; }), twice: edit((p) => { p.targets.push(p.targets[0]); }), unnamed: edit((p) => { p.targets[0].resources.zone = '*'; }),
      shared: code(() => assertSeparated([parseProfile(good()), parseProfile({ ...good(), project: 'orbit-mail' })])), 'no budget': code(() => createConnector({ registry: createRegistry(coreOperations), profile: parseProfile(good()) })),
    }));`);
  const r = node('wrong.mjs');
  assert.equal(r.stderr, '');
  const { good, ...wrong } = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.equal(good, 'OK');
  assert.deepEqual(Object.fromEntries(Object.entries(wrong).map(([k, v]) => [k, (v as unknown[])[0]])), { version: 'PROFILE_INVALID', extra: 'PROFILE_INVALID', none: 'PROFILE_INVALID', twice: 'PROFILE_INVALID', unnamed: 'PROFILE_INVALID', shared: 'PROFILE_INVALID', 'no budget': 'BUDGET_REQUIRED' });
  assert.ok(Object.values(wrong).every((v) => (v as unknown[])[1] === false), r.stdout);
});

test('installed servers share one approved rate policy, and one with another file sends nothing', { timeout: 60_000 }, async (t) => {
  const folder = join(repo, 'state-rate'), file = join(folder, 'rate-policies.json');
  mkdirSync(folder);
  // The accounts are invented, and the host makes them from their names.
  const accounts = [['orbit-live', 'production'], ['orbit-staging', 'staging']].map(([name = '', environment]) => ({ rateGroup: `${name}-account`, scopes: [{ accountId: buildAccount(name).id, environment }] }));
  const approve = (requestsPerWindow: number, more: object = {}): void => writeFileSync(file, JSON.stringify(accounts.map((a) => ({ schemaVersion: '1.0.0', kind: 'CloudflareRatePolicy', revision: 1, windowMs: 300_000, graphqlPerWindow: 1, requestsPerOperation: requestsPerWindow, requestsPerWindow, ...a, ...more }))));
  const open = async () => { const s = serve(t, 'state-rate', 'agent:notes-reader'); await s.ask({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } }); return s; };
  const read = async (s: ReturnType<typeof serve>, id: number): Promise<string> => { const { result } = await s.ask({ id, method: 'tools/call', params: { name: 'cloudflare_workers_list', arguments: { target: 'live' } } }); return result.isError ? (JSON.parse(result.content[0].text) as { code: string }).code : 'OK'; };
  // `quota.db` is another file with its own count, so it can say what was really sent.
  const sent = (): number => { const q = new RequestQuota(join(folder, 'quota.db'), systemClock); try { return q.report().filter((r) => r.environment === 'production').reduce((n, r) => n + r.answered + r.unknown, 0); } finally { q.dispose(); } };
  approve(12);
  const servers = await Promise.all([open(), open(), open()]);
  for (const [limit, more] of [[600, {}], [5, {}], [12, { windowMs: 600_000 }], [12, { revision: 2 }]] as const) {
    approve(limit, more);
    const before = sent(), other = node('server.mjs', 'state-rate', 'agent:notes-reader');
    assert.ok(other.status !== 0 && other.stderr.includes('RATE_POLICY_CONFLICT') && !/[0-9a-f]{32}/.test(other.stderr), other.stderr);
    assert.equal(sent(), before);
  }
  const codes = (await Promise.all(servers.map(async (s) => { const got: string[] = []; for (let i = 0; i < 6; i += 1) got.push(await read(s, 10 + i)); return got; }))).flat();
  // Three checks and nine reads are twelve.
  assert.deepEqual([codes.filter((c) => c === 'OK').length, codes.filter((c) => c === 'RATE_LIMITED').length, sent()], [9, 9, 12]);
  for (const s of servers) await s.end();
  // A restart begins no new window.
  approve(12);
  const again = node('server.mjs', 'state-rate', 'agent:notes-reader');
  assert.ok(again.status !== 0 && again.stderr.includes('CREDENTIAL_UNAVAILABLE'), again.stderr);
  assert.equal(sent(), 12);
});

test('pins stop an upgrade that changes a tool, until a person has looked at it', { timeout: 60_000 }, async (t) => {
  assert.equal(node('check.mjs', 'pins').status, 0);
  const file = join(repo, 'tool-pins.json'), pins = JSON.parse(readFileSync(file, 'utf8')) as { interfaceVersion: string; tools: Record<string, string> };
  try {
    assert.equal(pins.interfaceVersion, INTERFACE_VERSION);
    const ok = node('server.mjs', 'state-pins', 'agent:notes-reader');
    assert.deepEqual([ok.status, ok.stderr], [0, '']);
    writeFileSync(file, JSON.stringify({ ...pins, tools: { ...pins.tools, cloudflare_workers_list: `sha256:${'0'.repeat(64)}` } }));
    const changed = node('server.mjs', 'state-pins', 'agent:notes-reader');
    assert.ok(changed.status !== 0 && /TOOLS_CHANGED|cloudflare_workers_list/.test(changed.stderr), changed.stderr);
    // A tool that the pins do not know stays hidden, so a new version adds nothing by itself.
    const { cloudflare_kv_list: _, ...fewer } = pins.tools;
    writeFileSync(file, JSON.stringify({ ...pins, tools: fewer }));
    const s = serve(t, 'state-pins', 'agent:notes-reader');
    await s.ask({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });
    assert.ok(!JSON.stringify(await s.ask({ id: 2, method: 'tools/list' })).includes('cloudflare_kv_list'));
    await s.end();
  } finally { rmSync(file, { force: true }); }
  assert.ok(!existsSync(file));
});
