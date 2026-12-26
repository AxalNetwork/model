import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, type Sha256Digest } from '#shared';
import { FALLBACK_CODES, LocalModels, SyntheticModel, runWithFallback, type ApprovedModel, type FallbackOptions, type LocalModelOptions, type SyntheticReply } from '../index.ts';
import { entry, gateway } from './support.ts';

const E = entry('embedder', { capabilities: ['embed'], embeddingDimensions: 8, maxOutputTokens: 0, contextTokens: 100_000 });
const K = entry('reranker', { capabilities: ['rerank'], maxOutputTokens: 0, contextTokens: 100_000 });
const END = '2027-06-01T00:00:00.000Z';
const approve = (id: string, digest: Sha256Digest, use: 'embed' | 'rerank'): ApprovedModel => ({ id, digest, use, sensitivity: 'internal', expiresAt: END });
const both = [approve('embedder', digestOf(E), 'embed'), approve('reranker', digestOf(K), 'rerank')];
function setup(over: Partial<LocalModelOptions> = {}) {
  const g = gateway({ models: [{ entry: E, qualify: { taskClass: 'embedding' } }, { entry: K, qualify: { taskClass: 'reranking' } }, { entry: entry('chat') }], options: { capacityBytes: 100 } });
  const context = () => { const { capability: _c, taskClass: _t, sensitivity: _s, input: _i, ...rest } = g.request(); return rest; };
  return { ...g, models: new LocalModels({ gateway: g.gw, registry: g.registry, approved: both, context, clock: g.clock, ...over }), context };
}
const ref = (e: typeof E): string => `${e.id}@${digestOf(e)}`;

test('a host lists its models, and a caller uses one by its exact digest', async () => {
  const s = setup();
  assert.deepEqual(s.models.list(), [{ ref: ref(E), use: 'embed', dims: 8, synthetic: true }, { ref: ref(K), use: 'rerank', dims: null, synthetic: true }]);
  const embedder = s.models.embedder(ref(E));
  assert.deepEqual([embedder.local, embedder.model, embedder.dims], [true, ref(E), 8]);
  const vectors = await embedder.embed(['one', 'two']);
  assert.ok(vectors.length === 2 && vectors.every((v) => v instanceof Float32Array && v.length === 8));
  assert.deepEqual(await s.models.reranker(ref(K)).score('red fox', ['blue', 'red fox', 'red']), [0, 2, 1]);
  assert.deepEqual([await embedder.embed([]), await s.models.reranker(ref(K)).score('q', [])], [[], []]);
  assert.ok(s.ledger.attempts([s.task.id]).every((a) => a.state === 'settled'), 'every call is accounted');
});

test('a path, a package, an address or a name without a digest is refused, and nothing is loaded', () => {
  const s = setup();
  for (const bad of ['./models.ts', '/tmp/models.ts', '../x', 'node:fs', 'some-package', 'file:///tmp/x.mjs', 'data:text/javascript,globalThis.owned=1', 'https://example.invalid/m', 'embedder', 'embedder@latest', `${ref(E)}\n`, ` ${ref(E)}`, `./x@${digestOf(E)}`, '', null, { ref: ref(E) }]) {
    assert.throws(() => s.models.embedder(bad as string), { code: 'MODEL_REF_INVALID' }, String(bad));
    assert.throws(() => s.models.reranker(bad as string), { code: 'MODEL_REF_INVALID' });
  }
  assert.equal((globalThis as { owned?: unknown }).owned, undefined);
  for (const other of [`embedder@${digestOf('x')}`, `chat@${s.registry.get('chat')!.digest}`, ref(K)]) assert.throws(() => s.models.embedder(other), { code: 'MODEL_NOT_APPROVED' });
  assert.throws(() => s.models.reranker(ref(E)), { code: 'MODEL_NOT_APPROVED' });
});

test('a list with a wrong entry is refused as a whole', () => {
  const s = setup();
  const hosted = entry('far', { locality: 'hosted', runtime: { name: 'hosted', version: '1' }, capabilities: ['embed'], embeddingDimensions: 8 });
  s.registry.register(hosted);
  for (const [name, over] of [
    ['an unknown model', { approved: [approve('missing', digestOf('x'), 'embed')] }], ['another digest', { approved: [approve('embedder', digestOf('x'), 'embed')] }],
    ['a hosted model', { approved: [approve('far', digestOf(hosted), 'embed')] }], ['a capability it lacks', { approved: [approve('embedder', digestOf(E), 'rerank')] }],
    ['a use that is not one of the two', { approved: [approve('chat', s.registry.get('chat')!.digest, 'generate' as 'embed')] }], ['a model twice', { approved: [both[0]!, both[0]!] }],
    ['an empty batch', { maxBatch: 0 }], ['a byte and a half', { maxBatchBytes: 1.5 }],
  ] as [string, Partial<LocalModelOptions>][]) assert.throws(() => new LocalModels({ gateway: s.gw, registry: s.registry, approved: both, context: s.context, clock: s.clock, ...over }), { code: 'MODEL_LIST_INVALID' }, name);
});

test('a withdrawn model stops at once, also for somebody who already holds it', async () => {
  const s = setup();
  const [e, k] = [s.models.embedder(ref(E)), s.models.reranker(ref(K))];
  s.models.withdraw(ref(E));
  await assert.rejects(e.embed(['one']), { code: 'MODEL_WITHDRAWN' });
  assert.throws(() => s.models.embedder(ref(E)), { code: 'MODEL_WITHDRAWN' });
  assert.deepEqual([s.models.list().length, await k.score('a', ['a'])], [1, [1]]);
  s.models.withdraw(ref(K));
  await assert.rejects(k.score('a', ['a']), { code: 'MODEL_WITHDRAWN' });
  assert.deepEqual([s.model('embedder').calls, s.model('reranker').calls], [0, 1]);
});

test('an approval ends by itself, also for a call that is already running', async () => {
  const s = setup(); const embedder = s.models.embedder(ref(E)), reranker = s.models.reranker(ref(K));
  const left = Date.parse(END) - s.clock.nowMs();
  // The last moment of the approval passes while the model works.
  const slow = (end: number) => { const run = s.gw.run.bind(s.gw); s.gw.run = (async (...a: Parameters<typeof run>) => { const r = await run(...a); s.clock.advance(end); s.gw.run = run; return r; }) as typeof s.gw.run; };
  slow(left);
  await assert.rejects(async () => embedder.embed(['a']), { code: 'MODEL_APPROVAL_EXPIRED' });
  const calls = s.ledger.attempts([s.task.id]).length;
  await assert.rejects(async () => embedder.embed(['a']), { code: 'MODEL_APPROVAL_EXPIRED' });
  await assert.rejects(async () => reranker.score('q', ['a']), { code: 'MODEL_APPROVAL_EXPIRED' });
  assert.throws(() => s.models.embedder(ref(E)), { code: 'MODEL_APPROVAL_EXPIRED' });
  assert.deepEqual([s.ledger.attempts([s.task.id]).length, s.models.list()], [calls, []], 'no further call ran');
  const t = setup(); const other = t.models.reranker(ref(K)); const run = t.gw.run.bind(t.gw);
  t.gw.run = (async (...a: Parameters<typeof run>) => { const r = await run(...a); t.clock.advance(left); return r; }) as typeof t.gw.run;
  await assert.rejects(async () => other.score('q', ['a']), { code: 'MODEL_APPROVAL_EXPIRED' });
  for (const expiresAt of [undefined, null, '', 'never', '2027-06-01']) assert.throws(() => setup({ approved: [{ ...both[0]!, expiresAt: expiresAt as string }] }), { code: 'MODEL_LIST_INVALID' }, String(expiresAt));
});

test('changing the list or the handed-out object later changes nothing', () => {
  const approved = both.map((m) => ({ ...m }));
  const s = setup({ approved });
  approved[0]!.id = 'chat';
  approved.length = 0;
  assert.deepEqual(s.models.list().map((m) => m.ref), [ref(E), ref(K)]);
  assert.throws(() => { (s.models.embedder(ref(E)) as { model: string }).model = 'other'; }, TypeError);
});

test('many texts are embedded in small calls and come back in order; a ranking is never split', async () => {
  const s = setup({ maxBatch: 2, maxBatchBytes: 10 });
  const texts = ['a', 'b', 'c', 'dddddddddd', 'eee'];
  const vectors = await s.models.embedder(ref(E)).embed(texts);
  const one = async (t: string) => (await s.models.embedder(ref(E)).embed([t]))[0];
  assert.equal(s.model('embedder').calls, 4, 'a b · c · dddddddddd · eee');
  for (const [i, t] of texts.entries()) assert.deepEqual(vectors[i], await one(t));
  await assert.rejects(s.models.embedder(ref(E)).embed(['ok', 'x'.repeat(11)]), { code: 'INPUT_TOO_LARGE' });
  await assert.rejects(s.models.reranker(ref(K)).score('q', ['a', 'b', 'c']), { code: 'INPUT_TOO_LARGE' });
});

test('what the gateway refuses, retrieval sees as an error with its code', async () => {
  const s = setup();
  s.registry.qualify({ id: 'q-new', modelId: 'embedder', modelDigest: digestOf(E), taskClass: 'embedding', hardwareProfile: 'synthetic-machine', origin: 'synthetic', verdict: 'rejected', suiteDigest: digestOf('s'), reportDigest: digestOf('r'), reviewId: null, sampleSize: 1, acceptedPpm: 0, latencyP95Ms: null, measuredAt: '2026-12-24T00:00:00.000Z', expiresAt: '2027-01-10T00:00:00.000Z' });
  await assert.rejects(s.models.embedder(ref(E)).embed(['x']), { code: 'NO_ELIGIBLE_MODEL' });
});

const fall = (replies: Record<string, SyntheticReply>, over: Parameters<typeof gateway>[0]['options'] = {}, authorizer = {}) => gateway({ models: Object.entries(replies).map(([id, reply]) => ({ entry: entry(id), reply: () => reply })), options: over, authorizer });
const go = (g: ReturnType<typeof fall>, o: Partial<FallbackOptions> = {}, request: Parameters<typeof g.request>[0] = {}) => runWithFallback(g.gw, g.request(request), { models: 3, ...o });

test('when a runtime fails, the next eligible local model answers, with its own reservation', async () => {
  const g = fall({ a: { fail: 'ADAPTER_UNAVAILABLE' }, b: { fail: 'ADAPTER_PROTOCOL' }, c: 'fine' });
  const { result, tried } = await go(g);
  assert.equal(result.status === 'completed' && result.modelId, 'c');
  assert.deepEqual(tried.map((t) => [t.modelId, t.code]), [['a', 'ADAPTER_UNAVAILABLE'], ['b', 'ADAPTER_PROTOCOL']]);
  const spent = g.ledger.attempts([g.task.id]);
  assert.deepEqual(spent.map((a) => a.model), ['a', 'b', 'c']);
  assert.deepEqual([new Set([...tried.map((t) => t.reservationId), result.reservationId]).size, spent.every((a) => a.state === 'settled')], [3, true]);
});

test('fallback ends at its limit, and with the first failure when nothing else is eligible', async () => {
  const all = { a: { fail: 'ADAPTER_UNAVAILABLE' }, b: { fail: 'ADAPTER_PROTOCOL' }, c: 'fine' } as const;
  const g = fall(all);
  const two = await go(g, { models: 2 });
  assert.deepEqual([two.result.status === 'failed' && two.result.code, two.tried.length, g.model('c').calls], ['ADAPTER_UNAVAILABLE', 2, 0]);
  const alone = await go(fall({ a: { fail: 'ADAPTER_UNAVAILABLE' } }));
  assert.deepEqual([alone.result.status === 'failed' && alone.result.code, alone.tried.length], ['ADAPTER_UNAVAILABLE', 1]);
  for (const models of [0, 6, 1.5]) await assert.rejects(go(fall(all), { models }), { code: 'REQUEST_INVALID' });
});

test('a wrong answer, a refusal and a cancelled call do not go to another model', async () => {
  const wrong = fall({ a: 'not json', b: '{}' });
  const w = await go(wrong, {}, { input: wrong.chat({ output: { kind: 'json', schema: { type: 'object' } } }) });
  assert.deepEqual([w.result.status !== 'completed' && w.result.code, w.tried, wrong.model('b').calls], ['OUTPUT_INVALID', [], 0]);
  const denied = fall({ a: 'x', b: 'x' }, {}, { authorize: () => ({ allowed: false, reason: '', humanReviewed: false }) });
  assert.deepEqual((await go(denied)).tried, []);
  const c = new AbortController();
  const g = fall({ a: { hang: true }, b: 'x' });
  const running = go(g, { signal: c.signal });
  setTimeout(() => c.abort(), 20);
  const r = await running;
  assert.deepEqual([r.result.status !== 'completed' && r.result.code, g.model('b').calls], ['CANCELLED', 0]);
  assert.ok(!FALLBACK_CODES.includes('CANCELLED') && !FALLBACK_CODES.includes('OUTPUT_INVALID') && !FALLBACK_CODES.includes('NOT_AUTHORIZED'));
});

test('fallback never reaches a hosted model, whatever the request allows', async () => {
  const far = entry('b-far', { locality: 'hosted', runtime: { name: 'hosted', version: '1' }, source: null });
  let calls = 0;
  const mock = new SyntheticModel(far, () => { calls += 1; return 'hosted'; });
  // Even the first try stays local, so the outcome cannot depend on which model failed.
  const g = gateway({ models: [{ entry: entry('a'), reply: () => ({ fail: 'ADAPTER_UNAVAILABLE' }) }, { entry: far, adapter: mock, qualify: null }], options: { hosted: { approve: () => true } } });
  g.registry.qualify({ id: 'q-far', modelId: 'b-far', modelDigest: digestOf(far), taskClass: 'planning', hardwareProfile: 'synthetic-machine', origin: 'measured', verdict: 'qualified', suiteDigest: digestOf('s'), reportDigest: digestOf('r'), reviewId: 'rev_synthetic1', sampleSize: 10, acceptedPpm: 900_000, latencyP95Ms: 1, measuredAt: '2026-12-20T00:00:00.000Z', expiresAt: '2027-01-10T00:00:00.000Z' });
  const { result, tried } = await go(g, {}, { allowHosted: true, sensitivity: 'public' });
  assert.deepEqual([result.status !== 'completed' && result.code, tried.length, calls], ['ADAPTER_UNAVAILABLE', 1, 0]);
  assert.ok(result.route!.considered.find((m) => m.modelId === 'b-far')!.refusals.includes('HOSTED_DISABLED'));
});

test('after a reader saw text, no other model continues it', async () => {
  const g = fall({ a: 'x', b: 'other words' });
  const broken = new SyntheticModel(entry('a'), () => 'x');
  broken.chat = (_r, _s, onText) => { onText?.('half an ans'); return Promise.reject(Object.assign(new Error('gone'))); };
  g.adapters.set('a', broken);
  const seen: string[] = [];
  const { result, tried } = await go(g, { onText: (p) => { seen.push(p); } });
  assert.deepEqual([result.status, tried.length, seen, g.model('b').calls], ['failed', 1, ['half an ans'], 0]);
  assert.equal((await go(g)).result.status, 'completed', 'without a reader it goes on');
});

test('each try asks for its own permission', async () => {
  const seen: unknown[] = [];
  const g = fall({ a: { fail: 'ADAPTER_UNAVAILABLE' }, b: 'fine' }, {}, { authorize: (_u: unknown, proof: unknown) => { const ok = !seen.includes(proof); seen.push(proof); return { allowed: ok, reason: '', humanReviewed: false }; } });
  const again = await go(g, {}, { authorization: 'one' });
  assert.deepEqual([again.result.status !== 'completed' && again.result.code, again.tried.length], ['NOT_AUTHORIZED', 1]);
  const signed = await go(g, { authorize: (excluded) => `new without ${excluded.join()}` }, { authorization: 'two' });
  assert.equal(signed.result.status, 'completed');
  assert.deepEqual(seen, ['one', 'one', 'two', 'new without a']);
});

test('an embedding stays with its model', async () => {
  const s = setup();
  await assert.rejects(runWithFallback(s.gw, s.request({ capability: 'embed', taskClass: 'embedding', input: { kind: 'embed', texts: ['x'] } }), { models: 2 }), { code: 'REQUEST_INVALID' });
});
