import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, sha256 } from '#shared';
import { runWithFallback, SyntheticModel, type ChatResult, type EvidenceItem, type GatewayResult } from '../index.ts';
import { entry, gateway, qualification, type Setup } from './support.ts';

const code = (r: GatewayResult): string => (r.status === 'completed' ? 'completed' : r.code);
const states = (g: ReturnType<typeof gateway>): string[] => g.ledger.attempts([g.task.id]).map((a) => a.state);
/** One model that does something in the middle of loading or of generating. */
function during(moment: 'loading' | 'generating', act: (g: ReturnType<typeof gateway>) => void, setup: Partial<Setup> = {}) {
  const e = entry('a'), model = new SyntheticModel(e, () => { if (moment === 'generating') act(g); return 'answer'; });
  const describe = model.describe.bind(model);
  if (moment === 'loading') model.describe = () => { act(g); return describe(); };
  const g: ReturnType<typeof gateway> = gateway({ models: [{ entry: e, adapter: model }], ...setup });
  return { g, model };
}
const disqualify = (g: ReturnType<typeof gateway>): void => { g.registry.qualify(qualification(entry('a'), { id: 'q-later', verdict: 'rejected', measuredAt: '2026-12-21T00:00:00.000Z' })); };

test('a qualification that is withdrawn or ends while the model loads stops it before it runs', async () => {
  for (const act of [disqualify, (g: ReturnType<typeof gateway>) => { g.clock.advance(40 * 86_400_000); }]) {
    const { g, model } = during('loading', act);
    assert.deepEqual([code(await g.gw.run(g.request())), model.calls, states(g)], ['UNQUALIFIED', 0, ['settled']]);
  }
  // A newer result that is good enough does not stop anything.
  const { g } = during('loading', (x) => { x.registry.qualify(qualification(entry('a'), { id: 'q-later', acceptedPpm: 900_000, measuredAt: '2026-12-21T00:00:00.000Z' })); });
  assert.equal(code(await g.gw.run(g.request())), 'completed');
  const lower = during('loading', (x) => { x.registry.qualify(qualification(entry('a'), { id: 'q-later', acceptedPpm: 100, measuredAt: '2026-12-21T00:00:00.000Z' })); });
  assert.equal(code(await lower.g.gw.run(lower.g.request({ minAcceptedPpm: 500_000 }))), 'UNQUALIFIED');
});

test('what is withdrawn while the model answers stops the answer, and its cost stays', async () => {
  let ended = false;
  const access = { allowed: true, reason: '', humanReviewed: false, stillValid: () => !ended };
  const item: EvidenceItem = { id: 'e1', text: 'fact', contentDigest: sha256('fact'), rights: 'permitted', evidenceState: 'verified', sensitivity: 'internal' };
  let rights: EvidenceItem['rights'] = 'permitted';
  const source = { fetch: () => Promise.resolve([{ ...item, rights }]) };
  const cases: [string, () => void, Partial<Setup>][] = [
    ['NOT_AUTHORIZED', () => { ended = true; }, { authorizer: { authorize: () => access } }],
    ['RIGHTS_MISSING', () => { ended = true; }, { authorizer: { rightsValid: () => !ended } }],
    ['EVIDENCE_REFUSED', () => { rights = 'denied'; }, { options: { evidence: source } }],
  ];
  for (const [expected, act, setup] of cases) {
    ended = false; rights = 'permitted';
    const { g, model } = during('generating', act, setup);
    const r = await g.gw.run(g.request(setup.options ? { input: g.chat({ evidenceIds: ['e1'] }) } : {}));
    assert.deepEqual([code(r), model.calls, states(g), 'output' in r], [expected, 1, ['settled'], false]);
    assert.ok(g.ledger.attempts([g.task.id])[0]!.billedMicros! > 0, 'the work was done, so it is paid');
    assert.equal((await g.gw.health())[0]!.failuresInARow, 0, 'the runtime did nothing wrong');
  }
  const { g } = during('generating', disqualify);
  assert.equal(code(await g.gw.run(g.request())), 'UNQUALIFIED');
});

test('a stream ends with the permission, and an answer from evidence is held back until it may be released', async () => {
  let ended = false, reads = 0, rights: EvidenceItem['rights'] = 'permitted';
  const item: EvidenceItem = { id: 'e1', text: 'fact', contentDigest: sha256('fact'), rights: 'permitted', evidenceState: 'verified', sensitivity: 'internal' };
  const stream = async (setup: Partial<Setup>, input: object, act: () => void, stop?: AbortController) => {
    ended = false; rights = 'permitted'; reads = 0;
    const e = entry('a'), model = new SyntheticModel(e, () => 'one two three'), seen: string[] = [], chat = model.chat.bind(model);
    model.chat = (r, s, say) => { let n = 0; return chat(r, s, say && ((piece) => { if ((n += 1) === 2) act(); say(piece); })).then((x) => { act(); return x; }); };
    const g = gateway({ models: [{ entry: e, adapter: model }], ...setup }), r = await g.gw.run(g.request({ input: g.chat(input) }), stop?.signal, (p) => { seen.push(p); });
    return { code: code(r), seen, states: states(g), reads, failures: (await g.gw.health())[0]!.failuresInARow };
  };
  const nothing = (): void => {}, end = (): void => { ended = true; }, deny = (): void => { rights = 'denied'; };
  const grant: Partial<Setup> = { authorizer: { authorize: () => ({ allowed: true, reason: '', humanReviewed: false, stillValid: () => !ended }) } }, licence: Partial<Setup> = { authorizer: { rightsValid: () => !ended } };
  const evidence: Partial<Setup> = { options: { evidence: { fetch: () => { reads += 1; return Promise.resolve([{ ...item, rights }]); } } } }, cited = { evidenceIds: ['e1'] };
  assert.deepEqual((await stream(grant, {}, nothing)).seen, ['one ', 'two ', 'three']);
  for (const [setup, want] of [[grant, 'NOT_AUTHORIZED'], [licence, 'RIGHTS_MISSING']] as const) assert.deepEqual(await stream(setup, {}, end), { code: want, seen: ['one '], states: ['settled'], reads: 0, failures: 0 });
  // Read before the work, again before the model starts, and again before the release.
  assert.deepEqual(await stream(evidence, cited, nothing), { code: 'completed', seen: ['one two three'], states: ['settled'], reads: 3, failures: 0 });
  assert.deepEqual(await stream(evidence, cited, deny), { code: 'EVIDENCE_REFUSED', seen: [], states: ['settled'], reads: 3, failures: 0 });
  assert.deepEqual((await stream({ ...evidence, ...grant }, cited, end)).seen, []);
  const gone = new AbortController(), left = await stream(evidence, cited, () => gone.abort(), gone); assert.deepEqual([left.code, left.seen, left.states], ['CANCELLED', [], ['settled']]);
});

test('the source is slow at the last check, and the same id then holds something else', async () => {
  const item = (text: string, over: Partial<EvidenceItem> = {}): EvidenceItem => ({ id: 'e1', text, contentDigest: sha256(text), rights: 'permitted', evidenceState: 'verified', sensitivity: 'internal', ...over });
  for (const later of [item('another fact'), item('fact', { sensitivity: 'restricted' }), null]) {
    let n = 0; const seen: string[] = [], e = entry('a');
    const g = gateway({ models: [{ entry: e, adapter: new SyntheticModel(e, () => 'zebra') }], options: { evidence: { fetch: async () => { if ((n += 1) < 3) return [item('fact')]; await new Promise((r) => setTimeout(r, 20)); assert.deepEqual(seen, []); return later ? [later] : []; } } } });
    const r = await g.gw.run(g.request({ input: g.chat({ evidenceIds: ['e1'] }) }), undefined, (p) => { seen.push(p); });
    assert.deepEqual([code(r), seen, states(g), JSON.stringify(r).includes('zebra')], ['EVIDENCE_REFUSED', [], ['settled'], false]);
  }
});

test('streaming stops on a qualification change, and delayed adapter callbacks stay closed', async () => {
  const e = entry('a'), model = new SyntheticModel(e, () => 'one two'), chat = model.chat.bind(model);
  const g = gateway({ models: [{ entry: e, adapter: model }] });
  const seen: string[] = [];
  let delayed: (() => void) | undefined;
  model.chat = (r, s, say) => {
    delayed = () => say?.('late');
    let first = true;
    return chat(r, s, (piece) => { if (!first) disqualify(g); first = false; say?.(piece); });
  };
  assert.equal(code(await g.gw.run(g.request(), undefined, (piece) => seen.push(piece))), 'UNQUALIFIED');
  assert.deepEqual(seen, ['one ']);

  const clean = new SyntheticModel(e, () => 'complete'), good = gateway({ models: [{ entry: e, adapter: clean }] });
  const complete = clean.chat.bind(clean);
  clean.chat = (r, s, say) => { delayed = () => say?.('late'); return complete(r, s, say); };
  assert.equal(code(await good.gw.run(good.request(), undefined, (piece) => seen.push(piece))), 'completed');
  delayed?.();
  assert.deepEqual(seen, ['one ', 'complete']);
});

test('a runtime that returns nonsense fails, and its reservation does not stay open', async () => {
  const good: ChatResult = { text: 'answer', finishReason: 'stop', usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 1 }, timeToFirstTokenMs: 0, peakMemoryBytes: null };
  const bad: unknown[] = [undefined, null, {}, { ...good, text: undefined }, { ...good, text: 7 }, { ...good, finishReason: 'crashed' }, { ...good, usage: null }];
  for (const result of bad) {
    const model = new SyntheticModel(entry('a'), () => 'x');
    model.chat = () => Promise.resolve(result as ChatResult);
    const g = gateway({ models: [{ entry: entry('a'), adapter: model }] });
    assert.deepEqual([code(await g.gw.run(g.request())), states(g)], ['ADAPTER_PROTOCOL', ['settled']], JSON.stringify(result));
    assert.equal((await g.gw.health())[0]!.failuresInARow, 1);
  }
});

test('a count that cannot be true is unknown, and unknown pays the ceiling', async () => {
  const bill = async (usage: object) => {
    const g = gateway({ models: [{ entry: entry('a'), reply: () => ({ text: 'x', usage }) }] });
    assert.equal(code(await g.gw.run(g.request())), 'completed', JSON.stringify(usage));
    const a = g.ledger.attempts([g.task.id])[0]!;
    return [a.state, a.billedMicros];
  };
  const ceiling = await bill({ outputTokens: null }), counted = await bill({ outputTokens: 1 });
  assert.ok((ceiling[1] as number) > (counted[1] as number));
  for (const n of [NaN, -1, 1.5, Infinity, '7', undefined]) {
    assert.deepEqual(await bill({ outputTokens: n }), ceiling);
    assert.equal((await bill({ inputTokens: n }))[0], 'settled');
    assert.equal((await bill({ cachedInputTokens: n }))[0], 'settled');
  }
});

test('embeddings and rankings are held to the same: a false count, a withdrawal, a reply without a list', async () => {
  const e = entry('e', { capabilities: ['embed'], embeddingDimensions: 1, maxOutputTokens: 0 }), input = { kind: 'embed', texts: ['x'] } as const;
  const run = async (reply: unknown, valid = true) => {
    const model = new SyntheticModel(e, () => '');
    let ended = false;
    model.embed = () => { ended = !valid; return Promise.resolve(reply as { vectors: number[][]; usage: never }); };
    const g = gateway({ models: [{ entry: e, adapter: model, qualify: { taskClass: 'embedding' } }], authorizer: { rightsValid: () => !ended } });
    return [code(await g.gw.run(g.request({ capability: 'embed', taskClass: 'embedding', input }))), ...states(g)];
  };
  assert.deepEqual(await run({ vectors: [[1]], usage: { inputTokens: NaN } }), ['completed', 'settled']);
  assert.deepEqual(await run({ vectors: [[1]], usage: undefined }), ['completed', 'settled']);
  assert.deepEqual(await run({ usage: { inputTokens: 1 } }), ['ADAPTER_PROTOCOL', 'settled']);
  assert.deepEqual(await run({ vectors: [[1]], usage: { inputTokens: 1 } }, false), ['RIGHTS_MISSING', 'settled']);
});

test('all tries of a fallback share the time limit of the task, unless the caller gives more', async () => {
  const walls: number[] = [];
  let elapsed = 0;
  const make = () => {
    walls.length = 0; elapsed = 0;
    const slow = (id: string) => { const m = new SyntheticModel(entry(id), () => { elapsed += 600; return id === 'c' ? 'fine' : { fail: 'ADAPTER_UNAVAILABLE' }; }); return { entry: entry(id), adapter: m }; };
    const g = gateway({ models: ['a', 'b', 'c'].map(slow), options: { monotonicMs: () => elapsed } });
    const run = g.gw.run.bind(g.gw);
    g.gw.run = (r, ...rest) => { walls.push(r.wallMs); return run(r, ...rest); };
    return g;
  };
  let g = make();
  const short = await runWithFallback(g.gw, g.request({ wallMs: 1000 }), { models: 3 });
  assert.deepEqual([code(short.result), short.tried.length, walls], ['ADAPTER_UNAVAILABLE', 2, [1000, 400]]);
  g = make();
  const longer = await runWithFallback(g.gw, g.request({ wallMs: 1000 }), { models: 3, totalMs: 2000 });
  assert.deepEqual([code(longer.result), walls], ['completed', [1000, 1000, 800]]);
  for (const totalMs of [0, 999, 1.5, NaN]) await assert.rejects(runWithFallback(g.gw, g.request({ wallMs: 1000 }), { models: 3, totalMs }), { code: 'REQUEST_INVALID' });
});

test('a fallback asks the next model for everything that the task asked of the first', async () => {
  const e = (id: string, over: object = {}) => entry(id, over), failing = () => ({ fail: 'ADAPTER_UNAVAILABLE' });
  const g = gateway({
    models: [
      { entry: e('a'), reply: failing }, { entry: e('b-weak'), qualify: { acceptedPpm: 100 } }, { entry: e('c-other-work'), qualify: { taskClass: 'triage' } }, { entry: e('d-unmeasured'), qualify: null },
      { entry: e('e-small', { contextTokens: 110 }) }, { entry: e('f-huge', { memory: { peakBytes: 101, basis: 'projected' } }) }, { entry: e('g-no-rights', { license: { ...entry('x').license, commercialUse: 'unknown' } }) },
      { entry: e('h-other-weights'), adapter: new SyntheticModel(e('h-other-weights'), () => 'x', { identity: { weightsDigest: digestOf('other') } }) }, { entry: e('i-wrong-form'), reply: () => 'not json' },
    ],
  });
  const { result, tried } = await runWithFallback(g.gw, g.request({ minAcceptedPpm: 500_000, input: g.chat({ messages: [{ role: 'user', content: 'x '.repeat(60) }], output: { kind: 'json', schema: { type: 'object' } } }) }), { models: 5 });
  // The last one answers, and its answer is checked like the first one would have been.
  assert.deepEqual([tried.map((t) => [t.modelId, t.code]), code(result)], [[['a', 'ADAPTER_UNAVAILABLE'], ['h-other-weights', 'MODEL_MISMATCH']], 'OUTPUT_INVALID']);
  const why = Object.fromEntries(result.route!.considered.map((c) => [c.modelId, c.refusals]));
  assert.deepEqual([why['b-weak'], why['c-other-work'], why['d-unmeasured'], why['f-huge'], why['g-no-rights']], [['QUALITY_TOO_LOW'], ['UNQUALIFIED'], ['UNQUALIFIED'], ['INSUFFICIENT_MEMORY'], ['RIGHTS_MISSING']]);
  assert.ok(why['e-small']!.includes('CONTEXT_EXCEEDED'));
});

test('a model is not loaded when the machine is short of memory now, and one that is loaded goes on', async () => {
  let free: number | null = 100;
  const make = (managed = true) => gateway({ models: [{ entry: entry('a'), adapter: new SyntheticModel(entry('a'), () => 'x', { managed }) }], options: { freeBytes: () => free } });
  for (const none of [9, 0, null, NaN]) {
    free = none;
    const g = make();
    assert.deepEqual([code(await g.gw.run(g.request())), g.model('a').calls, states(g)], ['INSUFFICIENT_MEMORY', 0, []], String(none));
    free = 10;
    assert.equal(code(await g.gw.run(g.request())), 'completed', 'the refusal left nothing behind');
    free = 0;
    assert.equal(code(await g.gw.run(g.request())), 'completed', 'its memory is already taken');
  }
  free = 0;
  // A server that the operator started holds its weights already.
  for (const reading of [0, null]) { free = reading; const server = make(false); assert.equal(code(await server.gw.run(server.request())), 'completed'); }
  const broken = gateway({ models: [{ entry: entry('a') }], options: { freeBytes: () => { throw new Error('no reading'); } } });
  assert.equal(code(await broken.gw.run(broken.request())), 'INSUFFICIENT_MEMORY');
});

test('two models that load at once need room for both', async () => {
  let go = (): void => {};
  const wait = new Promise<void>((resolve) => { go = resolve; }), first = new SyntheticModel(entry('a'), () => 'x'), chat = first.chat.bind(first);
  first.chat = async (r, s) => { await wait; return chat(r, s); };
  let free = 19;
  const g = gateway({ models: [{ entry: entry('a'), adapter: first }, { entry: entry('b') }], options: { freeBytes: () => free } });
  const one = g.gw.run(g.request({ exclude: ['b'] }));
  // The first one has taken nothing yet, so the reading does not show it.
  assert.equal(code(await g.gw.run(g.request({ exclude: ['a'] }))), 'INSUFFICIENT_MEMORY');
  free = 20;
  assert.equal(code(await g.gw.run(g.request({ exclude: ['a'] }))), 'completed');
  go();
  assert.equal(code(await one), 'completed');
  // Now both are loaded, so the reading counts them and only the new one has to fit.
  g.registry.register(entry('c')); g.registry.qualify(qualification(entry('c'))); g.adapters.set('c', new SyntheticModel(entry('c'), () => 'x'));
  free = 10;
  assert.equal(code(await g.gw.run(g.request({ exclude: ['a', 'b'] }))), 'completed');
});

test('memory is read after idle models left, and a model whose process was ended is loaded as a new one', async () => {
  let free = 5;
  const old = new SyntheticModel(entry('a', { memory: { peakBytes: 95, basis: 'projected' } }), () => 'x'), close = old.close.bind(old);
  old.close = () => { free = 100; return close(); };
  const g = gateway({ models: [{ entry: entry('a', { memory: { peakBytes: 95, basis: 'projected' } }), adapter: old }, { entry: entry('b') }], options: { freeBytes: () => free } });
  free = 100; assert.equal(code(await g.gw.run(g.request({ exclude: ['b'] }))), 'completed');
  free = 5; assert.equal(code(await g.gw.run(g.request({ exclude: ['a'] }))), 'completed');
  assert.equal(old.closed, 1);
  let hang = true;
  const h = gateway({ models: [{ entry: entry('a'), reply: () => (hang ? { hang: true } : 'x') }], options: { freeBytes: () => free } });
  free = 100; assert.equal(code(await h.gw.run(h.request({ wallMs: 30 }))), 'TIMEOUT');
  hang = false; free = 0;
  assert.equal(code(await h.gw.run(h.request())), 'INSUFFICIENT_MEMORY');
});

test('after the pause exactly one call tries a broken runtime again', async () => {
  let at = 0, mode: 'fail' | 'wait' = 'fail', finish = (): void => {};
  const model = new SyntheticModel(entry('a', { parallel: 5 }), () => 'x'), chat = model.chat.bind(model);
  model.chat = async (r, s) => { if (mode === 'fail') { model.calls++; throw new Error('broken'); } await new Promise<void>((resolve) => { finish = resolve; }); return chat(r, s); };
  const g = gateway({ models: [{ entry: entry('a', { parallel: 5 }), adapter: model }], options: { monotonicMs: () => at, health: { failures: 1, pauseMs: 100 } } });
  assert.equal(code(await g.gw.run(g.request())), 'ADAPTER_PROTOCOL');
  at = 100; mode = 'wait';
  const first = g.gw.run(g.request());
  await new Promise((resolve) => setImmediate(resolve));
  const others = await Promise.all([g.gw.run(g.request()), g.gw.run(g.request())]);
  assert.deepEqual(others.map(code), ['MODEL_UNHEALTHY', 'MODEL_UNHEALTHY']);
  finish();
  assert.equal(code(await first), 'completed');
  mode = 'fail';
  assert.equal(code(await g.gw.run(g.request())), 'ADAPTER_PROTOCOL', 'a good answer ends the pause for all');
  // Three calls that arrive in the same moment are still one try.
  at = 200;
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => g.gw.run(g.request())))).map(code).sort(), ['ADAPTER_PROTOCOL', 'MODEL_UNHEALTHY', 'MODEL_UNHEALTHY']);
});
