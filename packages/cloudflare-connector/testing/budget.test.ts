/** The request budget: no request without a place, none given back by mistake, and money kept apart from both. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf, linkTo, ManualClock, nowUtc, openDatabase, toUtc } from '#shared';
import { decision, POLICY as LEDGER_POLICY, PROJECT, task } from '#test-support/records';
import { TASK_ID } from '../../../security/testing.ts';
import { BudgetLedger, type RateCard } from '../../../src/ledger/index.ts';
import type { ConnectorOptions } from '../architecture/connector.ts';
import type { Admission, Answer, BudgetPort, RequestOutcome, ScopeEntry } from '../architecture/types.ts';
import { ledgerBudget } from '../host/index.ts';
import { CredentialHost, credentialBinding, readInventory, RequestQuota, type Connector, type QuotaScope } from '../index.ts';
import { MemoryRate } from '../security/rate.ts';
import { ownerKeys, signedManifest } from './credentials.ts';
import { id32, json } from './mock-cloudflare.ts';
import { syntheticHost, targetOf } from './portable.ts';
import { ConnectorWorld, type Setup } from './world.ts';

const code = (a: Answer): string => (a.ok ? 'OK' : a.code);
const list = { target: 'main' };
const admission = (scope: QuotaScope, n = 1): Admission => ({ ...scope, kind: 'read', target: 'main', operationId: 'workers.list', operationDigest: digestOf('op'), inputDigest: digestOf(n), receipt: digestOf('receipt'), page: n, attempt: 1 });
const SCOPE: QuotaScope = { project: 'project-a', accountId: 'a'.repeat(32), environment: 'production', binding: 'grant-1' };

/** A listing of three pages: one named resource does not exist, so the connector looks at every page. */
const LONG = 'ai_gateway.list';
const withGhost: NonNullable<Setup['targets']> = (a) => { const t = targetOf(a, 'main', 'alpha-read', ['api', 'web']); t.resources.ai_gateway = [...(t.resources.ai_gateway ?? []) as ScopeEntry[], { name: 'ghost', id: 'ghost' }]; return [t]; };

/** A connector whose grant may send `max` requests, with a log of everything the budget was told. */
function limited(max: number, setup: Setup = {}) {
  const w = new ConnectorWorld({ extra: 130 });
  const quota = new RequestQuota(':memory:', w.clock);
  const log: unknown[] = [];
  const budget: BudgetPort = {
    money: 'unknown',
    admit(a) { quota.open({ project: a.project, accountId: a.accountId, environment: a.environment, binding: a.binding }, max); const r = quota.admit(a); log.push([r.ok ? 'admit' : r.code, a.operationId, a.page, a.attempt, w.mock.sent.length]); return r; },
    settle(id, outcome) { log.push([outcome, w.mock.sent.length]); quota.settle(id, outcome); },
  };
  const audit: Record<string, unknown>[] = [];
  const { connector } = w.connect({ targets: withGhost, ...setup, host: { budget, audit: { record: (e) => { audit.push(e); return digestOf(audit.length); } }, ...setup.host } });
  return { w, quota, log, audit, connector, view: () => quota.report()[0] };
}

test('neither a connector, a host reader nor a credential host starts without a budget', () => {
  const w = new ConnectorWorld();
  assert.throws(() => syntheticHost({ budget: undefined } as unknown as Partial<ConnectorOptions>), { code: 'BUDGET_REQUIRED' });
  for (const budget of [{}, { admit: () => ({ ok: true, id: 'x' }), settle: () => {} }, { money: 'free', admit: () => ({ ok: true, id: 'x' }), settle: () => {} }]) {
    assert.throws(() => w.connect({ host: { budget: budget as unknown as BudgetPort } }), { code: 'BUDGET_REQUIRED' }, JSON.stringify(budget));
    assert.throws(() => w.hostReader({ host: { budget: budget as unknown as BudgetPort } }), { code: 'BUDGET_REQUIRED' });
  }
  assert.throws(() => new CredentialHost({ store: { read: async () => '' }, rest: w.mock, owners: ownerKeys, clock: w.clock, rate: w.rate } as never), { code: 'BUDGET_REQUIRED' });
});

test('every request asks first: each page and each new attempt is one admission, made before it is sent', async () => {
  const waits: number[] = [];
  const s = limited(100, { host: { retry: { attempts: 3, maxWaitMs: 5000, sleep: async (ms) => { waits.push(ms); } } } });
  let faults = 1;
  s.w.mock.fault = () => (faults-- > 0 ? json({}, 503) : undefined);
  assert.equal(code(await s.connector.invoke(LONG, list)), 'OK');
  const admitted = s.log.filter((l) => (l as unknown[])[0] === 'admit') as [string, string, number, number, number][];
  assert.deepEqual(admitted.slice(0, 2).map((a) => a.slice(1, 4)), [[LONG, 1, 1], [LONG, 1, 2]]);
  assert.ok(admitted.some((a) => a[2] === 2), 'the listing needed a second page');
  assert.deepEqual(admitted.map((a) => a[4]), admitted.map((_, i) => i), 'each one came directly before its request');
  assert.equal(admitted.length, s.w.mock.sent.length);
  assert.equal(s.view()?.answered, s.w.mock.sent.length);
  assert.deepEqual([s.audit[0]?.['requests'], s.audit[0]?.['requestsUnknown'], s.audit[0]?.['money']], [s.w.mock.sent.length, 0, 'unknown']);
});

test('an exhausted budget stops the next page, the next attempt and the next call before the transport', async () => {
  const page = limited(1);
  assert.equal(code(await page.connector.invoke(LONG, list)), 'BUDGET_EXHAUSTED', 'half a listing is not returned as a whole one');
  assert.equal(page.w.mock.sent.length, 1);
  assert.equal(page.audit[0]?.['budgetRefusal'], 'QUOTA_EXHAUSTED');

  const again = limited(2, { host: { retry: { attempts: 5, maxWaitMs: 60_000, sleep: async () => {} } } });
  again.w.mock.fault = () => json({}, 503);
  assert.equal(code(await again.connector.invoke('workers.list', list)), 'BUDGET_EXHAUSTED');
  assert.equal(again.w.mock.sent.length, 2);
  again.w.mock.fault = null;
  for (let i = 0; i < 3; i += 1) assert.equal(code(await again.connector.invoke('workers.list', list)), 'BUDGET_EXHAUSTED');
  assert.equal(again.w.mock.sent.length, 2, 'a refusal is no way to a free request');
  const a = await again.connector.invoke('workers.list', list);
  assert.ok(!a.ok && !a.retryable && !/quota|grant|request/i.test(a.code));
});

test('a task without budget takes no place in the rate, and a full rate takes no place in the budget', async () => {
  const w = new ConnectorWorld(), rate = new MemoryRate(w.clock, w.policies({ requestsPerOperation: 5 }));
  const poor = new RequestQuota(':memory:', w.clock), rich = new RequestQuota(':memory:', w.clock);
  const budget = (q: RequestQuota, max: number): BudgetPort => ({ money: 'unknown', admit: (a) => { q.open({ project: a.project, accountId: a.accountId, environment: a.environment, binding: a.binding }, max); return q.admit(a); }, settle: (id, outcome) => { q.settle(id, outcome); } });
  const one = w.connect({ host: { rate, budget: budget(poor, 1) } }).connector, other = w.connect({ host: { rate, budget: budget(rich, 100) } }).connector;
  const read = async (c: Connector) => { const a = await c.invoke('workers.list', { target: 'main' }); return a.ok ? 'OK' : a.code; };
  assert.deepEqual([await read(one), ...await Promise.all([1, 2, 3].map(() => read(one)))], ['OK', ...Array(3).fill('BUDGET_EXHAUSTED')]);
  for (let i = 0; i < 20; i += 1) assert.equal(await read(one), 'BUDGET_EXHAUSTED');
  const got = []; for (let i = 0; i < 6; i += 1) got.push(await read(other));
  assert.deepEqual(got, ['OK', 'OK', 'OK', 'OK', 'RATE_LIMITED', 'RATE_LIMITED'], 'four places are left of five');
  assert.deepEqual(rich.report().map((q) => [q.answered, q.notSent, q.remaining]), [[4, 0, 96]]);
});

test('an inventory whose budget runs out says what it did not read', async () => {
  const all = limited(1000), few = limited(4);
  assert.equal((await readInventory(all.connector)).complete, true);
  const partial = await readInventory(few.connector);
  assert.equal(partial.complete, false);
  assert.ok(JSON.stringify(partial).includes('BUDGET_EXHAUSTED'));
  assert.equal(few.w.mock.sent.length, 4);
});

test('a budget that is missing, throws or cannot be written lets nothing through', async () => {
  const w = new ConnectorWorld();
  const quota = new RequestQuota(':memory:', w.clock);
  assert.equal(code(await w.connect({ host: { budget: quota } }).connector.invoke('workers.list', list)), 'BUDGET_EXHAUSTED', 'no limit is not an open limit');
  quota.dispose();
  assert.equal(code(await w.connect({ host: { budget: quota } }).connector.invoke('workers.list', list)), 'INTERNAL');
  assert.equal(w.mock.sent.length, 0);
});

test('what was not sent gives its place back; what may have been sent does not', async () => {
  // The vault fails, so nothing leaves the host.
  const none = limited(5);
  none.w.credentials.withCredential = async () => { throw Object.assign(new Error('x'), { code: 'CREDENTIAL_UNAVAILABLE' }); };
  assert.equal(code(await none.connector.invoke('workers.list', list)), 'CREDENTIAL_UNAVAILABLE');
  assert.deepEqual([none.view()?.notSent, none.view()?.remaining, none.audit[0]?.['requests']], [1, 5, 0]);
  // A lost connection and a timeout after the request began.
  const lost = limited(5, { limits: { timeoutMs: 20 } });
  lost.w.mock.fault = () => { throw new Error('ECONNRESET'); };
  assert.equal(code(await lost.connector.invoke('workers.list', list)), 'TRANSPORT_FAILED');
  lost.w.mock.fault = () => new Promise(() => {});
  assert.equal(code(await lost.connector.invoke('workers.list', list)), 'TIMEOUT');
  const stop = new AbortController();
  const call = lost.connector.invoke('workers.list', list, { signal: stop.signal });
  setTimeout(() => stop.abort(), 2);
  assert.equal(code(await call), 'CANCELLED');
  assert.deepEqual([lost.view()?.unknown, lost.view()?.remaining], [3, 2]);
  assert.deepEqual(lost.audit.map((e) => e['requestsUnknown']), [1, 1, 1]);
  // An answer that is refused is still an answer.
  lost.w.mock.fault = () => json({}, 403);
  assert.equal(code(await lost.connector.invoke('workers.list', list)), 'PROVIDER_AUTH');
  assert.equal(lost.view()?.answered, 1);
});

test('a grant that ends during the vault read sends nothing and releases its unused request budget', async () => {
  const s = limited(5);
  const borrow = s.w.credentials.withCredential.bind(s.w.credentials);
  s.w.credentials.withCredential = <T>(ref: string, use: (credential: string) => Promise<T>) => borrow(ref, async (credential) => {
    await Promise.resolve();
    s.w.clock.advance(48 * 3_600_000);
    return use(credential);
  });
  assert.equal(code(await s.connector.invoke('workers.list', list)), 'AUTHORITY_ENDED');
  assert.deepEqual([s.w.mock.sent.length, s.view()?.notSent, s.view()?.remaining], [0, 1, 5]);
});

test('one admission is one request, also when a credential provider calls back twice or too late', async () => {
  const twice = limited(5);
  const real = twice.w.credentials.withCredential.bind(twice.w.credentials);
  twice.w.credentials.withCredential = async (ref, use) => { await real(ref, use); return real(ref, use); };
  assert.equal(code(await twice.connector.invoke('workers.list', list)), 'INTERNAL');
  assert.equal(twice.w.mock.sent.length, 1);
  // The credential arrives in the moment of the cancellation, before the call has given its place back.
  const moment = limited(5), stop = new AbortController();
  moment.w.credentials.withCredential = <T>(_: string, use: (credential: string) => Promise<T>) => new Promise<T>((resolve, reject) => { stop.signal.addEventListener('abort', () => { use('synthetic-credential-alpha').then(resolve, reject); }); });
  const asked = moment.connector.invoke('workers.list', list, { signal: stop.signal });
  setTimeout(() => stop.abort(), 5);
  assert.deepEqual([code(await asked), moment.w.mock.sent.length, moment.view()?.notSent], ['CANCELLED', 0, 1]);
  const late = limited(5);
  let after: Promise<unknown> = Promise.resolve();
  late.w.credentials.withCredential = async (ref, use) => { after = new Promise((r) => setTimeout(r, 5)).then(() => real(ref, use)); throw new Error('gave up'); };
  assert.equal(code(await late.connector.invoke('workers.list', list)), 'TRANSPORT_FAILED');
  await assert.rejects(after);
  assert.equal(late.w.mock.sent.length, 0);
  assert.equal(late.view()?.notSent, 1);
});

test('a request that cannot be settled stays counted, and the audit says so', async () => {
  const w = new ConnectorWorld(), audit: Record<string, unknown>[] = [];
  const quota = new RequestQuota(':memory:', w.clock);
  const budget: BudgetPort = { money: 'unknown', admit: (a) => { quota.open({ project: a.project, accountId: a.accountId, environment: a.environment, binding: a.binding }, 3); return quota.admit(a); }, settle: () => { throw new Error('disk full'); } };
  const { connector } = w.connect({ host: { budget, audit: { record: (e) => { audit.push(e); return 'r'; } } } });
  assert.equal(code(await connector.invoke('workers.list', list)), 'OK');
  assert.deepEqual([quota.report()[0]?.open, quota.report()[0]?.remaining, audit[0]?.['requestsUnsettled']], [1, 2, 1]);
});

test('a limit holds for one project, account, environment and grant, and for nothing else', () => {
  const quota = new RequestQuota(':memory:', new ManualClock('2026-12-27T00:00:00.000Z'));
  quota.open(SCOPE, 2);
  quota.open(SCOPE, 2);
  assert.throws(() => quota.open(SCOPE, 3), { code: 'QUOTA_CONFLICT' }, 'nobody raises a limit by opening it again');
  for (const max of [0, -1, 1.5, Number.NaN, Infinity]) assert.throws(() => quota.open({ ...SCOPE, binding: 'x' }, max), { code: 'QUOTA_INVALID' });
  for (const other of [{ project: 'project-b' }, { accountId: 'b'.repeat(32) }, { environment: 'staging' as const }, { binding: 'grant-2' }]) assert.deepEqual(quota.admit(admission({ ...SCOPE, ...other })), { ok: false, code: 'QUOTA_MISSING' }, JSON.stringify(other));
  const a = quota.admit(admission(SCOPE));
  assert.ok(a.ok);
  quota.close(SCOPE);
  assert.deepEqual(quota.admit(admission(SCOPE)), { ok: false, code: 'QUOTA_CLOSED' });
  assert.throws(() => quota.open(SCOPE, 2), { code: 'QUOTA_CONFLICT' });
  quota.settle(a.id, 'answered');
  quota.settle(a.id, 'answered');
  for (const outcome of ['not_sent', 'unknown'] as RequestOutcome[]) assert.throws(() => quota.settle(a.id, outcome), { code: 'QUOTA_CONFLICT' });
  for (const id of ['x/1', `${a.id}0`, '']) assert.throws(() => quota.settle(id, 'answered'), { code: 'QUOTA_CONFLICT' });
  assert.ok(!('micros' in quota.report()[0]!) && quota.money === 'unknown', 'a request limit says nothing about money');
});

test('a reconciled request stays counted; a late answer is recorded, and a late refund is not', () => {
  const clock = new ManualClock('2026-12-27T00:00:00.000Z');
  const quota = new RequestQuota(':memory:', clock);
  quota.open(SCOPE, 3);
  const [a, b] = [quota.admit(admission(SCOPE, 1)), quota.admit(admission(SCOPE, 2))];
  assert.ok(a.ok && b.ok);
  assert.equal(quota.reconcile(60_000), 0, 'they may still be running');
  clock.advance(60_000);
  assert.equal(quota.reconcile(60_000), 2);
  assert.deepEqual([quota.report()[0]?.unknown, quota.report()[0]?.remaining], [2, 1]);
  quota.settle(a.id, 'answered');
  assert.throws(() => quota.settle(b.id, 'not_sent'), { code: 'QUOTA_CONFLICT' });
  assert.equal(quota.report()[0]?.remaining, 1);
});

/** Runs the code in `count` processes that all begin at one moment, and returns what each printed. */
async function race(dir: string, count: number, body: string): Promise<{ signal: string | null; out: string }[]> {
  const script = join(dir, 'worker.mjs');
  writeFileSync(script, `import { RequestQuota } from ${JSON.stringify(new URL('../security/quota.ts', import.meta.url).href)};
    const quota = new RequestQuota(${JSON.stringify(join(dir, 'quota.db'))}, { nowMs: () => Date.now() });
    const request = (n) => ({ ...${JSON.stringify(admission(SCOPE))}, page: n });
    process.stdout.write('ready\\n'); await new Promise((r) => process.stdin.once('data', r)); process.stdin.pause();
    ${body}`);
  const children = Array.from({ length: count }, () => spawn(process.execPath, ['--no-warnings', script], { stdio: ['pipe', 'pipe', 'inherit'] }));
  let ready = 0;
  return Promise.all(children.map((c) => new Promise<{ signal: string | null; out: string }>((resolve) => {
    let out = '';
    c.stdout.on('data', (d) => { out += String(d); if (String(d).startsWith('ready') && (ready += 1) === count) for (const x of children) x.stdin.end('go'); });
    c.on('close', (_, signal) => resolve({ signal, out: out.replace('ready\n', '') }));
  })));
}

test('eight processes share one limit exactly, and a killed process gives nothing back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-quota-'));
  try {
    const clock = new ManualClock(toUtc(Date.now()));
    const quota = new RequestQuota(join(dir, 'quota.db'), clock);
    assert.equal(statSync(join(dir, 'quota.db')).mode & 0o777, 0o600);
    quota.open(SCOPE, 100);
    const won = await race(dir, 8, "let n = 0; for (let i = 1; i <= 40; i += 1) { const a = quota.admit(request(i)); if (a.ok) { n += 1; quota.settle(a.id, i % 2 ? 'answered' : 'unknown'); } } console.log(n);");
    assert.equal(won.reduce((n, r) => n + Number(r.out), 0), 100, '320 attempts for 100 places');
    assert.equal(quota.report()[0]?.remaining, 0);

    const second = { ...SCOPE, binding: 'grant-2' };
    quota.open(second, 5);
    // Each one dies after its admission, at the moment when its request could be on the way.
    const dead = await race(dir, 3, `const a = quota.admit({ ...request(1), binding: 'grant-2' }); process.stdout.write(String(a.ok), () => process.kill(process.pid, 'SIGKILL')); await new Promise(() => setInterval(() => {}, 1000));`);
    assert.deepEqual(dead, Array(3).fill({ signal: 'SIGKILL', out: 'true' }));
    const view = () => quota.report().find((q) => q.binding === 'grant-2');
    assert.deepEqual([view()?.open, view()?.remaining], [3, 2], 'a new process sees them before any repair');
    assert.deepEqual([4, 5, 6].map((n) => quota.admit({ ...admission(second), page: n }).ok), [true, true, false], 'what the dead ones took is gone');
    clock.advance(120_000);
    assert.equal(quota.reconcile(), 5);
    assert.deepEqual([view()?.unknown, view()?.remaining], [5, 0]);
    quota.dispose();
    const reopened = new RequestQuota(join(dir, 'quota.db'), clock);
    assert.equal(reopened.report().find((q) => q.binding === 'grant-2')?.remaining, 0);
    reopened.dispose();
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.ok(!existsSync(dir));
});

// Money

const CARD: RateCard = {
  id: 'synthetic-cloud', version: 1, currency: 'USD', validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2028-01-01T00:00:00.000Z', maxInputTokens: null, source: 'synthetic fixture, no real price', evidenceDigest: digestOf('synthetic fixture'), rates: { cloud_units: { micros: 7, per: 1 } },
};
/** The connector on the real policy engine, quota and ledger. The task may spend `micros`. */
function paid(micros: number, o: { card?: RateCard | null; places?: number; setup?: Setup } = {}) {
  const w = new ConnectorWorld({ extra: 130 });
  const ledger = new BudgetLedger(openDatabase(':memory:', { clock: w.clock }), { project: PROJECT, policyVersion: LEDGER_POLICY, clock: w.clock, isAuthentic: () => true });
  if (o.card !== null) ledger.addRateCard(o.card ?? CARD);
  const paidBy = task({ id: TASK_ID, taskId: TASK_ID, createdAt: nowUtc(w.clock), budget: { ...task().budget, maxCostMicros: micros, maxWallMs: 1_000_000 } });
  ledger.open({ task: paidBy, maxCalls: 100, decision: decision({ taskId: TASK_ID, decisionType: 'budget', subject: linkTo('subject', paidBy), actions: ['budget.reserve'] }) });
  const quota = new RequestQuota(':memory:', w.clock);
  const budget = ledgerBudget({ ledger, quota, taskId: TASK_ID, rateCard: { id: CARD.id, version: 1 }, payer: 'cash', clock: w.clock });
  const audit: Record<string, unknown>[] = [];
  const { connector, grant } = w.connect({ targets: withGhost, ...o.setup, host: { budget, audit: { record: (e) => { audit.push(e); return 'r'; } }, ...o.setup?.host } });
  // The binding is known only once the connector has a grant, so the limit is opened from the first request that it asks for.
  const admit = quota.admit.bind(quota);
  quota.admit = (a) => { quota.open({ project: a.project, accountId: a.accountId, environment: a.environment, binding: a.binding }, o.places ?? 50); return admit(a); };
  return { w, ledger, quota, budget, audit, connector, grant, account: () => ledger.account(TASK_ID) };
}

test('with the ledger, each request reserves money first and is settled with its own price', async () => {
  const p = paid(1000);
  assert.equal(p.grant.taskId, TASK_ID);
  assert.equal(code(await p.connector.invoke(LONG, list)), 'OK');
  const n = p.w.mock.sent.length;
  assert.ok(n > 1);
  assert.deepEqual([p.account().used.costMicros, p.account().reserved.costMicros, p.account().used.calls, p.audit[0]?.['money']], [7 * n, 0, n, 'reserved']);
  assert.ok(p.ledger.attempts([TASK_ID]).every((r) => r.state === 'settled' && r.operation === `cloudflare.${LONG}` && r.payer === 'cash'));
  p.ledger.verify();
});

test('money and places are separate limits, and either one stops the request', async () => {
  const money = paid(13);
  assert.equal(code(await money.connector.invoke(LONG, list)), 'BUDGET_EXHAUSTED');
  assert.deepEqual([money.w.mock.sent.length, money.audit[0]?.['budgetRefusal']], [1, 'BUDGET_EXCEEDED']);
  assert.deepEqual([money.quota.report()[0]?.notSent, money.quota.report()[0]?.remaining], [1, 49], 'a request without money gives its place back');
  const places = paid(1000, { places: 1 });
  assert.equal(code(await places.connector.invoke(LONG, list)), 'BUDGET_EXHAUSTED');
  assert.deepEqual([places.w.mock.sent.length, places.audit[0]?.['budgetRefusal'], places.account().used.costMicros, places.account().reserved.costMicros], [1, 'QUOTA_EXHAUSTED', 7, 0]);
});

test('an unknown price is refused and never read as zero; a price of zero needs the word of the owner', async () => {
  const cases: [string, RateCard | null][] = [['RATE_MISSING', null], ['RATE_MISSING', { ...CARD, rates: { hardware_ms: { micros: 1, per: 1 } } }], ['RATE_EXPIRED', { ...CARD, validUntil: '2026-01-02T00:00:00.000Z' }], ['CURRENCY_MISMATCH', { ...CARD, currency: 'EUR' }]];
  for (const [want, card] of cases) {
    const p = paid(1000, { card });
    assert.equal(code(await p.connector.invoke('workers.list', list)), 'BUDGET_EXHAUSTED', want);
    assert.deepEqual([p.w.mock.sent.length, p.audit[0]?.['budgetRefusal']], [0, want]);
  }
  const free = paid(0, { card: { ...CARD, rates: { cloud_units: { micros: 0, per: 1 } } } });
  assert.equal(code(await free.connector.invoke('workers.list', list)), 'OK');
  assert.equal(free.ledger.attempts([TASK_ID])[0]?.billedMicros, 0);
});

test('a lost answer keeps its money until a person reconciles it, and does not block the next request', async () => {
  const p = paid(21, { setup: { limits: { timeoutMs: 20 } } });
  p.w.mock.fault = () => { throw new Error('ECONNRESET'); };
  assert.equal(code(await p.connector.invoke('workers.list', list)), 'TRANSPORT_FAILED');
  assert.deepEqual([p.account().unresolvedMicros, p.account().available.costMicros, p.quota.report()[0]?.unknown], [7, 14, 1]);
  p.w.mock.fault = null;
  assert.equal(code(await p.connector.invoke('workers.list', list)), 'OK');
  assert.equal(p.account().available.costMicros, 7);
  const [lost] = p.ledger.attempts([TASK_ID]).filter((r) => r.state === 'unresolved');
  assert.ok(lost);
  assert.throws(() => p.ledger.reconcile(lost.id, { type: 'agent', id: 'agent:reader-1' } as never, { result: 'not_charged' }, digestOf('x')), { code: 'AUTHORIZATION_REFUSED' });
  // Money that comes back gives no request back.
  p.ledger.reconcile(lost.id, { type: 'human', id: 'human:owner' } as never, { result: 'not_charged' }, digestOf('the bill of the provider'));
  assert.deepEqual([p.account().available.costMicros, p.quota.report()[0]?.unknown], [14, 1]);
  // A request that never left costs nothing, in both books.
  p.w.credentials.withCredential = async () => { throw Object.assign(new Error('x'), { code: 'CREDENTIAL_UNAVAILABLE' }); };
  assert.equal(code(await p.connector.invoke('workers.list', list)), 'CREDENTIAL_UNAVAILABLE');
  assert.deepEqual([p.account().available.costMicros, p.quota.report()[0]?.notSent], [14, 1]);
});

test('after a crash both books keep the request, and a replaced quota file does not buy it again', () => {
  const p = paid(1000);
  p.quota.open(SCOPE, 50);
  const a = p.budget.admit(admission(SCOPE));
  assert.ok(a.ok);
  // The process is gone. Another one starts on the same books and does not know the request.
  const next = ledgerBudget({ ledger: p.ledger, quota: p.quota, taskId: TASK_ID, rateCard: { id: CARD.id, version: 1 }, payer: 'cash', clock: p.w.clock });
  assert.throws(() => next.settle(a.id, 'not_sent'), { code: 'RESERVATION_MISSING' });
  assert.deepEqual(next.recover(), { requestsUnknown: 0, moneyReleased: 0, moneyUnresolved: 0 }, 'it could still be running');
  p.w.clock.advance(80_000);
  assert.deepEqual(next.recover(), { requestsUnknown: 1, moneyReleased: 0, moneyUnresolved: 1 });
  assert.equal(p.account().available.costMicros, 993);
  const fresh = new RequestQuota(':memory:', p.w.clock);
  fresh.open(SCOPE, 50);
  assert.deepEqual(ledgerBudget({ ledger: p.ledger, quota: fresh, taskId: TASK_ID, rateCard: { id: CARD.id, version: 1 }, payer: 'cash', clock: p.w.clock }).admit(admission(SCOPE)), { ok: false, code: 'ADMISSION_REUSED' });
  // A fault in one book does not keep the other from its entry.
  const b = p.budget.admit(admission(SCOPE, 2));
  assert.ok(b.ok);
  p.quota.settle = () => { throw new Error('disk full'); };
  assert.throws(() => p.budget.settle(b.id, 'answered'), /disk full/);
  assert.equal(p.account().used.costMicros, 7);
});

test('the checks of a credential are requests too, under a limit of their own', async () => {
  const w = new ConnectorWorld();
  const quota = new RequestQuota(':memory:', w.clock);
  w.mock.tokens.set('synthetic-credential-alpha', { id: id32('token', '1'), status: 'active' });
  const scope: QuotaScope = { project: 'project-a', accountId: w.alpha.id, environment: 'production', binding: credentialBinding('alpha-read') };
  const host = (evidence?: ConstructorParameters<typeof CredentialHost>[0]['evidence']) => new CredentialHost({ store: { read: async () => 'synthetic-credential-alpha' }, rest: w.mock, owners: ownerKeys, clock: w.clock, budget: quota, rate: w.rate, ...(evidence ? { evidence } : {}) });
  await assert.rejects(host().install(signedManifest(w, 'alpha-read')), { code: 'CREDENTIAL_UNAVAILABLE' });
  assert.equal(w.mock.sent.length, 0, 'a check without a limit is not sent');
  quota.open(scope, 2);
  const h = host();
  await h.install(signedManifest(w, 'alpha-read'));
  const { connector } = w.connect({ host: { credentials: h } });
  assert.equal(code(await connector.invoke('workers.list', list)), 'OK');
  w.clock.advance(16 * 60_000);
  assert.equal(code(await connector.invoke('workers.list', list)), 'OK', 'the renewal took the second place');
  w.clock.advance(16 * 60_000);
  const before = w.mock.sent.length;
  assert.equal(code(await connector.invoke('workers.list', list)), 'CREDENTIAL_UNAVAILABLE');
  assert.equal(w.mock.sent.length, before, 'no third check, and no read on an ended lease');
  assert.deepEqual([quota.report()[0]?.answered, quota.report()[0]?.remaining], [2, 0]);
  // With evidence, a check is two requests.
  let asked = 0;
  await assert.rejects(host({ read: async () => { asked += 1; return null; } }).install(signedManifest(w, 'alpha-read')));
  assert.equal(asked, 0);
});

test('the limit of one target does not serve another account of the same project', async () => {
  const w = new ConnectorWorld();
  const quota = new RequestQuota(':memory:', w.clock);
  const seen: Admission[] = [];
  const budget: BudgetPort = { money: 'unknown', admit: (a) => { seen.push(a); return quota.admit(a); }, settle: (id, o) => quota.settle(id, o) };
  const { connector } = w.connect({ host: { budget }, targets: (a, b) => [targetOf(a, 'main', 'alpha-read', ['api']), targetOf(b, 'second', 'beta-read', ['api'])] });
  await connector.invoke('workers.list', list);
  const [first] = seen;
  assert.ok(first);
  quota.open(first, 5);
  assert.equal(code(await connector.invoke('workers.list', list)), 'OK');
  assert.equal(code(await connector.invoke('workers.list', { target: 'second' })), 'BUDGET_EXHAUSTED');
  assert.deepEqual([first.project, first.accountId, first.environment, first.kind, /^sha256:/.test(first.receipt ?? '')], ['project-a', w.alpha.id, 'production', 'read', true]);
  assert.ok(!JSON.stringify(seen).includes('api'), 'the budget learns no resource name');
});
