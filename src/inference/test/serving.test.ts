/** Specialties, streaming, discovered capabilities and health. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AxalError } from '#shared';
import { loadProfiles } from '../../planner/index.ts';
import { ModelRegistry, SPECIALTIES, SPECIALTY_RULES, SyntheticModel, type GatewayRequest, type GatewayResult, type Specialty } from '../index.ts';
import { card, entry, gateway, qualification } from './support.ts';

const code = (r: GatewayResult): string => (r.status === 'completed' ? 'completed' : r.code);
const refusals = (r: GatewayResult, id = 'small'): string[] => r.route?.considered.find((c) => c.modelId === id)?.refusals ?? [];
const asked = (specialty: Specialty): Partial<GatewayRequest> => ({ specialty, taskClass: SPECIALTY_RULES[specialty].taskClass, capability: SPECIALTY_RULES[specialty].capability });
const small = entry('small');

test('every specialty has a rule, and its profile exists and serves a model', () => {
  const profiles = loadProfiles();
  assert.deepEqual(Object.keys(SPECIALTY_RULES).sort(), [...SPECIALTIES].sort());
  for (const s of SPECIALTIES) { const p = SPECIALTY_RULES[s].profile; assert.ok(p === null || profiles.has(p), s); }
});

test('a model answers only for the specialty in which it was measured', async () => {
  const g = gateway({ models: [{ entry: small, qualify: { taskClass: 'code_change' } }, { entry: entry('sql'), qualify: { taskClass: 'code_change', specialty: 'd1_sql' } }] });
  const sql = await g.gw.run(g.request(asked('d1_sql')));
  assert.deepEqual([sql.status === 'completed' && sql.modelId, refusals(sql)], ['sql', ['UNQUALIFIED']]);
  // The general model does not cover React, and the SQL model covers neither React nor general work.
  const react = await g.gw.run(g.request(asked('typescript_react')));
  assert.deepEqual([code(react), refusals(react), refusals(react, 'sql')], ['NO_ELIGIBLE_MODEL', ['UNQUALIFIED'], ['UNQUALIFIED']]);
  const general = await g.gw.run(g.request({ taskClass: 'code_change' }));
  assert.deepEqual([general.status === 'completed' && general.modelId, refusals(general, 'sql')], ['small', ['UNQUALIFIED']]);
});

test('work without a profile, the wrong task class and an unknown specialty are refused before anything runs', async () => {
  const g = gateway({ models: [{ entry: small }] });
  for (const over of [asked('venture_workflow'), { ...asked('d1_sql'), taskClass: 'planning' as const }, { specialty: 'toString' as Specialty }]) assert.equal(code(await g.gw.run(g.request(over))), 'REQUEST_INVALID');
  assert.equal(g.model('small').calls, 0);
  assert.throws(() => { const r = new ModelRegistry(); r.register(small); r.qualify(qualification(small, { specialty: 'cooking' as Specialty })); }, { code: 'QUALIFICATION_INVALID' });
});

test('text arrives in pieces, and the pieces are the checked answer', async () => {
  const g = gateway({ models: [{ entry: small, reply: () => 'one two  three' }] });
  const pieces: string[] = [];
  const r = await g.gw.run(g.request(), undefined, (p) => pieces.push(p));
  assert.deepEqual([pieces, r.status === 'completed' && r.output], [['one ', 'two  ', 'three'], { kind: 'text', text: 'one two  three' }]);
  // A listener that throws loses the rest of the stream. The call and its bill are unaffected.
  let seen = 0;
  const thrown = await g.gw.run(g.request(), undefined, () => { seen += 1; throw new Error('listener'); });
  assert.deepEqual([code(thrown), seen, g.ledger.reservation(thrown.reservationId!).state], ['completed', 1, 'settled']);
});

test('nothing arrives after a cancelled call, and structured output is never streamed', async () => {
  const late: { say?: (p: string) => void } = {};
  const model = new SyntheticModel(small, () => '');
  model.chat = async (_r, _s, onText) => { onText!('first'); late.say = onText!; return new Promise(() => {}); };
  const g = gateway({ models: [{ entry: small, adapter: model }] });
  const pieces: string[] = [];
  const stop = new AbortController(); setTimeout(() => stop.abort(), 20);
  assert.equal(code(await g.gw.run(g.request(), stop.signal, (p) => pieces.push(p))), 'CANCELLED');
  late.say!('too late');
  assert.deepEqual(pieces, ['first']);
  const h = gateway({ models: [{ entry: small }] });
  assert.equal(code(await h.gw.run(h.request({ input: h.chat({ output: { kind: 'json', schema: { type: 'object' } } }) }), undefined, () => {})), 'REQUEST_INVALID');
  assert.equal(h.model('small').calls, 0);
});

test('a capability that the runtime denies stops the call, and one that it does not mention does not', async () => {
  const run = async (discovered: object) => { const g = gateway({ models: [{ entry: small, adapter: new SyntheticModel(small, () => 'ok', { discovered }) }] }); const r = await g.gw.run(g.request()); return [code(r), g.model('small').calls, r.reservationId ? g.ledger.reservation(r.reservationId).billedMicros : null]; };
  assert.deepEqual((await run({ generate: false })).slice(0, 2), ['UNSUPPORTED_CAPABILITY', 0]);
  assert.deepEqual((await run({ rerank: false })).slice(0, 2), ['completed', 1]);
});

test('a runtime that keeps failing is left alone, and gets one more try after a pause', async () => {
  let now = 0; let broken = true;
  const g = gateway({ models: [{ entry: small, reply: () => (broken ? { fail: 'ADAPTER_UNAVAILABLE' } : 'ok') }], options: { monotonicMs: () => (now += 1), health: { failures: 2, pauseMs: 10_000 } } });
  const next = async () => { const r = await g.gw.run(g.request()); return [code(r), ...refusals(r)]; };
  assert.deepEqual([await next(), await next()], [['ADAPTER_UNAVAILABLE'], ['ADAPTER_UNAVAILABLE']]);
  const calls = g.model('small').calls;
  assert.deepEqual(await next(), ['MODEL_UNHEALTHY']);
  assert.equal(g.model('small').calls, calls);
  now += 10_000;
  assert.deepEqual([await next(), await next()], [['ADAPTER_UNAVAILABLE'], ['MODEL_UNHEALTHY']]);
  now += 10_000; broken = false;
  assert.deepEqual([await next(), (await g.gw.health())[0]], [['completed'], { modelId: 'small', healthy: true, failuresInARow: 0, lastCode: null }]);
});

test('an unhealthy model is never replaced silently, neither by another local model nor by a hosted one', async () => {
  const hosted = entry('hosted', { locality: 'hosted', runtime: { name: 'hosted', version: 'mock' }, rateCard: { id: 'costly', version: 1 } });
  const g = gateway({ models: [{ entry: small, reply: () => ({ fail: 'ADAPTER_UNAVAILABLE' }) }, { entry: entry('zeta') }, { entry: hosted }], options: { health: { failures: 1 }, hosted: { approve: () => true } } });
  g.ledger.addRateCard(card('costly', 1000));
  const ask = (over = {}) => g.gw.run(g.request({ allowHosted: true, sensitivity: 'public', ...over }));
  await ask();
  const r = await ask();
  assert.deepEqual([r.status, code(r), g.model('zeta').calls, g.model('hosted').calls], ['refused', 'MODEL_UNHEALTHY', 0, 0]);
  const chosen = await ask({ exclude: ['small'] });
  assert.equal(chosen.status === 'completed' && chosen.modelId, 'zeta');
});

test('a wrong answer or a cancelled call does not make a runtime unhealthy', async () => {
  let hang = false;
  const g = gateway({ models: [{ entry: small, reply: () => (hang ? { hang } : 'no JSON') }], options: { health: { failures: 1 } } });
  const json = { input: g.chat({ output: { kind: 'json', schema: { type: 'object' } } }) };
  assert.deepEqual([code(await g.gw.run(g.request(json))), code(await g.gw.run(g.request(json)))], ['OUTPUT_INVALID', 'OUTPUT_INVALID']);
  hang = true;
  const stop = new AbortController(); setTimeout(() => stop.abort(), 20);
  assert.equal(code(await g.gw.run(g.request(), stop.signal)), 'CANCELLED');
  hang = false;
  assert.equal(code(await g.gw.run(g.request())), 'completed');
});

test('a probe finds a dead runtime without a call, and does not excuse one that fails to generate', async () => {
  let up = false; let generates = true;
  const model = new SyntheticModel(small, () => (generates ? 'ok' : { fail: 'ADAPTER_PROTOCOL' }), { ping: async () => { if (!up) throw new AxalError('ADAPTER_UNAVAILABLE', 'down'); } });
  const g = gateway({ models: [{ entry: small, adapter: model }], options: { health: { failures: 1, pauseMs: 1e9 } } });
  assert.deepEqual(await g.gw.health(), [{ modelId: 'small', healthy: false, failuresInARow: 1, lastCode: 'ADAPTER_UNAVAILABLE' }]);
  assert.deepEqual([code(await g.gw.run(g.request())), model.calls], ['MODEL_UNHEALTHY', 0]);
  up = true;
  assert.equal((await g.gw.health())[0]!.healthy, true);
  generates = false;
  assert.equal(code(await g.gw.run(g.request())), 'ADAPTER_PROTOCOL');
  assert.equal((await g.gw.health())[0]!.healthy, false);
});

test('a probe that never answers ends at its limit', async () => {
  const model = new SyntheticModel(small, () => 'ok', { ping: () => new Promise(() => {}) });
  const g = gateway({ models: [{ entry: small, adapter: model }], options: { health: { failures: 1 } } });
  assert.equal((await g.gw.health(undefined, 20))[0]!.lastCode, 'TIMEOUT');
});

test('the share of the context is reported, and unknown when the runtime did not count', async () => {
  const share = async (usage: object) => { const g = gateway({ models: [{ entry: small, reply: () => ({ text: 'ok', usage }) }] }); const r = await g.gw.run(g.request()); return r.status === 'completed' ? r.contextUsedPpm : code(r); };
  assert.equal(await share({ inputTokens: 200, cachedInputTokens: 0, outputTokens: 50 }), 250_000);
  assert.equal(await share({ outputTokens: null }), null);
});
