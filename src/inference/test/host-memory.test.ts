import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AxalError, ManualClock, openDatabase } from '#shared';
import { T1 } from '#test-support/records';
import { onWholeMachine } from '../../../bench/models/whole-machine.ts';
import { HostMemory, MemoryGovernor, SyntheticModel, thisMachine, type HostTicket, type Machine, type ModelAdapter, type ModelEntry } from '../index.ts';
import { entry, gateway, type Setup } from './support.ts';

const folder = mkdtempSync(join(tmpdir(), 'axal-host-'));
const children: ChildProcess[] = [];
after(() => { for (const c of children) c.kill('SIGKILL'); rmSync(folder, { recursive: true, force: true }); });
let n = 0;
const file = (): string => join(folder, `${n += 1}.sqlite`);
const model = (id: string, bytes: number, over: Partial<ModelEntry> = {}): ModelEntry => entry(id, { memory: { peakBytes: bytes, basis: 'projected' }, ...over });
const opened = (path = ':memory:', machine?: Partial<Machine>, over: object = {}) => {
  const clock = new ManualClock(T1);
  return new HostMemory(openDatabase(path, { clock }), { hostId: 'test-host', capacityBytes: 100, clock, ...(machine ? { machine: { boot: 'b1', space: 's1', pid: 10, started: () => 'x', alive: () => true, ...machine } } : {}), ...over });
};
const held = (t: HostTicket | string): HostTicket => { assert.notEqual(typeof t, 'string'); return t as HostTicket; };
const synthetic = (e: ModelEntry, options: { managed?: boolean; residence?: string } = {}): SyntheticModel => new SyntheticModel(e, () => 'ok', options);
/** A runtime that answers only when the test lets it, and that can fail to end. */
class Gated extends SyntheticModel {
  open!: () => void; stuck = false; gate = new Promise<void>((r) => { this.open = r; });
  override async chat(...a: Parameters<SyntheticModel['chat']>) { await this.gate; return super.chat(...a); }
  override close(): Promise<void> { return this.stuck ? Promise.reject(new Error('still there')) : super.close(); }
}
const on = (host: HostMemory | undefined, m: ModelEntry, adapter: ModelAdapter, over: Partial<Setup> = {}) => gateway({ models: [{ entry: m, adapter }], ...over, options: { ...(host ? { host } : {}), ...over.options } });
const code = (r: { status: string; code?: string }): string => r.code ?? r.status;
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

test('two gateways on one computer cannot both load 60 of 100', async () => {
  const a = model('a', 60), b = model('b', 60);
  const run = async (hosts: [HostMemory | undefined, HostMemory | undefined]) => {
    const x = new Gated(a, () => 'ok'), y = new Gated(b, () => 'ok'); const g = on(hosts[0], a, x), h = on(hosts[1], b, y);
    // Both calls are under way before either may finish.
    const both = [g.gw.run(g.request()), h.gw.run(h.request())]; await settle(); x.open(); y.open();
    return { codes: (await Promise.all(both)).map(code), g, h, x, y };
  };
  assert.deepEqual((await run([undefined, undefined])).codes, ['completed', 'completed'], 'this is the defect: without a shared account each gateway sees only itself');
  const host = opened(); const r = await run([host, host]);
  assert.deepEqual([r.codes, r.y.calls, host.usedBytes()], [['completed', 'INSUFFICIENT_MEMORY'], 0, 60], 'an idle model still holds its memory');
  assert.deepEqual(r.h.ledger.attempts(), [], 'a refusal costs nothing');
  assert.deepEqual(await r.g.gw.unloadIdle(), []);
  assert.deepEqual([host.usedBytes(), code(await r.h.gw.run(r.h.request()))], [0, 'completed'], 'after a confirmed unload there is room');
  assert.deepEqual((await run([opened(), opened()])).codes, ['completed', 'completed'], 'another computer has its own memory');
});

test('one gateway still replaces its own idle model, and the account follows', async () => {
  const a = model('a', 60), b = model('b', 60, { rateCard: { id: 'dear', version: 1 } }); const host = opened();
  const x = new Gated(a, () => 'ok'), y = synthetic(b); x.open();
  const g = gateway({ models: [{ entry: a, adapter: x }, { entry: b, adapter: y }], options: { host } });
  await g.gw.run(g.request());
  x.stuck = true;
  assert.equal(code(await g.gw.run(g.request({ exclude: ['a'] }))), 'INSUFFICIENT_MEMORY');
  assert.deepEqual(host.residents().map((r) => [r.modelId, r.bytes]), [['a', 60]], 'a model that did not end stays charged');
  assert.deepEqual([await g.gw.unloadIdle(), host.usedBytes()], [['a'], 60]);
  x.stuck = false;
  assert.equal(code(await g.gw.run(g.request({ exclude: ['a'] }))), 'completed');
  assert.deepEqual(host.residents().map((r) => r.modelId), ['b']);
});

test('no model is ended for one that would not fit anyway', async () => {
  const host = opened(); held(host.claim(model('other', 50), synthetic(model('other', 50))));
  const a = model('a', 40), b = model('b', 70, { rateCard: { id: 'dear', version: 1 } }), x = synthetic(a);
  const g = gateway({ models: [{ entry: a, adapter: x }, { entry: b }], options: { host } });
  await g.gw.run(g.request());
  assert.equal(code(await g.gw.run(g.request({ exclude: ['a'] }))), 'INSUFFICIENT_MEMORY');
  assert.deepEqual([x.closed, host.usedBytes()], [0, 90]);
  // The gateway alone would have room for both. The computer has not, so the idle one goes.
  const full = opened(); held(full.claim(model('other', 30), synthetic(model('other', 30))));
  const c = model('b', 60, b), k = gateway({ models: [{ entry: a, adapter: x }, { entry: { ...c, memory: { peakBytes: 60, basis: 'projected' } } }], options: { host: full } });
  await k.gw.run(k.request());
  assert.equal(code(await k.gw.run(k.request({ exclude: ['a'] }))), 'completed');
  assert.deepEqual([x.closed, full.residents().map((r) => r.modelId)], [1, ['other', 'b']]);
});

test('two models are ended for a large one, and the second stays charged when it does not end', async () => {
  const host = opened(); const governor = new MemoryGovernor(100, undefined, host);
  const a = model('a', 30), c = model('c', 30), x = synthetic(a), stuck = new Gated(c, () => 'ok'); stuck.stuck = true;
  for (const [m, y] of [[a, x], [c, stuck]] as const) (await governor.acquire(m, y) as () => void)();
  assert.equal(await governor.acquire(model('b', 80), synthetic(model('b', 80))), 'INSUFFICIENT_MEMORY');
  assert.deepEqual([x.closed, host.residents().map((r) => r.modelId), governor.residentBytes()], [1, ['c'], 30]);
});

test('a place that another program took during the unload is not used twice', async () => {
  const host = opened(); const a = model('a', 60), b = model('b', 70); const x = synthetic(a), y = synthetic(b);
  const governor = new MemoryGovernor(100, undefined, host);
  const release = await governor.acquire(a, x); assert.equal(typeof release, 'function'); (release as () => void)();
  // The memory of a is free as soon as it ended. Here the account hears of it from somebody else first.
  const other = model('c', 40); x.close = async () => { held(host.claim(other, synthetic(other))); };
  assert.equal(await governor.acquire(b, y), 'INSUFFICIENT_MEMORY');
  assert.deepEqual([host.residents().map((r) => r.modelId), governor.residentBytes()], [['c'], 0]);
  // Unreadable free memory refuses the start, and nothing stays charged.
  const blind = new MemoryGovernor(100, () => null, host);
  assert.equal(await blind.acquire(a, synthetic(a)), 'INSUFFICIENT_MEMORY'); assert.equal(host.usedBytes(), 40);
});

test('a call that was given up keeps its memory until the runtime has ended', async () => {
  const host = opened(); const a = model('a', 60);
  const x = new Gated(a, () => 'ok'); x.stuck = true; const g = on(host, a, x);
  const stop = new AbortController(); const call = g.gw.run(g.request(), stop.signal); await settle(); stop.abort();
  assert.equal(code(await call), 'CANCELLED'); await settle();
  assert.equal(host.usedBytes(), 60, 'neither the call nor its runtime has ended');
  const b = model('b', 60), h = on(host, b, synthetic(b));
  assert.equal(code(await h.gw.run(h.request())), 'INSUFFICIENT_MEMORY');
  x.open(); await settle(); await settle();
  assert.equal(host.usedBytes(), 60, 'the runtime is idle now, and still loaded');
  x.stuck = false; await g.gw.unloadIdle();
  assert.equal(code(await h.gw.run(h.request())), 'completed');

  const slow = new Gated(a, () => 'ok'), clean = opened(), k = on(clean, a, slow), end = new AbortController();
  const second = k.gw.run(k.request(), end.signal); await settle();
  assert.deepEqual([await k.gw.unloadIdle(), slow.closed], [[], 0], 'a model that works is not idle'); end.abort(); await second; await settle();
  assert.equal(clean.usedBytes(), 60, 'it was told to end, but the call has not come back'); slow.open(); await settle(); await settle();
  assert.equal(clean.usedBytes(), 0);
});

test('the same id on two runtimes is two models, and one runtime in two gateways is one', async () => {
  const a = model('a', 40); const host = opened(); const one = new Gated(a, () => 'ok'), two = synthetic(a); one.open();
  const g = on(host, a, one), h = on(host, a, two), k = on(host, a, one);
  for (const x of [g, h, k]) assert.equal(code(await x.gw.run(x.request())), 'completed');
  assert.deepEqual([host.usedBytes(), host.shared(one), host.shared(two)], [80, true, false]);
  assert.throws(() => host.claim(model('a', 60), one), { code: 'HOST_CONFLICT' });
  assert.equal(host.usedBytes(), 80);
  assert.deepEqual([await g.gw.unloadIdle(), one.closed, host.usedBytes()], [[], 0, 80], 'the other gateway may use it');
  const governors = [new MemoryGovernor(100, undefined, host), new MemoryGovernor(100, undefined, host)];
  for (const m of governors) (await m.acquire(a, one) as () => void)();
  assert.deepEqual([await governors[0]!.acquire(model('b', 60), synthetic(model('b', 60))), one.closed], ['INSUFFICIENT_MEMORY', 0]);
  // Two adapters for one server of the operator use the same memory. Without a name nobody knows that.
  const server = opened(), s = model('s', 60); const at = (residence?: string) => synthetic(s, { managed: false, ...(residence ? { residence } : {}) });
  const first = held(server.claim(s, at('r1'))); held(server.claim(s, at('r1')));
  assert.equal(server.usedBytes(), 60);
  first.release(); first.release(); assert.equal(server.usedBytes(), 60, 'nobody here ended it');
  assert.equal(server.claim(s, at('r2')), 'INSUFFICIENT_MEMORY'); assert.equal(server.claim(s, at()), 'INSUFFICIENT_MEMORY');
  assert.throws(() => server.claim(model('s', 60, { weightsDigest: a.weightsDigest }), at('r1')), { code: 'HOST_CONFLICT' });
  assert.throws(() => server.claim(model('s', 50), at('r1')), { code: 'HOST_CONFLICT' });
  // The account breaks between the question and the charge.
  const broken = opened(), governor = new MemoryGovernor(100, undefined, broken); broken.fits = () => true; broken.claim = () => { throw new Error('locked'); };
  await assert.rejects(governor.acquire(a, synthetic(a)), /locked/); assert.equal(governor.residentBytes(), 0);
});

test('a runtime with a second call in it is not forgotten', async () => {
  const host = opened(), governor = new MemoryGovernor(100, undefined, host), a = model('a', 40, { parallel: 2 }), x = synthetic(a);
  const [one, two] = [await governor.acquire(a, x) as () => void, await governor.acquire(a, x) as () => void];
  one(); governor.drop('a'); assert.deepEqual([host.usedBytes(), governor.residentBytes()], [40, 40]);
  two(); governor.drop('a'); assert.deepEqual([host.usedBytes(), governor.residentBytes()], [0, 0]);
});

test('a cancelled call does not end the runtime under the call of somebody else', async () => {
  /** Ending it loses every answer that is still under way, as a real process does. */
  class Process_ extends SyntheticModel {
    waiting: { answer: () => void; lose: (e: Error) => void }[] = [];
    override async chat(...a: Parameters<SyntheticModel['chat']>) { await new Promise<void>((answer, lose) => { this.waiting.push({ answer, lose }); }); return super.chat(...a); }
    override close(): Promise<void> { for (const w of this.waiting) w.lose(new AxalError('ADAPTER_UNAVAILABLE', 'gone')); return super.close(); }
  }
  const host = opened(), a = model('a', 40, { parallel: 2 }), x = new Process_(a, () => 'ok'), g = on(host, a, x), stop = new AbortController();
  const given = g.gw.run(g.request(), stop.signal), kept = g.gw.run(g.request()); await settle();
  stop.abort(); assert.equal(code(await given), 'CANCELLED'); await settle();
  assert.equal(x.closed, 0);
  x.waiting[1]!.answer(); assert.equal(code(await kept), 'completed'); await settle();
  assert.deepEqual([x.closed, host.usedBytes()], [1, 0], 'after the last answer it ends, because the given-up call may still run');
  assert.equal(code(await (async () => { const r = g.gw.run(g.request()); await settle(); x.waiting.at(-1)!.answer(); return r; })()), 'completed', 'it starts again for the next call');
  assert.deepEqual([x.closed, host.usedBytes()], [1, 40]);

  // The same between two gateways that share the runtime.
  const both = opened(), y = new Process_(a, () => 'ok'), h = on(both, a, y), k = on(both, a, y), end = new AbortController();
  const first = h.gw.run(h.request(), end.signal), second = k.gw.run(k.request()); await settle();
  end.abort(); await first; await settle(); y.waiting[1]!.answer();
  assert.deepEqual([code(await second), y.closed, both.usedBytes()], ['completed', 0, 40]);
});

test('while a runtime ends, no new call goes into it', async () => {
  const governor = new MemoryGovernor(100), a = model('a', 40, { parallel: 2 }), x = synthetic(a);
  let ended!: () => void; x.close = () => new Promise((r) => { ended = r; });
  const call = await governor.acquire(a, x) as () => void; const ending = governor.abandon(call);
  assert.equal(await governor.acquire(a, x), 'MODEL_BUSY'); ended(); await ending;
  assert.equal(governor.residentBytes(), 40, 'its call has not come back');
  const next = await governor.acquire(a, x) as () => void; assert.equal(typeof next, 'function'); call(); assert.equal(governor.residentBytes(), 40, 'it was started again');
  next(); assert.equal(governor.residentBytes(), 40); await governor.abandon(next); assert.equal(governor.residentBytes(), 40, 'a call that came back cannot be given up');
});

test('a given-up call that comes back late, during the end or never', async () => {
  const a = model('a', 40, { parallel: 2 });
  const two = async (x: SyntheticModel) => { const governor = new MemoryGovernor(100); return { governor, given: await governor.acquire(a, x) as () => void, kept: await governor.acquire(a, x) as () => void }; };
  const x = synthetic(a), back = await two(x);
  await back.governor.abandon(back.given); back.given(); await settle(); assert.equal(x.closed, 0, 'the other call is still in it');
  back.kept(); await settle(); assert.deepEqual([x.closed, back.governor.residentBytes()], [0, 40], 'both came back, so it is only idle');

  const y = synthetic(a), during = new MemoryGovernor(100), call = await during.acquire(a, y) as () => void; y.close = async () => { call(); };
  await during.abandon(call); assert.equal(during.residentBytes(), 0);

  const z = synthetic(a), never = await two(z); never.kept(); await never.governor.abandon(never.given); assert.equal(z.closed, 1);
  (await never.governor.acquire(a, z) as () => void)(); await settle(); assert.equal(z.closed, 1, 'the new runtime has no given-up call in it');

  const s = synthetic(a, { managed: false }), server = new MemoryGovernor(100); await server.abandon(await server.acquire(a, s) as () => void);
  assert.deepEqual([s.closed, server.residentBytes()], [0, 40], 'a runtime of the operator is not ended');
});

test('a call that its budget refuses leaves no charge for a model that never started', async () => {
  const host = opened(), a = model('a', 60), x = synthetic(a), g = on(host, a, x);
  const poor = { ...g.request(), taskId: 'task_without_budget' };
  assert.notEqual(code(await g.gw.run(poor)), 'completed'); assert.deepEqual([x.calls, host.usedBytes()], [0, 0]);
  assert.equal(code(await g.gw.run(g.request())), 'completed'); const closed = x.closed;
  assert.notEqual(code(await g.gw.run({ ...poor, idempotencyKey: 'other:key:attempt-1' })), 'completed');
  assert.deepEqual([x.closed, host.usedBytes()], [closed, 60], 'a model that is loaded stays');
});

test('a call that was refused before the runtime does not make its model count as loaded', async () => {
  let free = 1000, allowed = false, at = 0, down = false; const a = entry('a'), x = new SyntheticModel(a, () => (down ? { fail: 'ADAPTER_UNAVAILABLE' } : 'ok'));
  const g = gateway({ models: [{ entry: a, adapter: x }], options: { freeBytes: () => free, monotonicMs: () => at, health: { failures: 1, pauseMs: 100 } }, authorizer: { authorize: () => ({ allowed: true, reason: 'fixture', humanReviewed: false, stillValid: () => allowed }) } });
  assert.equal(code(await g.gw.run(g.request())), 'NOT_AUTHORIZED'); allowed = true; free = 0;
  assert.deepEqual([code(await g.gw.run(g.request({ idempotencyKey: 'again:key:attempt-1' }))), x.calls], ['INSUFFICIENT_MEMORY', 0]);
  // Nor does it use up the one try that a broken runtime gets after a pause.
  free = 1000; down = true; assert.equal(code(await g.gw.run(g.request())), 'ADAPTER_UNAVAILABLE'); at = 200; down = false;
  allowed = false; assert.equal(code(await g.gw.run(g.request())), 'NOT_AUTHORIZED'); allowed = true; assert.equal(code(await g.gw.run(g.request())), 'completed');
});

test('an unused place beside a call that runs', async () => {
  const a = model('a', 40, { parallel: 2 }), x = synthetic(a), governor = new MemoryGovernor(100);
  const runs = await governor.acquire(a, x) as () => void; await governor.unused(await governor.acquire(a, x) as () => void);
  assert.deepEqual([x.closed, governor.residentBytes()], [0, 40]); runs(); assert.equal(governor.residentBytes(), 40);
  // Neither of two calls reached the runtime.
  const both = new MemoryGovernor(100), one = await both.acquire(a, x) as () => void, two = await both.acquire(a, x) as () => void;
  await both.unused(one); assert.equal(both.residentBytes(), 40); await both.unused(two); assert.equal(both.residentBytes(), 0);
  // It cannot be shown that nothing runs, so it stays charged.
  const stuck = new MemoryGovernor(100); x.close = async () => { throw new Error('no'); };
  await stuck.unused(await stuck.acquire(a, x) as () => void); assert.equal(stuck.residentBytes(), 40);
});

test('a release counts once', () => {
  const host = opened(); const a = model('a', 40), x = synthetic(a);
  const t = held(host.claim(a, x)), u = held(host.claim(a, x));
  t.release(); t.release(); assert.equal(host.usedBytes(), 40); u.release(); assert.equal(host.usedBytes(), 0);
  const v = held(host.claim(a, x)); t.release(); u.release(); assert.equal(host.usedBytes(), 40, 'an old ticket does not end a new charge'); v.release();
  assert.deepEqual(host.residents(), []);
});

test('models of the operator are charged before anybody asks them', () => {
  const host = opened(); const s = model('s', 60), x = synthetic(s, { managed: false, residence: 'r1' });
  host.declare(s, x); host.declare(s, x);
  assert.deepEqual(host.residents().map((r) => [r.kind, r.owner, r.bytes]), [['external', 'none', 60]]);
  assert.equal(host.claim(model('b', 60), synthetic(model('b', 60))), 'INSUFFICIENT_MEMORY');
  held(host.claim(s, synthetic(s, { managed: false, residence: 'r1' })));
  assert.equal(host.usedBytes(), 60);
  assert.throws(() => host.declare(model('t', 60), synthetic(model('t', 60), { managed: false, residence: 'r2' })), { code: 'INSUFFICIENT_MEMORY' });
  assert.throws(() => host.declare(s, synthetic(s)), { code: 'CONFIG_INVALID' });
});

test('nobody opens the account with another name or capacity, and time frees nothing', () => {
  const path = file(); const clock = new ManualClock(T1);
  const host = opened(path, {}, { clock }); held(host.claim(model('a', 60), synthetic(model('a', 60))));
  for (const over of [{ capacityBytes: 200 }, { hostId: 'other-host' }]) assert.throws(() => opened(path, {}, over), { code: 'HOST_CONFLICT' });
  for (const over of [{ capacityBytes: 0 }, { hostId: '' }]) assert.throws(() => opened(':memory:', {}, over), { code: 'CONFIG_INVALID' });
  clock.advance(365 * 86_400_000);
  const later = opened(path, { pid: 11, started: (p) => (p === 10 ? 'x' : 'y') }, { clock });
  assert.deepEqual([later.usedBytes(), later.residents()[0]!.owner], [60, 'running']);
  assert.equal(later.claim(model('b', 60), synthetic(model('b', 60))), 'INSUFFICIENT_MEMORY');
});

test('a killed owner leaves its charge until a person confirms the end, or the computer restarts', () => {
  const path = file(); held(opened(path).claim(model('a', 60), synthetic(model('a', 60))));
  const look = (m: Partial<Machine>) => opened(path, { ...real, pid: 99, ...m }).residents().map((r) => r.owner);
  const real = thisMachine();
  assert.deepEqual(look({}), ['running']);
  assert.deepEqual(look({ alive: () => false }), ['gone']);
  assert.deepEqual(look({ started: () => 'another start' }), ['gone'], 'the number was given to a new process');
  for (const m of [{ alive: () => null }, { started: () => null }, { space: 'another container' }]) assert.deepEqual(look(m), ['unknown']);
  const after_ = opened(path, { ...real, pid: 99, alive: () => false });
  assert.equal(after_.claim(model('b', 60), synthetic(model('b', 60))), 'INSUFFICIENT_MEMORY', 'its runtime may still be there');
  const id = after_.residents()[0]!.id;
  assert.throws(() => opened(path, { ...real, pid: 99 }).recover(id, 'human:owner'), { code: 'MODEL_BUSY' });
  assert.throws(() => after_.recover(id, 'agent:helper'), { code: 'NOT_AUTHORIZED' });
  assert.throws(() => after_.recover(id + 1, 'human:owner'), { code: 'NOT_FOUND' });
  assert.deepEqual([after_.recover(id, 'human:owner').recoveredBy, after_.usedBytes()], ['human:owner', 0]);
  const s = model('s', 30); held(after_.claim(model('b', 60), synthetic(model('b', 60)))); after_.declare(s, synthetic(s, { managed: false, residence: 'r1' }));
  const restarted = opened(path, { boot: 'b2' });
  assert.deepEqual(restarted.residents().map((r) => r.modelId), ['s'], 'a server of the operator may have started again by itself');
  assert.throws(() => after_.claim(model('c', 1), synthetic(model('c', 1))), { code: 'HOST_CONFLICT' }, 'somebody removed the charge of a program that still runs');
});

test('a measurement gets the whole computer or nothing', async () => {
  const host = opened(); const a = model('a', 60), x = synthetic(a);
  const g = on(host, a, synthetic(a));
  await onWholeMachine(host, 'bench', [x], async () => {
    assert.equal(host.usedBytes(), 100);
    assert.equal(code(await g.gw.run(g.request())), 'INSUFFICIENT_MEMORY');
    assert.equal(host.whole('second', [synthetic(a, { managed: false, residence: 'null' })]), 'INSUFFICIENT_MEMORY');
  });
  assert.deepEqual([host.usedBytes(), x.closed], [0, 1]);
  await assert.rejects(onWholeMachine(host, 'bench', [x], async () => { throw new Error('failed'); }), /failed/); assert.equal(host.usedBytes(), 0);
  await g.gw.run(g.request());
  await assert.rejects(onWholeMachine(host, 'bench', [x], async () => assert.fail('it must not start')), { code: 'MODEL_BUSY' });
  await g.gw.unloadIdle();
  // Its own server of the operator may be there, and no other.
  const s = model('s', 30), server = synthetic(s, { managed: false, residence: 'r1' }); host.declare(s, server);
  await assert.rejects(onWholeMachine(host, 'bench', [x], async () => 1), { code: 'MODEL_BUSY' });
  assert.equal(await onWholeMachine(host, 'bench', [x, server], async () => {
    assert.equal(host.claim(s, synthetic(s, { managed: false, residence: 'r1' })), 'INSUFFICIENT_MEMORY');
    return host.usedBytes();
  }), 100);
  const stuck = new Gated(a, () => 'ok'); stuck.stuck = true;
  await assert.rejects(onWholeMachine(host, 'bench', [stuck, server], async () => 1), { code: 'RUNTIME_NOT_ENDED' });
  assert.equal(host.usedBytes(), 100, 'its runtime did not end');
});

test('several programs at once never pass the capacity, and a killed one stays charged', async () => {
  const path = file(); opened(path);
  const start = async (id: string, bytes: number, times: number) => {
    const c = fork(fileURLToPath(new URL('./host-memory.worker.ts', import.meta.url)), [path, id, String(bytes), String(times)], { execArgv: ['--disable-warning=ExperimentalWarning'] }); children.push(c);
    await once(c, 'message'); return c;
  };
  const ask = async (c: ChildProcess): Promise<string[]> => { const answer = once(c, 'message'); c.send('go'); return (await answer)[0] as string[]; };
  const race = await Promise.all(Array.from({ length: 4 }, (_, i) => start(`busy-${i}`, 60, 25)));
  const said = (await Promise.all(race.map(ask))).flat();
  assert.deepEqual([said.length, said.includes('OVER'), said.includes('claimed')], [100, false, true]);
  assert.equal(opened(path).usedBytes(), 0, 'every charge was given back');
  const pair = await Promise.all([start('p', 60, 1), start('q', 60, 1)]);
  assert.deepEqual((await Promise.all(pair.map(ask))).flat().sort(), ['INSUFFICIENT_MEMORY', 'claimed']);
  assert.deepEqual(opened(path).residents().map((r) => r.owner), ['running']);
  for (const c of [...race, ...pair]) { const gone = once(c, 'exit'); c.kill('SIGKILL'); await gone; }
  const h = opened(path);
  assert.deepEqual(h.residents().map((r) => [r.owner, r.bytes]), [['gone', 60]]);
  assert.equal(h.claim(model('z', 60), synthetic(model('z', 60))), 'INSUFFICIENT_MEMORY');
  h.recover(h.residents()[0]!.id, 'human:owner');
  held(h.claim(model('z', 60), synthetic(model('z', 60))));
});

/** A runtime that ends when the test says so. */
class Slow extends SyntheticModel {
  end!: () => void; fail!: (e: Error) => void; asked = 0;
  override close(): Promise<void> { this.asked += 1; return new Promise<void>((done, broke) => { this.end = done; this.fail = broke; }); }
}
const inTime = async <T>(work: Promise<T>): Promise<T> => { let t: NodeJS.Timeout | undefined; try { return await Promise.race([work, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error('it hangs')), 3000); })]); } finally { clearTimeout(t); } };

test('a model that does not end holds up nobody longer than the limit, and stays charged', async () => {
  const host = opened(), a = model('a', 60), b = model('b', 60), x = new Slow(a, () => 'ok'), y = synthetic(b);
  const g = gateway({ models: [{ entry: a, adapter: x, qualify: { acceptedPpm: 900_000 } }, { entry: b, adapter: y }], options: { host } });
  const forB = (over: object = {}) => g.request({ exclude: ['a'], ...over });
  assert.equal(code(await g.gw.run(g.request())), 'completed');
  const late = await inTime(g.gw.run(forB({ wallMs: 100 }))); assert.deepEqual([code(late), late.status, late.reservationId], ['TIMEOUT', 'refused', null]);
  const stop = new AbortController(), left = g.gw.run(forB(), stop.signal); await settle(); stop.abort(); assert.notEqual(code(await inTime(left)), 'completed');
  assert.deepEqual([y.calls, host.residents().map((r) => r.modelId), x.asked], [0, ['a'], 1], 'nothing started beside it, and it is asked once');
  assert.equal(code(await g.gw.run(g.request())), 'MODEL_BUSY', 'no call goes into a model that is ending');
  // It ends at last, although nobody waits.
  x.end(); await settle(); assert.equal(host.usedBytes(), 0); assert.equal(code(await g.gw.run(forB())), 'completed');
});

test('a model that says late that it did not end can be used again, and stays charged', async () => {
  const a = model('a', 60), b = model('b', 60), x = new Slow(a, () => 'ok'), host = opened(), governor = new MemoryGovernor(100, undefined, host), stop = new AbortController();
  (await governor.acquire(a, x) as () => void)(); const waiting = governor.acquire(b, synthetic(b), stop.signal); await settle(); stop.abort(); assert.equal(await waiting, 'INSUFFICIENT_MEMORY');
  assert.equal(await governor.acquire(a, x), 'MODEL_BUSY'); x.fail(new Error('still there')); await settle();
  assert.deepEqual([host.usedBytes(), governor.residentBytes()], [60, 60]); assert.equal(typeof await governor.acquire(a, x), 'function');
});

test('of two models that have to end, the second is left alone when nobody waits any more', async () => {
  const a = model('a', 30), c = model('c', 30), x = new Slow(a, () => 'ok'), z = synthetic(c), host = opened(), governor = new MemoryGovernor(100, undefined, host), stop = new AbortController();
  for (const [m, y] of [[a, x], [c, z]] as const) (await governor.acquire(m, y) as () => void)();
  const waiting = governor.acquire(model('b', 90), synthetic(model('b', 90)), stop.signal); await settle(); stop.abort(); assert.equal(await waiting, 'INSUFFICIENT_MEMORY');
  assert.equal(z.closed, 0); assert.equal(typeof await governor.acquire(c, z), 'function'); x.end(); await settle(); assert.deepEqual([host.usedBytes(), governor.residentBytes()], [30, 30]);
});

test('a call that reached its limit is answered and settled once, also when its runtime does not end', async () => {
  const a = model('a', 60), x = new Slow(a, () => 'ok'), host = opened(); x.chat = () => new Promise(() => {});
  const g = on(host, a, x), r = await inTime(g.gw.run(g.request({ wallMs: 100 }))); assert.deepEqual([code(r), r.status], ['TIMEOUT', 'failed']);
  assert.deepEqual([g.ledger.attempts().map((r) => r.billedMicros !== null), host.usedBytes()], [[true], 60]);
  assert.equal(code(await g.gw.run(g.request())), 'MODEL_BUSY');
});

test('one model that hangs does not keep the others in memory at the end', async () => {
  const a = model('a', 30), c = model('c', 30), x = new Slow(a, () => 'ok'), z = synthetic(c), host = opened(), governor = new MemoryGovernor(100, undefined, host);
  for (const [m, y] of [[a, x], [c, z]] as const) (await governor.acquire(m, y) as () => void)();
  assert.deepEqual(await inTime(governor.unloadIdle(AbortSignal.timeout(50))), ['a']); assert.deepEqual(host.residents().map((r) => r.modelId), ['a']);
  x.end(); await settle(); assert.equal(host.usedBytes(), 0);
});

test('a charge that the file could not take back can still be ended', async () => {
  for (const broken of ['INSERT INTO resident', 'COMMIT'] as const) {
    const clock = new ManualClock(T1), db = openDatabase(':memory:', { clock }), host = new HostMemory(db, { hostId: 'test-host', capacityBytes: 100, clock }), governor = new MemoryGovernor(100, undefined, host);
    const a = model('a', 60), b = model('b', 60), x = synthetic(a), y = synthetic(b); (await governor.acquire(a, x) as () => void)();
    const { get, transaction } = db; let once = true; const busy = (): never => { once = false; throw new AxalError('STORAGE_BUSY', 'the file is locked'); };
    if (broken === 'COMMIT') db.transaction = (work) => transaction(() => { const r = work(); return once ? busy() : r; }); else db.get = (sql, p) => (once && sql.startsWith(broken) ? busy() : get(sql, p));
    await assert.rejects(governor.acquire(b, y), { code: 'STORAGE_BUSY' });
    assert.deepEqual([host.usedBytes(), governor.residentBytes()], [0, 0], 'a has ended, and b did not start');
    assert.equal(typeof await governor.acquire(b, y), 'function', broken); assert.deepEqual(host.residents().map((r) => r.modelId), ['b']);
  }
});

test('a model that two gateways used is ended by the last one that lets go', async () => {
  const host = opened(), e = model('a', 60), adapter = synthetic(e), [one, two] = [new MemoryGovernor(100, undefined, host), new MemoryGovernor(100, undefined, host)];
  const [r1, r2] = [await one.acquire(e, adapter), await two.acquire(e, adapter)]; assert.ok(typeof r1 === 'function' && typeof r2 === 'function'); r1();
  assert.deepEqual([await one.unloadIdle(), adapter.closed, host.usedBytes()], [[], 0, 60], 'the other one still uses it'); r2();
  assert.deepEqual([await two.unloadIdle(), adapter.closed, host.usedBytes()], [[], 1, 0]);
});

test('in any order of calls, the charge covers what is loaded, and nothing is left at the end', async () => {
  for (let seed = 1; seed <= 60; seed++) {
    let s = seed; const pick = (n: number): number => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor(s / 65536) % n; };
    const host = opened(), late: (() => void)[] = [], loaded = new Map<object, number>(), waits: Promise<unknown>[] = [], calls: { release: (used?: boolean) => void; at: number }[] = [];
    // A runtime ends at once, ends late, or says that it did not end.
    const runtime = (e: ModelEntry): ModelAdapter => { const a: SyntheticModel = Object.assign(synthetic(e), { close: () => { const how = pick(4); if (how === 0) return Promise.reject(new Error('still there')); if (how === 1) return new Promise<void>((ok) => late.push(() => { loaded.delete(a); ok(); })); loaded.delete(a); return Promise.resolve(); } }); return a; };
    const entries = [60, 40, 30, 30, 20].map((n, i) => model(`m${i}`, n, { parallel: 2 })), both = runtime(entries[0]!);
    const sides = [0, 1].map(() => ({ g: new MemoryGovernor(100, undefined, host), adapters: entries.map((e, i) => (i === 0 ? both : runtime(e))) }));
    const covered = (): void => { const now = [...loaded.values()].reduce((a, b) => a + b, 0); assert.ok(now <= host.usedBytes() && host.usedBytes() <= 100, `seed ${seed}: ${now} loaded, ${host.usedBytes()} charged`); };
    for (let k = 0; k < 60; k++) {
      const at = pick(2), i = pick(5), what = pick(10), stop = new AbortController(), side = sides[at]!;
      if (what < 5) { if (pick(2)) setImmediate(() => stop.abort()); waits.push(side.g.acquire(entries[i]!, side.adapters[i]!, stop.signal).then((r) => { if (typeof r === 'function') { loaded.set(side.adapters[i]!, entries[i]!.memory.peakBytes); calls.push({ release: r, at }); } covered(); })); }
      else if (what < 8 && calls.length) { const c = calls.splice(pick(calls.length), 1)[0]!; if (pick(4) === 0) { void sides[c.at]!.g.abandon(c.release); late.push(() => c.release()); } else c.release(); }
      else if (what === 8) { setImmediate(() => stop.abort()); waits.push(side.g.unloadIdle(stop.signal)); }
      else late.splice(pick(Math.max(1, late.length)), 1)[0]?.();
      if (pick(3) === 0) await settle(); covered();
    }
    for (let round = 0; round < 80 && host.usedBytes() + late.length + calls.length > 0; round++) { for (const c of calls.splice(0)) c.release(); for (const f of late.splice(0)) f(); await settle(); const ends = sides.map((x) => x.g.unloadIdle()); await settle(); for (const f of late.splice(0)) f(); await Promise.all(ends); }
    await Promise.all(waits); assert.deepEqual([host.usedBytes(), sides.map((x) => x.g.residentBytes())], [0, [0, 0]], `seed ${seed}`);
  }
});
