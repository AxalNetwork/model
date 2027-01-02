import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AxalError, digestOf } from '#shared';
import { loadTiers, type Host } from '../../hardware/plan.ts';
import { main } from '../mixed-run.ts';
import { ASSUMED, compare, KINDS, makeTrace, QUEUE_LIMITS, RESERVE_LIMITS, simulate, table, VirtualTime, type Item, type MixedOptions, type MixedReport, type Trace } from '../mixed.ts';
import { MixedQueue, ReserveQueue, type QueueLimits, type ReserveLimits, type Started, type Waiting } from '../mixed-queue.ts';

const host = (id: string): Host => loadTiers().hosts.find((h) => h.id === id)!;
const MIN = 60_000, queue = { name: 'queue', limits: QUEUE_LIMITS } as const, immediate = { name: 'immediate' } as const;
const item = (over: Partial<Item> & Pick<Item, 'id' | 'kind'>): Item => ({ caller: 0, atMs: 0, serviceMs: 5000, deadlineMs: 600_000, right: true, cancelAfterMs: null, fails: false, ...over });
const traceOf = (...items: Item[]): Trace => ({ seed: 'by hand', callers: Math.max(...items.map((i) => i.caller)) + 1, durationMs: 10 * MIN, items, digest: digestOf(items) });
const run = (trace: Trace, over: Partial<MixedOptions> = {}): Promise<MixedReport> => simulate({ host: host('m5-pro-64'), build: false, trace, policy: queue, ...over });
/** Every request, reservation and byte is accounted for, whatever happened. */
const sound = (r: MixedReport, trace: Trace): void => {
  assert.equal(r.origin, 'simulated');
  assert.deepEqual(r.outcomes.map((o) => o.id), trace.items.map((i) => i.id).sort());
  assert.equal(Object.values(r.codes).reduce((a, b) => a + b, 0), r.planned);
  assert.deepEqual([r.ledger.open, r.ledger.settledTwice, r.leakedBytes, r.lostCalls], [0, 0, 0, 0]);
  assert.ok(r.peakResidentBytes <= r.capacityBytes); assert.ok(r.longestQueue <= QUEUE_LIMITS.maxWaiting);
};
const ends = (r: MixedReport): Record<string, string> => Object.fromEntries(r.outcomes.map((o) => [o.id, o.code ?? o.end]));

for (const callers of [1, 2, 4, 8]) test(`the same work for ${callers} callers, admitted in all three ways, with and without a build`, async () => {
  const trace = makeTrace('test', callers, 10 * MIN);
  for (const build of [false, true]) {
    const c = await compare(host('m5-pro-64'), build, trace);
    for (const r of [c.immediate, c.queue, c.reserve]) { sound(r, trace); assert.deepEqual([r.traceDigest, r.callers, r.build], [trace.digest, callers, build]); }
    assert.equal(c.immediate.longestQueue, 0); assert.ok(c.immediate.outcomes.every((o) => o.waitedMs === 0));
    assert.equal(c.queue.accepted - c.immediate.accepted, c.onlyQueue - c.onlyImmediate);
    assert.ok((c.queue.codes['MODEL_BUSY'] ?? 0) === 0, 'a queue waits instead');
  }
});

test('a better total does not hide work that got worse', async () => {
  // Long work and short work need the same memory. The queue keeps the place for the long one, so the short one comes too late.
  const t = traceOf(...[0, 1, 2].map((i) => item({ id: `long${i}`, kind: 'reasoning', caller: i, atMs: i, serviceMs: 100_000 })), item({ id: 'short', kind: 'interactive', caller: 3, atMs: 160_000, serviceMs: 4000, deadlineMs: 190_000 }));
  const c = await compare(host('m5-pro-64'), true, t); assert.ok(c.queue.accepted > c.immediate.accepted); assert.deepEqual(c.worseKinds, ['interactive'], JSON.stringify([ends(c.immediate), ends(c.queue)]));
});

test('the same seed gives the same trace and the same report', async () => {
  const a = makeTrace('x', 2, 5 * MIN); assert.equal(a.digest, makeTrace('x', 2, 5 * MIN).digest); assert.notEqual(a.digest, makeTrace('y', 2, 5 * MIN).digest);
  assert.equal((await run(a)).digest, (await run(a)).digest);
  assert.deepEqual(makeTrace('x', 4, 5 * MIN).items.filter((i) => i.caller < 2), a.items, 'more callers add work and change none');
});

test('a build takes memory away, and 20 % stay free in any case', async () => {
  const t = traceOf(item({ id: 'a', kind: 'interactive' })), free = await run(t), busy = await run(t, { build: true });
  assert.ok(busy.capacityBytes < free.capacityBytes); assert.ok(free.capacityBytes < 64 * 2 ** 30 * 0.8);
  assert.ok(busy.outcomes[0]!.totalMs > free.outcomes[0]!.totalMs, 'and it makes the call slower');
  await assert.rejects(run(t, { host: host('existing-mac') }), { code: 'MEMORY_UNKNOWN' });
  await assert.rejects(run(t, { host: host('linux-test-32') }), { code: 'MEMORY_UNKNOWN' });
});

test('work that did not end well stays in the count', async () => {
  const t = traceOf(item({ id: 'good', kind: 'embedding' }), item({ id: 'wrong', kind: 'embedding', right: false }), item({ id: 'broken', kind: 'ranking', fails: true }), item({ id: 'stopped', kind: 'interactive', cancelAfterMs: 6000 }), item({ id: 'late', kind: 'reasoning', serviceMs: 90_000, deadlineMs: 30_000 }));
  const r = await run(t); sound(r, t);
  assert.deepEqual([r.planned, r.accepted], [5, 1]);
  assert.deepEqual(ends(r), { good: 'answered', wrong: 'answered', broken: 'ADAPTER_UNAVAILABLE', stopped: 'CANCELLED', late: 'TOO_LATE' });
  const over = traceOf(item({ id: 'slow', kind: 'interactive', serviceMs: 20_000, deadlineMs: 12_000 }));
  for (const policy of [immediate, queue]) { const s = await run(over, { policy }); sound(s, over); assert.deepEqual([ends(s)['slow'], s.outcomes[0]!.end], ['LATE', 'cancelled'], 'nobody waits after the deadline'); assert.ok(s.outcomes[0]!.totalMs < 15_000); }
  assert.equal(r.microsPerAccepted, r.billedMicros, 'the one good answer carries the cost of all');
  const stopped = r.outcomes.find((o) => o.id === 'stopped')!; assert.ok(stopped.cancelMs !== null && stopped.cancelMs < 2000);
  const none = await run(traceOf(item({ id: 'x', kind: 'ranking', fails: true }))); assert.equal(none.microsPerAccepted, null, 'no accepted work has no price, and not the price zero');
  assert.equal(r.cancelMs.p50, null, 'one value makes no percentile');
});

test('the first text counts the wait and the loading', async () => {
  const [o] = (await run(traceOf(item({ id: 'a', kind: 'interactive' })))).outcomes;
  assert.deepEqual([o!.firstTokenMs, o!.totalMs], [5000 + 800, 5000 + 5000]);
});

test('unreadable memory and a machine that swaps admit no model that has to be loaded', async () => {
  const t = traceOf(item({ id: 'big', kind: 'interactive', deadlineMs: 60_000 }), item({ id: 'small', kind: 'embedding' }));
  for (const policy of [immediate, queue]) {
    const r = await run(t, { policy, freeBytes: () => null }); sound(r, t);
    assert.deepEqual(ends(r), { big: policy.name === 'queue' ? 'TOO_LATE' : 'INSUFFICIENT_MEMORY', small: 'answered' }); assert.equal(r.loads, 0);
  }
  const later = traceOf(item({ id: 'big', kind: 'interactive' }), item({ id: 'small', kind: 'embedding', atMs: 60_000 }));
  assert.equal(ends(await run(later, { freeBytes: (now) => (now < 30_000 ? null : 40e9) }))['big'], 'answered', 'the queue tries again after the warning ended');
});

test('a model that does not unload keeps its memory, and nothing starts in its place', async () => {
  const t = traceOf(item({ id: 'first', kind: 'reasoning', serviceMs: 60_000 }), item({ id: 'next', kind: 'interactive', atMs: 100_000, deadlineMs: 160_000 }));
  const free = await run(t, { build: true }), stuck = await run(t, { build: true, stuckUnload: true });
  for (const r of [free, stuck]) sound(r, t);
  assert.deepEqual([ends(free)['next'], ends(stuck)['next']], ['answered', 'TOO_LATE']); assert.deepEqual([stuck.evictions, stuck.leftResident], [0, 33e9]);
});

test('delayed work gets no old permission, no other model and no money that is gone', async () => {
  const busy = (n: number) => traceOf(...Array.from({ length: n }, (_, i) => item({ id: `w${i}`, kind: 'reasoning', serviceMs: 60_000 })));
  const expired = await run(busy(2), { permittedUntilMs: 70_000 }); sound(expired, busy(2));
  assert.deepEqual([expired.outcomes[0]!.end, expired.outcomes[1]!.end], ['failed', 'refused'], 'the answer under way is dropped, and the waiting work never starts'); assert.notEqual(ends(expired)['w1'], 'TOO_LATE'); assert.equal(expired.ledger.attempts, 1);
  const chats = traceOf(...[0, 1, 2].map((i) => item({ id: `w${i}`, kind: 'interactive', serviceMs: 20_000 })));
  const replaced = await run(chats, { replacedAtMs: 10_000 }); sound(replaced, chats);
  assert.deepEqual(ends(replaced), { w0: 'answered', w1: 'answered', w2: 'PIN_CHANGED' });
  const poor = await run(busy(1), { maxCostMicros: 1 }); sound(poor, busy(1)); assert.equal(poor.accepted, 0); assert.equal(poor.ledger.attempts, 0);
});

test('time passes only when nothing is left to do now', async () => {
  const time = new VirtualTime(1000), seen: string[] = [];
  time.at(20, () => seen.push(`b${time.now()}`)); time.at(10, () => { seen.push(`a${time.now()}`); time.at(5, () => seen.push(`past${time.now()}`)); }); time.at(20, () => seen.push('c'));
  await time.run(() => {}); assert.deepEqual(seen, ['a10', 'past10', 'b20', 'c']); assert.equal(time.nowMs(), 1020);
  const stopped = new AbortController(); stopped.abort(); await assert.rejects(time.sleep(1, stopped.signal), { code: 'CANCELLED' });
});

/** A machine with one place, and a queue in front of it. */
const line = (limits: Partial<QueueLimits> = {}, places = 1) => {
  const time = new VirtualTime(0), q = new MixedQueue<Started>({ maxWaiting: 10, maxPerTask: 10, patienceMs: 1e9, ...limits }, time.now, time.at), order: string[] = [], result: Record<string, string> = {};
  let used = 0;
  const put = (id: string, taskId: string, ms: number, over: Partial<Waiting<Started>> & { size?: number } = {}): void => {
    const size = over.size ?? 1;
    void q.submit({ id, taskId, deadlineMs: 1e6, expectedMs: 1, needsRoom: true, pin: () => 'p', signal: new AbortController().signal, start: async () => {
      if (used + size > places) return { status: 'refused', code: 'INSUFFICIENT_MEMORY', retryable: true };
      used += size; order.push(id); await time.sleep(ms); used -= size; return { status: 'completed' };
    }, ...over }).then((r) => { result[id] = r.by === 'queue' ? `${r.code}@${time.now()}` : r.result.status; });
  };
  return { time, q, order, result, put, run: () => time.run(() => {}) };
};

test('the task that got least goes first, then the earliest deadline', async () => {
  const l = line(); for (const n of [1, 2, 3, 4]) l.put(`long${n}`, 'long', 100); l.put('other', 'other', 10); l.put('urgent', 'other', 10, { deadlineMs: 500 });
  await l.run(); assert.deepEqual(l.order, ['urgent', 'long1', 'other', 'long2', 'long3', 'long4']);
});

test('small work cannot keep big work out forever', async () => {
  const flood = async (patienceMs: number): Promise<number> => {
    const l = line({ patienceMs, maxWaiting: 100, maxPerTask: 100 }, 2);
    for (let i = 0; i < 40; i++) l.time.at(i * 5, () => l.put(`s${i}`, `t${i}`, 10)); l.time.at(7, () => l.put('big', 'big', 10, { size: 2 }));
    await l.run(); assert.equal(l.order.length, 41); return l.order.indexOf('big');
  };
  assert.equal(await flood(1e9), 40, 'without patience it comes last'); assert.ok(await flood(30) < 12);
});

test('while big work waits for memory, a running server and a busy model go on', async () => {
  const l = line({ patienceMs: 30 }, 2); l.put('hold', 'x', 100); l.put('big', 'big', 10, { size: 2 }); l.time.at(40, () => l.put('server', 'y', 1, { needsRoom: false })); l.time.at(41, () => l.put('model', 'z', 1));
  await l.run(); assert.deepEqual(l.order, ['hold', 'server', 'big', 'model']);
  const busy = line({ patienceMs: 30 }, 2), free = { at: 200 };
  busy.put('waits', 'x', 1, { start: async () => { if (busy.time.now() < free.at) return { status: 'refused', code: 'MODEL_BUSY', retryable: true }; busy.order.push('waits'); return { status: 'completed' }; } });
  busy.time.at(50, () => busy.put('other', 'y', 1)); busy.time.at(200, () => busy.q.wake());
  await busy.run(); assert.deepEqual(busy.order, ['other', 'waits'], 'a busy model blocks only its own work');
});

test('work that is cancelled while the gateway refuses it does not stay', async () => {
  const l = line(), stop = new AbortController();
  l.put('a', 'x', 1, { signal: stop.signal, start: async () => { stop.abort(); return { status: 'refused', code: 'MODEL_BUSY', retryable: true }; } });
  await l.run(); assert.equal(l.result['a'], 'refused');
});

test('the queue is short, tells early and lets go', async () => {
  const full = line({ maxWaiting: 3, maxPerTask: 2 }); for (const [id, t] of [['a', 'x'], ['b', 'x'], ['c', 'x'], ['d', 'y'], ['e', 'z']] as const) full.put(id, t, 10);
  await full.run(); assert.deepEqual(full.result, { a: 'completed', b: 'completed', c: 'QUEUE_FULL@0', d: 'completed', e: 'QUEUE_FULL@0' }); assert.equal(full.q.longest, 3);

  const l = line(), stop = new AbortController(), before = new AbortController(); before.abort(); let pin = 'p';
  l.put('a', 'x', 1000); l.time.at(1, () => l.put('late', 'y', 1, { deadlineMs: 300, expectedMs: 100 })); l.put('gone', 'y', 1, { signal: stop.signal }); l.put('never', 'y', 1, { signal: before.signal }); l.put('other', 'y', 1, { pin: () => pin }); l.put('unknown', 'y', 1, { pin: () => null });
  l.time.at(50, () => { stop.abort(); stop.abort(); }); l.time.at(60, () => { pin = 'q'; l.q.wake(); });
  await l.run(); assert.deepEqual(l.result, { a: 'completed', late: 'TOO_LATE@201', gone: 'CANCELLED@50', never: 'CANCELLED@0', other: 'PIN_CHANGED@60', unknown: 'PIN_CHANGED@0' }); assert.deepEqual(l.order, ['a']);
});

test('an error of the gateway reaches the caller and does not block the others', async () => {
  const l = line(); const broken = assert.rejects(l.q.submit({ id: 'x', taskId: 'x', deadlineMs: 1e6, expectedMs: 1, needsRoom: true, pin: () => 'p', signal: new AbortController().signal, start: async () => { throw new AxalError('LEDGER_TAMPERED', 'x'); } }), { code: 'LEDGER_TAMPERED' });
  l.put('a', 'y', 1); await l.run(); await broken;
  const held = line(); let free = false; void held.q.submit({ id: 'x', taskId: 'x', deadlineMs: 1e6, expectedMs: 1, needsRoom: true, pin: () => 'p', signal: new AbortController().signal, start: async () => { await held.time.sleep(50); free = true; throw new Error('x'); } }).catch(() => {});
  held.put('b', 'y', 1, { start: async () => (free ? { status: 'completed' } : { status: 'refused', code: 'MODEL_BUSY', retryable: true }) }); await held.run(); assert.equal(held.result['b'], 'completed', 'the end of broken work wakes the others');
  assert.equal(l.result['a'], 'completed');
  const final = line(); final.put('no', 'x', 1, { start: async () => ({ status: 'refused', code: 'BUDGET_EXCEEDED', retryable: true }) }); await final.run(); assert.equal(final.result['no'], 'refused', 'only a lack of room is worth a wait');
});

test('the command prints simulated numbers for each kind and refuses what it does not know', async () => {
  const text = await main(['--host', 'm5-pro-64', '--minutes', '3', '--callers', '1', '--build', 'no']);
  assert.match(text, /m5-pro-64 simulation/); for (const k of KINDS) assert.ok(text.includes(k)); assert.equal(text.split('\n').length, 7); assert.match(text, /Interactive first visible text, p95/); assert.match(text, /unknown/);
  assert.equal(JSON.parse(await main(['--host', 'small-24', '--minutes', '1', '--callers', '1', '--json'])).length, 2);
  for (const bad of [[], ['--host', 'existing-mac'], ['--host', 'm5-pro-64', '--callers', '9'], ['--host', 'm5-pro-64', '--minutes', '0'], ['--host', 'm5-pro-64', '--build', 'maybe'], ['--host', 'm5-pro-64', '--build', 'yes', '--build', 'no'], ['--host'], ['--model', 'x'], ['--host', 'm5-pro-64', '--shape', 'odd'], ['--host', 'm5-pro-64', '--check-ms', '5'], ['--host', 'm5-pro-64', '--evidence', '101']]) await assert.rejects(main(bad), { code: 'CONFIG_INVALID' });
  assert.equal(table('h', []).split('\n').length, 4);
});

// The third way (#226): a reserve for the work that somebody waits for.
const reserve = { name: 'reserve', limits: RESERVE_LIMITS } as const;
const of = (r: MixedReport, id: string) => r.outcomes.find((x) => x.id === id)!;

test('with a build, the reserve keeps the answers that the queue loses, and background work goes on', async () => {
  const trace = makeTrace('test', 4, 30 * MIN), c = await compare(host('m5-pro-64'), true, trace);
  for (const r of [c.immediate, c.queue, c.reserve]) sound(r, trace);
  assert.ok(c.interactivePpm.queue! < 500_000, `the queue loses them: ${c.interactivePpm.queue}`); assert.ok(c.interactivePpm.reserve! >= 950_000, `${c.interactivePpm.reserve}`);
  assert.ok(c.reserve.backgroundFinished > c.immediate.backgroundFinished); assert.ok(c.reserve.interactiveMissed < c.queue.interactiveMissed);
  assert.equal((await compare(host('m5-pro-64'), true, trace)).reserve.digest, c.reserve.digest);
});

test('the stress trace does not change, and every arrival in it is accounted for', async () => {
  const t = makeTrace('stress-226', 4, 60 * MIN, 0, true); assert.equal(t.digest, 'sha256:5eb41b5f2b85d80b697b88e3aa49cdb216a5c97283af7049c204baf56e197269');
  const short = makeTrace('stress-226', 4, 10 * MIN, 20, true); assert.equal(short.items.filter((i) => i.kind === 'interactive' && i.atMs === 0).length, 4, 'all at the same moment');
  for (const build of [false, true]) { const r = await run(short, { policy: reserve, build }); sound(r, short); assert.ok(r.backgroundFinished > 0); assert.ok((r.codes['ADAPTER_UNAVAILABLE'] ?? 0) > 0); }
});

test('questions that arrive together share the places, and none is lost or settled twice', async () => {
  const t = traceOf(...[0, 1, 2, 3].flatMap((c) => [0, 1].map((n) => item({ id: `c${c}-${n}`, kind: 'interactive', caller: c, serviceMs: 4000, deadlineMs: 60_000 }))));
  const r = await run(t, { policy: reserve, build: true }); sound(r, t); assert.equal(r.accepted, 8); assert.equal(r.ledger.attempts, 8);
  const ended = [...r.outcomes].sort((a, b) => a.times.deliveredMs - b.times.deliveredMs); assert.ok(new Set(ended.slice(0, 5).map((o) => o.caller)).size >= 4, 'every caller gets one before anybody gets the last');
});

test('a long task waits for a pause, runs to its end, and then rests', async () => {
  const chat = (n: number, atMs: number) => item({ id: `q${n}`, kind: 'interactive', caller: 1, atMs, serviceMs: 4000, deadlineMs: atMs + 30_000 });
  const t = traceOf(item({ id: 'long1', kind: 'reasoning', serviceMs: 60_000, deadlineMs: 1_800_000 }), item({ id: 'long2', kind: 'reasoning', serviceMs: 60_000, deadlineMs: 1_800_000 }), ...Array.from({ length: 20 }, (_, n) => chat(n, n * 30_000)));
  const r = await run(t, { policy: reserve, build: true }); sound(r, t);
  const [a, b] = ['long1', 'long2'].map((id) => of(r, id).times); assert.deepEqual([of(r, 'long1').end, of(r, 'long2').end], ['answered', 'answered']);
  assert.ok(a!.admittedMs! >= RESERVE_LIMITS.patienceMs); const ran = a!.deliveredMs - a!.admittedMs!;
  assert.ok(b!.admittedMs! - a!.deliveredMs >= (ran * (1e6 - RESERVE_LIMITS.exclusivePpm)) / RESERVE_LIMITS.exclusivePpm - 1, 'it rests in proportion to how long it ran');
  assert.equal(r.lostCalls, 0);
});

test('without a lack of memory, a long task starts at once', async () => {
  const t = traceOf(item({ id: 'long', kind: 'reasoning', serviceMs: 60_000 }), item({ id: 'q', kind: 'interactive', caller: 1 }));
  const r = await run(t, { policy: reserve }); sound(r, t); assert.equal(of(r, 'long').times.admittedMs, 0); assert.equal(r.accepted, 2);
});

test('a model that does not unload keeps its memory with a reserve as well', async () => {
  const t = traceOf(item({ id: 'first', kind: 'reasoning', serviceMs: 60_000 }), item({ id: 'next', kind: 'interactive', atMs: 170_000, deadlineMs: 230_000 }));
  const free = await run(t, { policy: reserve, build: true }), stuck = await run(t, { policy: reserve, build: true, stuckUnload: true }); for (const r of [free, stuck]) sound(r, t);
  assert.deepEqual([ends(free)['next'], ends(stuck)['next']], ['answered', 'TOO_LATE']); assert.deepEqual([stuck.evictions, stuck.leftResident], [0, 33e9]);
});

test('work that waited behind the reserve is asked again for permission and settings', async () => {
  const chats = traceOf(...[0, 1, 2].map((i) => item({ id: `w${i}`, kind: 'interactive', serviceMs: 20_000 })));
  const replaced = await run(chats, { policy: reserve, replacedAtMs: 10_000 }); sound(replaced, chats); assert.deepEqual(ends(replaced), { w0: 'answered', w1: 'answered', w2: 'PIN_CHANGED' });
  const long = traceOf(item({ id: 'long', kind: 'reasoning', serviceMs: 60_000 })), expired = await run(long, { policy: reserve, build: true, permittedUntilMs: 30_000 }); sound(expired, long);
  assert.deepEqual([ends(expired)['long'], expired.ledger.attempts, expired.loads], ['NOT_AUTHORIZED', 0, 0]);
  const poor = await run(long, { policy: reserve, maxCostMicros: 1 }); sound(poor, long); assert.deepEqual([poor.accepted, poor.ledger.attempts], [0, 0]);
});

test('the first token of the runtime and the first text that somebody sees are two times', async () => {
  const t = traceOf(item({ id: 'q', kind: 'interactive' })), at = async (checkMs: number | null) => { const r = await run(t, { policy: immediate, ...(checkMs === null ? {} : { evidence: { percent: 100, checkMs } }) }); sound(r, t); assert.deepEqual([r.missingTimes, r.earlyDeliveries], [0, 0]); return of(r, 'q').times; };
  const plain = await at(null), quick = await at(100), slow = await at(2000);
  assert.equal(plain.visibleMs, plain.adapterTokenMs, 'a plain answer is shown while it is written'); assert.equal(plain.checkMs, null);
  const generation = (x: typeof plain): number[] => [x.adapterTokenMs! - x.generatingMs!, x.generatedMs! - x.generatingMs!, x.loadMs!];
  assert.deepEqual(generation(quick), generation(plain)); assert.deepEqual(generation(slow), generation(quick), 'a slower check does not change how the model writes');
  assert.deepEqual([quick.visibleMs! - quick.generatedMs!, slow.visibleMs! - slow.generatedMs!], [100, 2000]); assert.deepEqual(slow.checkMs, [slow.generatedMs, slow.visibleMs]);
  assert.ok(plain.arrivedMs <= plain.admittedMs! && plain.admittedMs! + plain.loadMs! <= plain.generatingMs! && plain.generatedMs! <= plain.deliveredMs);
});

test('an answer that is withheld or cancelled before anybody saw it has no first visible time', async () => {
  const t = traceOf(item({ id: 'q', kind: 'interactive' }));
  for (const policy of [immediate, reserve]) {
    const late = await run(t, { policy, evidence: { percent: 100, checkMs: 100, withdrawnAtMs: 7000 } }); sound(late, t);
    const o = of(late, 'q'); assert.deepEqual([o.code, o.end, o.times.visibleMs, o.provisional], ['EVIDENCE_REFUSED', 'failed', null, false]); assert.ok(o.times.adapterTokenMs !== null, 'the runtime did write'); assert.deepEqual([late.ledger.attempts, late.accepted, late.microsPerAccepted], [1, 0, null]);
    const stopped = traceOf(item({ id: 'q', kind: 'interactive', cancelAfterMs: 7000 }));
    const hidden = of(await run(stopped, { policy, evidence: { percent: 100, checkMs: 100 } }), 'q'), shown = of(await run(stopped, { policy }), 'q');
    assert.deepEqual([hidden.code, hidden.times.visibleMs, hidden.provisional], ['CANCELLED', null, false]); assert.deepEqual([shown.code, shown.times.visibleMs, shown.provisional], ['CANCELLED', 5800, true], 'a plain answer was partly shown, and that is counted apart');
    const early = of(await run(traceOf(item({ id: 'q', kind: 'interactive', cancelAfterMs: 5100 })), { policy }), 'q'); assert.deepEqual([early.times.adapterTokenMs, early.times.visibleMs, early.provisional], [null, null, false], 'stopped before the first token');
  }
});

/** Two places for answers. Long work needs both, as on a machine where the two models do not fit together. */
const machine = (over: Partial<ReserveLimits> = {}) => {
  const time = new VirtualTime(0), q = new ReserveQueue<Started>({ maxWaiting: 20, maxPerTask: 20, patienceMs: 30, backgroundSlots: 1, exclusivePpm: 250_000, drainAfterMs: 100, ...over }, time.now, time.at), order: string[] = [], result: Record<string, string> = {}, starts: Record<string, number> = {};
  let used = 0; const m = { refuse: false };
  const put = (id: string, lane: 'interactive' | 'background', ms: number, more: Partial<Waiting<Started>> & { size?: number } = {}): void => {
    const size = more.size ?? (lane === 'background' ? 2 : 1);
    void q.submit({ id, taskId: 't', lane, kind: lane, deadlineMs: 1e6, expectedMs: 1, needsRoom: true, spares: () => size < 2, pin: () => 'p', signal: new AbortController().signal, start: async () => {
      if (used + size > 2 || (size === 2 && m.refuse)) return { status: 'refused', code: size === 2 ? 'INSUFFICIENT_MEMORY' : 'MODEL_BUSY', retryable: true };
      used += size; order.push(id); starts[id] = time.now(); await time.sleep(ms); used -= size; return { status: 'completed' };
    }, ...more }).then((r) => { result[id] = r.by === 'queue' ? `${r.code}@${time.now()}` : r.result.status; });
  };
  return { time, q, order, result, starts, put, m, run: () => time.run(() => {}) };
};
/** Answers without a pause: two are always running. */
const flood = (l: ReturnType<typeof machine>, until: number): void => { for (let i = 0; i * 5 < until; i++) l.time.at(i * 5, () => l.put(`q${i}`, 'interactive', 10)); };

test('answers without a pause cannot keep long work out forever', async () => {
  const l = machine(); flood(l, 1000); l.time.at(1, () => l.put('long', 'background', 50)); await l.run();
  assert.ok(l.starts['long']! >= 101 && l.starts['long']! <= 101 + 10 + 1, `it started at ${l.starts['long']}`);
  const never = machine({ drainAfterMs: 1e6 }); flood(never, 1000); never.time.at(1, () => never.put('long', 'background', 50)); await never.run(); assert.ok(never.starts['long']! >= 1000, 'the limit is what lets it in');
});

test('long work without a pause cannot keep answers out', async () => {
  const l = machine(); for (let i = 0; i < 10; i++) l.put(`long${i}`, 'background', 40); flood(l, 2000); await l.run();
  const long = l.order.filter((id) => id.startsWith('long')).map((id) => l.starts[id]!).filter((at) => at < 2000);
  assert.ok(long.length > 1); for (let i = 1; i < long.length; i++) assert.ok(long[i]! - long[i - 1]! >= 40 + 120, `${long.join()}`);
  assert.ok((long.length * 40) / 2000 <= 0.25);
});

test('cancelled work at the head, or work that finds no room, does not stop the answers', async () => {
  const l = machine(), stop = new AbortController(); l.put('a', 'interactive', 200); l.put('long', 'background', 50, { signal: stop.signal }); l.time.at(120, () => l.put('b', 'interactive', 5)); l.time.at(150, () => stop.abort());
  await l.run(); assert.deepEqual([l.starts['b'], l.result['long'], l.result['b']], [150, 'CANCELLED@150', 'completed'], 'the place was kept until then');
  const s = machine(); s.m.refuse = true; s.put('long', 'background', 50, { deadlineMs: 400 }); s.time.at(110, () => s.put('b', 'interactive', 5)); s.time.at(300, () => { s.m.refuse = false; });
  await s.run(); assert.equal(s.starts['b'], 110); assert.ok(s.starts['long']! >= 300 && s.starts['long']! < 340, `it is tried again: ${s.starts['long']}`);
});

test('a burst of background work leaves room to wait and a place for other background work', async () => {
  const l = machine({ maxWaiting: 6, backgroundSlots: 2 }); l.put('x', 'interactive', 50); l.put('y', 'interactive', 50); l.time.at(1, () => { for (let i = 0; i < 9; i++) l.put(`b${i}`, 'background', 5); for (let i = 0; i < 3; i++) l.put(`q${i}`, 'interactive', 5); });
  await l.run(); assert.equal(Object.values(l.result).filter((x) => x.startsWith('QUEUE_FULL')).length, 6); assert.ok(['q0', 'q1', 'q2'].every((id) => l.result[id] === 'completed')); assert.ok(l.q.longest <= 6);
  const k = machine({ backgroundSlots: 1 }); const busy = { start: async () => ({ status: 'refused', code: 'MODEL_BUSY', retryable: true }), needsRoom: true, spares: () => true, deadlineMs: 500 } as const;
  k.put('busy1', 'background', 1, busy); k.put('busy2', 'background', 1, busy); k.put('index', 'background', 5, { needsRoom: false, size: 1 }); await k.run(); assert.equal(k.starts['index'], 0, 'a busy model does not use up the place');
});

test('work that lasts longer than expected is told early, and fresh work always gets its try', async () => {
  const l = machine(); for (let i = 0; i < 4; i++) l.time.at(i * 200, () => l.put(`s${i}`, 'interactive', 60, { deadlineMs: i * 200 + 100 }));
  l.time.at(790, () => { l.put('a', 'interactive', 60, { deadlineMs: 890 }); l.put('b', 'interactive', 60, { deadlineMs: 890 }); l.put('c', 'interactive', 60, { deadlineMs: 890 }); });
  await l.run(); assert.equal(l.result['s3'], 'completed', 'three slow ones do not shut the fourth out'); assert.equal(l.result['c'], 'TOO_LATE@850', 'it could still start, but not end');
});

test('one slow hour does not shut a kind of work out for good', async () => {
  const l = machine(); for (let i = 0; i < 5; i++) l.time.at(i * 200, () => l.put(`slow${i}`, 'interactive', 150, { deadlineMs: i * 200 + 100 }));
  l.time.at(1000, () => l.put('quick', 'interactive', 10, { deadlineMs: 1100 })); await l.run(); assert.equal(l.result['quick'], 'completed');
});

test('a reserve needs a place and a share', () => { for (const bad of [{ backgroundSlots: 0 }, { exclusivePpm: 0 }, { exclusivePpm: 1e6 }]) assert.throws(() => machine(bad), { code: 'CONFIG_INVALID' }); assert.ok(ASSUMED.coderBytes > 0); });

test('index batches preserve the planned work and meter all eight documents', async () => {
  const trace = traceOf(item({ id: 'index', kind: 'indexing' }));
  const config = { contextTokens: 32_768, residency: 'adaptive' } as const;
  const serial = await run(trace, { experiment: { ...config, indexBatchSize: 1 } });
  const batched = await run(trace, { experiment: { ...config, indexBatchSize: 8 } });
  for (const result of [serial, batched]) { sound(result, trace); assert.equal(result.accepted, 1); }
  assert.equal(of(serial, 'index').totalMs - of(batched, 'index').totalMs, 7 * 120);
  assert.ok(batched.billedMicros < serial.billedMicros);
  assert.equal(batched.energy.measuredMwh, null);
});

test('context, resident memory and deadlines remain visible in paired comparisons', async () => {
  const trace = traceOf(item({ id: 'research', kind: 'research', deadlineMs: 600_000 }), item({ id: 'question', kind: 'interactive', atMs: 100_000 }));
  const config = { indexBatchSize: null };
  const wide = await run(trace, { policy: immediate, experiment: { ...config, contextTokens: 32_768, residency: 'adaptive' } });
  const narrow = await run(trace, { policy: immediate, experiment: { ...config, contextTokens: 4096, residency: 'adaptive' } });
  const pinned = await run(trace, { build: true, policy: immediate, experiment: { ...config, contextTokens: 32_768, residency: 'pinned-coder' } });
  for (const result of [wide, narrow, pinned]) sound(result, trace);
  assert.equal(of(wide, 'research').end, 'answered');
  assert.equal(of(narrow, 'research').end, 'refused');
  assert.equal(of(pinned, 'research').code, 'INSUFFICIENT_MEMORY');
  assert.equal(wide.byKind.research.totalMs.n, 1);
  const late = traceOf(item({ id: 'late', kind: 'reasoning', deadlineMs: 1 }));
  assert.equal((await run(late)).deadlineMisses, 1);
  assert.equal((await run(late)).simulatedMs, late.durationMs, 'an inactive timer does not extend the denominator');
});
