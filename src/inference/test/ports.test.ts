import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256, type Sha256Digest } from '#shared';
import { budgetPort, type BudgetPort } from '../../ledger/index.ts';
import { gatewayEmbedder, gatewayReranker, policyAuthorizer, storeEvidence, type InferencePolicyEngine } from '../index.ts';
import { entry, gateway } from './support.ts';

type Signed = { taskId: string; capability: string; resource: { type: string; id: string; dataClass: string }; cost: number };
/** Behaves like #4's engine where the gateway depends on it: one use per request, and a hold per use. */
class Engine implements InferencePolicyEngine {
  port: BudgetPort | null = null; revoked = false; rechecks = 0; revokeAfter = Infinity;
  readonly used = new Set<unknown>();
  authorize(s: { request: unknown; proof: unknown }) {
    const request = s.request as Signed;
    if (s.proof !== 'signed') return { allowed: false as const, code: 'REQUEST_FORGED' };
    if (this.used.has(request)) return { allowed: false as const, code: 'REQUEST_REPLAYED' };
    this.used.add(request);
    const budgetKey = `req_${this.used.size}`;
    const held = this.port!.reserve({ key: budgetKey, taskId: request.taskId, currency: 'USD', micros: request.cost });
    return held.ok ? { allowed: true as const, budgetKey, receipt: { entry: { digest: budgetKey } }, request } : { allowed: false as const, code: held.code };
  }
  recheck(): string | null { this.rechecks += 1; return this.revoked || this.rechecks > this.revokeAfter ? 'GRANT_REVOKED' : null; }
}
function setup(over: { humanReviewed?: () => boolean } = {}) {
  const engine = new Engine();
  const g = gateway({ models: [{ entry: entry('a') }, { entry: entry('b', { rateCard: { id: 'dear', version: 1 } }) }], authorizer: policyAuthorizer({ engine, rightsValid: () => true, ...over }) });
  engine.port = budgetPort(g.ledger);
  const sign = (o: Partial<Signed> = {}, dataClass = 'internal_engineering', id = 'a') => ({ proof: 'signed', request: { taskId: g.task.id, capability: 'inference.local', resource: { type: 'model', id, dataClass }, cost: 100_000, ...o } });
  const left = () => g.ledger.account(g.task.id).available.costMicros;
  return { ...g, engine, sign, left };
}

test('the signed hold becomes the one reservation of the call', async () => {
  const s = setup();
  const r = await s.gw.run(s.request({ authorization: s.sign() }));
  assert.equal(r.status, 'completed');
  const states = s.ledger.attempts([s.task.id]).map((a) => a.state);
  assert.deepEqual(states, ['released', 'settled']);
  assert.ok(s.left() > 999_000);
});

test('a permission covers the model it names, even when another one is cheaper', async () => {
  const s = setup();
  const r = await s.gw.run(s.request({ authorization: s.sign({}, 'internal_engineering', 'b') }));
  assert.equal(r.status === 'completed' && r.modelId, 'b');
  assert.deepEqual(r.route!.considered[0]!.refusals, ['NOT_AUTHORIZED']);
});

for (const [name, make, code] of [
  ['no proof', () => undefined, 'NOT_AUTHORIZED'],
  ['a forged proof', (s: ReturnType<typeof setup>) => ({ ...s.sign(), proof: 'copied' }), 'NOT_AUTHORIZED'],
  ['another capability', (s: ReturnType<typeof setup>) => s.sign({ capability: 'patch.write' }), 'NOT_AUTHORIZED'],
  ['a less sensitive data class', (s: ReturnType<typeof setup>) => s.sign({}, 'public_source'), 'NOT_AUTHORIZED'],
  ['an unknown data class', (s: ReturnType<typeof setup>) => s.sign({}, 'customer_data'), 'NOT_AUTHORIZED'],
  ['an unregistered model', (s: ReturnType<typeof setup>) => s.sign({}, 'internal_engineering', 'missing'), 'NO_ELIGIBLE_MODEL'],
  ['a price above the signed cost', (s: ReturnType<typeof setup>) => s.sign({ cost: 1 }), 'BUDGET_EXCEEDED'],
] as const) test(`refused with nothing run and nothing held: ${name}`, async () => {
  const s = setup();
  const r = await s.gw.run(s.request({ authorization: make(s) }));
  assert.equal(r.status === 'refused' && r.code, code);
  assert.equal(s.model('a').calls + s.model('b').calls, 0);
  assert.equal(s.left(), 1_000_000);
});

test('one signed request runs once', async () => {
  const s = setup();
  const authorization = s.sign();
  assert.equal((await s.gw.run(s.request({ authorization }))).status, 'completed');
  assert.equal((await s.gw.run(s.request({ authorization }))).status, 'refused');
  assert.equal(s.model('a').calls, 1);
});

test('a permission revoked before the reservation, or between it and the model, stops the call', async () => {
  const early = setup();
  early.engine.revoked = true;
  const a = await early.gw.run(early.request({ authorization: early.sign() }));
  assert.equal(a.status === 'refused' && a.code, 'NOT_AUTHORIZED');
  assert.equal(early.left(), 1_000_000);
  const late = setup();
  late.engine.revokeAfter = 1;
  const b = await late.gw.run(late.request({ authorization: late.sign() }));
  assert.equal(b.status === 'failed' && b.code, 'NOT_AUTHORIZED');
  assert.equal(late.model('a').calls, 0);
});

test('high risk stops without a human review and returns its hold', async () => {
  const s = setup();
  assert.equal((await s.gw.run(s.request({ riskTier: 'high', authorization: s.sign() }))).status, 'review_required');
  assert.equal(s.left(), 1_000_000);
  const reviewed = setup({ humanReviewed: () => true });
  assert.equal((await reviewed.gw.run(reviewed.request({ riskTier: 'high', authorization: reviewed.sign() }))).status, 'completed');
});

const calls = (g: ReturnType<typeof gateway>) => () => { const { capability: _c, taskClass: _t, sensitivity: _s, input: _i, ...rest } = g.request(); return rest; };
test('retrieval gets local embeddings and scores through the gateway, tied to one exact model', async () => {
  const e = entry('embedder', { capabilities: ['embed'], embeddingDimensions: 8, maxOutputTokens: 0 });
  const k = entry('reranker', { capabilities: ['rerank'], maxOutputTokens: 0 });
  const g = gateway({ models: [{ entry: e, qualify: { taskClass: 'embedding' } }, { entry: k, qualify: { taskClass: 'reranking' } }] });
  const model = (id: string) => ({ id, digest: g.registry.get(id)!.digest, sensitivity: 'internal' as const });
  const embedder = gatewayEmbedder(g.gw, { ...model('embedder'), dims: 8 }, calls(g));
  const vectors = await embedder.embed(['one', 'two']);
  assert.ok(vectors.length === 2 && vectors[0] instanceof Float32Array && vectors[0].length === 8);
  assert.match(embedder.model, /^embedder@sha256:/);
  assert.deepEqual(await embedder.embed([]), []);
  assert.deepEqual(await gatewayReranker(g.gw, model('reranker'), calls(g)).score('red fox', ['blue', 'red fox']), [0, 2]);
  const other = gatewayEmbedder(g.gw, { ...model('embedder'), digest: 'sha256:other' as Sha256Digest, dims: 8 }, calls(g));
  await assert.rejects(other.embed(['one']), { code: 'MODEL_MISMATCH' });
  assert.ok(g.ledger.attempts([g.task.id]).every((a) => a.state === 'settled'));
});

test('a passage that the store no longer returns stops the call', async () => {
  const store = new Map([['c1', 'the retry limit is three']]);
  const evidence = storeEvidence({ read: (id) => { const text = store.get(id); return text === undefined ? null : { chunkId: id, text, digest: sha256(text) }; }, sensitivityOf: () => 'internal' });
  let prompt = '';
  const g = gateway({ models: [{ entry: entry('a'), reply: (r) => { prompt = JSON.stringify(r.messages); return 'ok'; } }], options: { evidence } });
  const ask = () => g.gw.run(g.request({ input: g.chat({ evidenceIds: ['c1'] }) }));
  const r = await ask();
  assert.deepEqual(r.status === 'completed' && r.evidenceUsed, ['c1']);
  assert.match(prompt, /retry limit is three/);
  store.delete('c1');
  const gone = await ask();
  assert.equal(gone.status === 'refused' && gone.code, 'EVIDENCE_REFUSED');
});


test('a permission for another task is refused, and its hold is given back', () => {
  const s = setup(); let checked = 0;
  const verdict = { allowed: true as const, code: 'ALLOWED' as const, request: { taskId: 'task_other', capability: 'inference.local', resource: { type: 'model', id: 'a', dataClass: 'internal_engineering' } }, budgetKey: 'req_other', receipt: { entry: { digest: 'sha256:x' } } };
  const a = policyAuthorizer({ engine: { authorize: () => { checked += 1; return verdict; }, recheck: () => null } as unknown as InferencePolicyEngine, rightsValid: () => true });
  const use = { taskId: s.task.id, taskDigest: s.task.digest as Sha256Digest, action: 'inference.generate' as const, sensitivity: 'internal' as const, riskTier: 'low' as const, images: 0 };
  const got = a.authorize(use, s.sign());
  assert.deepEqual([got.allowed, got.reason, got.holdKey, checked], [false, 'REQUEST_MISMATCH', 'req_other', 1]);
  assert.equal(a.authorize({ ...use, taskId: 'task_other' }, s.sign()).allowed, true);
});

test('permission for local inference never reaches a hosted model', async () => {
  const hosted = entry('cloud', { locality: 'hosted', runtime: { name: 'hosted', version: 'mock' } });
  const engine = new Engine();
  let asked = 0;
  const g = gateway({ models: [{ entry: hosted }], authorizer: policyAuthorizer({ engine, rightsValid: () => true }), options: { hosted: { approve: () => { asked += 1; return true; } } } });
  engine.port = budgetPort(g.ledger);
  const authorization = { proof: 'signed', request: { taskId: g.task.id, capability: 'inference.local', resource: { type: 'model', id: 'cloud', dataClass: 'public_source' }, cost: 100_000 } };
  const r = await g.gw.run(g.request({ sensitivity: 'public', allowHosted: true, authorization }));
  assert.deepEqual(r.route!.considered[0]!.refusals, ['HOSTED_DISABLED']);
  assert.deepEqual([asked, g.model('cloud').calls, g.ledger.account(g.task.id).reserved.costMicros], [0, 0, 0]);
});
