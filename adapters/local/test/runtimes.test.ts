/** The runtimes here are scripted. Nothing was run against a real one. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { digestOf, sha256 } from '#shared';
import { SyntheticModel, type ModelEntry } from '../../../src/inference/index.ts';
import { discoverRuntimes, LlamaCppAdapter, MlxAdapter, OllamaAdapter, openRuntime, parseRuntimeSettings, weightsDigest, type LocalTarget, type RuntimeSetting, type Transport } from '../index.ts';

const model = (id: string, over: Partial<ModelEntry> = {}): ModelEntry => ({
  id, locality: 'local', source: { repository: 'synthetic/x', revision: '1'.repeat(40), baseRepository: 'synthetic/x', baseRevision: '1'.repeat(40) }, weightsDigest: digestOf(id), quantization: 'none', templateDigest: null, runtime: { name: 'llama.cpp', version: 'b1' },
  license: { spdx: 'Apache-2.0', evidenceDigest: digestOf('l'), commercialUse: 'permitted', decisionId: 'dec_synthetic1', expiresAt: null }, capabilities: ['generate'], contextTokens: 100, maxOutputTokens: 10, parallel: 1,
  memory: { peakBytes: 1, basis: 'projected' }, power: { milliwatts: 1, basis: 'rated_maximum' }, embeddingDimensions: null, rateCard: { id: 'x', version: 1 }, ...over,
});
const at = { socketPath: '/run/axal/m.sock' };
const llama = (over: object = {}): RuntimeSetting => ({ modelId: 'm', runtime: 'llama.cpp', at, weightFiles: ['/models/m.gguf'], ...over }) as RuntimeSetting;

test('settings name a place on this machine and never code', () => {
  const good = [llama(), { modelId: 'o', runtime: 'ollama', at: { host: '127.0.0.1', port: 11434 }, name: 'x/coder:30b' }, { modelId: 'q', runtime: 'mlx-lm', modelDirectory: '/models/q', python: '/venv/bin/python' }];
  assert.deepEqual(parseRuntimeSettings(good), good);
  for (const [name, bad] of [
    ['no list', llama()], ['another kind', [llama({ runtime: 'custom' })]], ['a module', [llama({ module: './evil.ts' })]], ['an own backend', [{ modelId: 'q', runtime: 'mlx-lm', modelDirectory: '/m', backend: '/tmp/evil.py' }]],
    ['a remote host', [llama({ at: { host: '10.0.0.2', port: 80 } })]], ['a name', [llama({ at: { host: 'localhost', port: 80 } })]], ['a URL', [llama({ at: 'http://127.0.0.1' })]], ['both places', [llama({ at: { ...at, host: '127.0.0.1', port: 1 } })]],
    ['a relative path', [llama({ weightFiles: ['m.gguf'] })]], ['a detour', [llama({ weightFiles: ['/models/../etc/x'] })]], ['a socket detour', [llama({ at: { socketPath: '/run/../x' } })]], ['a directory detour', [{ modelId: 'q', runtime: 'mlx-lm', modelDirectory: '/m/../q' }]], ['a detour to python', [{ modelId: 'q', runtime: 'mlx-lm', modelDirectory: '/m', python: '/v/../python' }]],
    ['no files', [llama({ weightFiles: [] })]], ['a repository in the place of a directory', [{ modelId: 'q', runtime: 'mlx-lm', modelDirectory: 'org/model' }]], ['a model twice', [llama(), llama()]],
  ] as const) assert.throws(() => parseRuntimeSettings(bad), { code: 'CONFIG_INVALID' }, name);
  // An error must not repeat a local path.
  try { parseRuntimeSettings([llama({ weightFiles: ['secret-place/m.gguf'] })]); assert.fail(); } catch (e) { assert.ok(!JSON.stringify([e, (e as Error).message]).includes('secret-place')); }
});

test('a setting opens one of three adapters, for the registered model that it names', () => {
  const places: LocalTarget[] = [];
  const connect = (p: LocalTarget): Transport => { places.push(p); return () => Promise.reject(new Error('not called')); };
  const retrieval = (use: 'embed' | 'rerank'): Partial<ModelEntry> => ({ capabilities: [use], embeddingDimensions: use === 'embed' ? 4 : null });
  const chat = openRuntime(model('m'), llama(), connect);
  assert.ok(chat instanceof LlamaCppAdapter && chat.chat && !chat.embed && !chat.rerank);
  const embed = openRuntime(model('m', retrieval('embed')), llama(), connect); assert.ok(embed.embed && !embed.chat && !embed.rerank);
  const rerank = openRuntime(model('m', retrieval('rerank')), llama(), connect); assert.ok(rerank.rerank && !rerank.chat && !rerank.embed);
  const o: RuntimeSetting = { modelId: 'm', runtime: 'ollama', at: { host: '::1', port: 5 }, name: 'x' };
  const ollama = { runtime: { name: 'ollama', version: '1' } } as const;
  assert.ok(openRuntime(model('m', ollama), o, connect) instanceof OllamaAdapter);
  assert.deepEqual([places.length, places.at(-1)], [4, { host: '::1', port: 5 }]);
  const mlx: RuntimeSetting = { modelId: 'm', runtime: 'mlx-lm', modelDirectory: '/models/m' };
  assert.ok(openRuntime(model('m', { runtime: { name: 'mlx-lm', version: '1' } }), mlx) instanceof MlxAdapter);
  assert.throws(() => openRuntime(model('m', { ...ollama, ...retrieval('rerank') }), o, connect), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.throws(() => openRuntime(model('m', { runtime: { name: 'mlx-lm', version: '1' }, ...retrieval('embed') }), mlx), { code: 'UNSUPPORTED_CAPABILITY' });
  for (const other of [model('other'), model('m', ollama), model('m', { locality: 'synthetic' })]) assert.throws(() => openRuntime(other, llama(), connect), { code: 'CONFIG_INVALID' });
});

function served(t: TestContext, over: object = {}): { entry: ModelEntry; asked: string[]; adapter: LlamaCppAdapter } {
  const dir = mkdtempSync(join(tmpdir(), 'axal-runtime-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, 'm.gguf'); writeFileSync(file, 'synthetic weights');
  const asked: string[] = [];
  const replies: Record<string, object> = { '/health': { status: 'ok' }, '/props': { model_path: file, build_info: 'b1', default_generation_settings: { n_ctx: 100 }, modalities: { vision: false } }, '/lora-adapters': [], ...over };
  const transport: Transport = async ({ path }) => { asked.push(path); return { status: replies[path] ? 200 : 503, chunks: (async function* () { yield JSON.stringify(replies[path] ?? {}); })() }; };
  return { asked, adapter: new LlamaCppAdapter({ transport, weightFiles: [file], mode: 'chat' }), entry: model('m', { weightsDigest: weightsDigest([{ name: 'm.gguf', size: 17, sha256: sha256('synthetic weights').slice(7) }]) }) };
}
const unknown = { generate: null, reason: null, tool_proposal: null, embed: null, rerank: null, image_input: null };

test('a server that was started without embeddings or rankings is not ready for them', async () => {
  const found = async (mode: 'embedding' | 'reranking', status: number) => {
    const sent: unknown[] = [], transport: Transport = async ({ method, path, body }) => { if (method === 'POST') sent.push([path, body]); return { status: method === 'POST' ? status : 200, chunks: (async function* () { yield '{}'; })() }; };
    return [await new LlamaCppAdapter({ transport, weightFiles: [], mode }).discover(AbortSignal.timeout(1000)), sent];
  };
  assert.deepEqual(await found('embedding', 501), [{ embed: false }, [['/v1/embeddings', {}]]], 'the request is empty');
  assert.deepEqual(await found('reranking', 501), [{ rerank: false }, [['/v1/rerank', {}]]]);
  assert.deepEqual((await found('embedding', 400))[0], {}, 'an answer that proves nothing stays unknown');
  await assert.rejects(found('embedding', 503), { code: 'ADAPTER_UNAVAILABLE' });
});

test('discovery tells which approved runtime is ready, without running a model', async (t) => {
  const s = served(t);
  assert.deepEqual(await discoverRuntimes([s]), [{ modelId: 'm', state: 'ready', code: null, discovered: { ...unknown, image_input: false } }]);
  assert.deepEqual([...new Set(s.asked)].sort(), ['/health', '/lora-adapters', '/props'], 'nothing was generated');
  const off = served(t, { '/health': undefined });
  const loading = served(t, { '/health': { status: 'loading model' } });
  const states = await discoverRuntimes([
    off, loading, { ...s, entry: { ...s.entry, weightsDigest: digestOf('other') } }, { ...s, entry: { ...s.entry, capabilities: ['generate', 'image_input'] } },
    { entry: s.entry, adapter: new MlxAdapter({ modelDirectory: '/absent', contextTokens: 10 }) },
  ]);
  assert.deepEqual(states.map((x) => [x.state, x.code]), [['unavailable', 'ADAPTER_UNAVAILABLE'], ['unavailable', 'ADAPTER_UNAVAILABLE'], ['mismatch', 'MODEL_MISMATCH'], ['incapable', 'UNSUPPORTED_CAPABILITY'], ['not_started', null]]);
  assert.deepEqual(states.at(-1)!.discovered, unknown, 'what nobody asked stays unknown');
});

test('a runtime that hangs or fails holds nobody up', async () => {
  const e = model('m');
  const hang = new SyntheticModel(e, () => '', { ping: () => new Promise(() => {}) });
  const broken = new SyntheticModel(e, () => '', { ping: () => Promise.reject(new Error('/private/path')) });
  const remote = new OllamaAdapter({ transport: async ({ path }) => ({ status: 200, chunks: (async function* () { yield JSON.stringify(path === '/api/tags' ? { models: [{ name: 'x', remote_host: 'https://example.invalid' }] } : {}); })() }), model: 'x', contextTokens: 100, mode: 'chat' });
  const r = await discoverRuntimes([{ entry: e, adapter: hang }, { entry: e, adapter: broken }, { entry: e, adapter: remote }], { timeoutMs: 30 });
  assert.deepEqual(r.map((x) => [x.state, x.code]), [['unavailable', 'TIMEOUT'], ['unavailable', 'ADAPTER_PROTOCOL'], ['mismatch', 'NETWORK_DISABLED']]);
  assert.ok(!JSON.stringify(r).includes('private'));
  assert.equal((await discoverRuntimes([{ entry: e, adapter: hang }], { signal: AbortSignal.abort() }))[0]!.code, 'CANCELLED');
});
