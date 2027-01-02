import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '#shared';
import { MemoryGovernor, type ChatRequest, type ModelEntry } from '../../../src/inference/index.ts';
import { configDigestIn, hashWeights, LlamaCppAdapter, localTransport, MlxAdapter, OllamaAdapter, weightsDigest, type Transport } from '../index.ts';
import type { LocalIdentity } from '../identity.ts';
import { writeRandomModels } from '../interop/random-models.ts';

const signal = new AbortController().signal;
const request = (over: Partial<ChatRequest> = {}): ChatRequest => ({ requestId: 'r1', messages: [{ role: 'user', content: 'hello there' }], images: [], maxOutputTokens: 5, temperatureMilli: 200, seed: 7, reasoning: false, jsonSchema: null, ...over });
type Reply = { status?: number; body: unknown } | { chunks: string[] };
/** What a server with one plain model says. Its tokenizer has one token for a letter, and `<|x|>` is a control token. */
const DEFAULTS: Record<string, (body: any) => Reply> = {
  '/lora-adapters': () => ({ body: [] }),
  '/tokenize': ({ content, parse_special }) => ({ body: { tokens: [...(parse_special ? content.replaceAll('<|x|>', 'X') : content)] } }),
};
/** Answers from a table and records what was sent. The shapes follow the pinned server documentation. */
function fake(replies: Record<string, Reply>): { transport: Transport; sent: { path: string; body: any }[] } {
  const sent: { path: string; body: any }[] = [];
  return { sent, transport: async ({ path, body }) => {
    sent.push({ path, body });
    const r = replies[path] ?? DEFAULTS[path]?.(body) ?? { status: 404, body: {} };
    const chunks = 'chunks' in r ? r.chunks : [JSON.stringify(r.body)];
    return { status: 'chunks' in r ? 200 : r.status ?? 200, chunks: (async function* () { yield* chunks; })() };
  } };
}
function directory(t: TestContext, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'axal-adapter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const sse = (...events: unknown[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';

test('only loopback addresses and Unix sockets are accepted', () => {
  for (const target of [{ host: 'localhost', port: 80 }, { host: '0.0.0.0', port: 80 }, { host: '10.0.0.2', port: 80 }, { host: '127.0.0.1', port: 0 }, { socketPath: 'relative.sock' }]) assert.throws(() => localTransport(target as never), { code: 'NETWORK_DISABLED' });
  localTransport({ host: '127.0.0.1', port: 8080 });
});

test('llama.cpp: identity comes from the hashed file, not from the name', async (t) => {
  const dir = directory(t, { 'm.gguf': 'synthetic weights' });
  const file = join(dir, 'm.gguf');
  const props = { model_path: file, build_info: 'b9000-abc', chat_template: '{{x}}', default_generation_settings: { n_ctx: 4096 } };
  const id = await new LlamaCppAdapter({ ...fake({ '/props': { body: props } }), weightFiles: [file], mode: 'chat' }).describe(signal);
  const expected = weightsDigest([{ name: 'm.gguf', size: 17, sha256: sha256('synthetic weights').slice(7) }]);
  assert.deepEqual(id, { runtime: 'llama.cpp', runtimeVersion: 'b9000-abc', weightsDigest: expected, templateDigest: sha256('{{x}}'), contextTokens: 4096, locality: 'local' });
  writeFileSync(file, 'other weights');
  assert.notEqual(await hashWeights([file], signal), expected);
  await assert.rejects(new LlamaCppAdapter({ ...fake({ '/props': { body: { ...props, model_path: '/else/m.gguf' } } }), weightFiles: [file], mode: 'chat' }).describe(signal), { code: 'MODEL_MISMATCH' });
  await assert.rejects(hashWeights([join(dir, 'absent.gguf')], signal), { code: 'ADAPTER_UNAVAILABLE' });
});

test('llama.cpp: a streamed answer, with usage and a schema', async () => {
  const body = sse({ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: { reasoning_content: 'hidden' } }] }, { choices: [{ delta: { content: '{"a"' } }] }, { choices: [{ delta: { content: ':1}' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 4 } } });
  // Split in the middle of a line, as a socket would.
  const { transport, sent } = fake({ '/v1/chat/completions': { chunks: [': ping\n\n', body.slice(0, 95), body.slice(95)] } });
  let now = 0;
  const r = await new LlamaCppAdapter({ transport, weightFiles: [], mode: 'chat', monotonicMs: () => (now += 5) }).chat!(request({ jsonSchema: { type: 'object' } }), signal);
  assert.deepEqual(r, { text: '{"a":1}', finishReason: 'stop', usage: { inputTokens: 12, cachedInputTokens: 4, outputTokens: 6 }, timeToFirstTokenMs: 5, peakMemoryBytes: null });
  const asked = sent.find((x) => x.path === '/v1/chat/completions')!.body;
  assert.deepEqual([asked.max_tokens, asked.temperature, asked.seed, asked.response_format.type, asked.chat_template_kwargs], [5, 0.2, 7, 'json_schema', { enable_thinking: false }]);
  // What the flags of the server would otherwise decide.
  assert.deepEqual([asked.top_k, asked.top_p, asked.min_p, asked.repeat_penalty, asked.presence_penalty, asked.frequency_penalty, asked.dry_multiplier], [40, 0.95, 0.05, 1, 0, 0, 0]);
});

test('llama.cpp: cut streams, errors and refusals are typed and never repeat the prompt', async () => {
  const chat = (reply: Reply) => new LlamaCppAdapter({ ...fake({ '/v1/chat/completions': reply }), weightFiles: [], mode: 'chat' }).chat!(request(), signal);
  await assert.rejects(chat({ chunks: [sse({ choices: [{ delta: { content: 'half' } }] })] }), { code: 'ADAPTER_PROTOCOL' });
  await assert.rejects(chat({ chunks: ['data: {broken\n\n'] }), { code: 'ADAPTER_PROTOCOL' });
  await assert.rejects(chat({ chunks: [sse({ error: { message: 'hello there' } })] }), (e: Error) => !e.message.includes('hello there'));
  await assert.rejects(chat({ status: 400, body: { error: 'hello there' } }), (e: Error & { code?: string }) => e.code === 'ADAPTER_PROTOCOL' && !e.message.includes('hello there'));
  await assert.rejects(chat({ status: 503, body: {} }), { code: 'ADAPTER_UNAVAILABLE', retryable: true });
  // Unreported usage stays unknown.
  assert.equal((await chat({ chunks: [sse({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] })] })).usage.outputTokens, null);
});

test('llama.cpp: tokens are counted with the template, and items return in input order', async () => {
  const counted = fake({ '/apply-template': { body: { prompt: '<user>hello' } } });
  assert.equal(await new LlamaCppAdapter({ ...counted, weightFiles: [], mode: 'chat' }).countTokens!(request().messages, signal), 11);
  assert.equal(counted.sent.at(-1)!.body.content, '<user>hello');
  const embed = (data: unknown) => new LlamaCppAdapter({ ...fake({ '/v1/embeddings': { body: { data, usage: { prompt_tokens: 3 } } } }), weightFiles: [], mode: 'embedding' });
  assert.deepEqual((await embed([{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }]).embed!(['a', 'b'], signal)).vectors, [[1], [2]]);
  await assert.rejects(embed([{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }]).embed!(['a', 'b'], signal), { code: 'ADAPTER_PROTOCOL' });
  await assert.rejects(embed([{ index: 0, embedding: [1] }]).embed!(['a', 'b'], signal), { code: 'ADAPTER_PROTOCOL' });
  const ranker = new LlamaCppAdapter({ ...fake({ '/v1/rerank': { body: { results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: -1 }], usage: { prompt_tokens: 8 } } } }), weightFiles: [], mode: 'reranking' });
  assert.deepEqual((await ranker.rerank!('q', ['a', 'b'], signal)).scores, [-1, 0.9]);
  assert.deepEqual([ranker.chat, ranker.embed, embed([]).rerank], [undefined, undefined, undefined]);
});

test('Ollama: a model that runs in the cloud is refused, before and during a call', async () => {
  const hash = 'c'.repeat(64);
  const base = { '/api/version': { body: { version: '0.40.25' } }, '/api/show': { body: { template: 'T' } } };
  const adapter = (replies: Record<string, Reply>, model = 'coder:30b') => new OllamaAdapter({ ...fake({ ...base, ...replies }), model, contextTokens: 8192, mode: 'chat' });
  const tags = (over: object = {}): Reply => ({ body: { models: [{ name: 'coder:30b', digest: hash, ...over }] } });
  assert.deepEqual(await adapter({ '/api/tags': tags() }).describe(signal), { runtime: 'ollama', runtimeVersion: '0.40.25', weightsDigest: `sha256:${hash}`, templateDigest: sha256('T'), contextTokens: 8192, locality: 'local' });
  await assert.rejects(adapter({ '/api/tags': tags({ remote_host: 'https://example.com' }) }).describe(signal), { code: 'NETWORK_DISABLED' });
  await assert.rejects(adapter({ '/api/tags': tags(), '/api/show': { body: { remote_model: 'x' } } }).describe(signal), { code: 'NETWORK_DISABLED' });
  await assert.rejects(adapter({ '/api/tags': tags({ name: 'coder:480b-cloud' }) }, 'coder:480b-cloud').describe(signal), { code: 'NETWORK_DISABLED' });
  await assert.rejects(adapter({ '/api/tags': { body: { models: [] } } }).describe(signal), { code: 'ADAPTER_UNAVAILABLE' });
  const lines = (...e: object[]): Reply => ({ chunks: e.map((x) => `${JSON.stringify(x)}\n`) });
  await assert.rejects(adapter({ '/api/chat': lines({ message: { content: 'a' }, remote_host: 'https://example.com' }) }).chat!(request(), signal), { code: 'NETWORK_DISABLED' });
  const r = await adapter({ '/api/chat': lines({ message: { content: 'a' } }, { message: { content: 'b' }, done: true, done_reason: 'length', prompt_eval_count: 9, eval_count: 5 }) }).chat!(request(), signal);
  assert.deepEqual([r.text, r.finishReason, r.usage], ['ab', 'length', { inputTokens: 9, cachedInputTokens: null, outputTokens: 5 }]);
  await assert.rejects(adapter({ '/api/chat': lines({ message: { content: 'a' } }) }).chat!(request(), signal), { code: 'ADAPTER_PROTOCOL' });
});

test('streaming hands over each visible piece, and never the hidden reasoning', async () => {
  const pieces: string[] = [];
  const body = sse({ choices: [{ delta: { reasoning_content: 'hidden' } }] }, { choices: [{ delta: { content: 'a' } }] }, { choices: [{ delta: { content: 'b' }, finish_reason: 'stop' }] });
  await new LlamaCppAdapter({ ...fake({ '/v1/chat/completions': { chunks: [body] } }), weightFiles: [], mode: 'chat' }).chat!(request(), signal, (p) => pieces.push(p));
  const lines = [{ message: { thinking: 'hidden', content: '' } }, { message: { content: 'c' } }, { message: { content: '' }, done: true, done_reason: 'stop' }].map((x) => `${JSON.stringify(x)}\n`);
  await new OllamaAdapter({ ...fake({ '/api/chat': { chunks: lines } }), model: 'm', contextTokens: 8, mode: 'chat' }).chat!(request(), signal, (p) => pieces.push(p));
  assert.deepEqual(pieces, ['a', 'b', 'c']);
});

test('capabilities and readiness come from the server, and an older server leaves them unknown', async () => {
  const llama = (replies: Record<string, Reply>) => new LlamaCppAdapter({ ...fake(replies), weightFiles: [], mode: 'chat' });
  assert.deepEqual([await llama({ '/props': { body: { modalities: { vision: false } } } }).discover(signal), await llama({ '/props': { body: {} } }).discover(signal)], [{ image_input: false }, {}]);
  await llama({ '/health': { body: { status: 'ok' } } }).ping(signal);
  await assert.rejects(llama({ '/health': { status: 503, body: { error: { message: 'Loading model' } } } }).ping(signal), { code: 'ADAPTER_UNAVAILABLE' });
  const ollama = (show: object) => new OllamaAdapter({ ...fake({ '/api/show': { body: show }, '/api/version': { body: { version: '1' } } }), model: 'm', contextTokens: 8, mode: 'chat' });
  assert.deepEqual(await ollama({ capabilities: ['completion', 'vision'] }).discover(signal), { generate: true, tool_proposal: true, reason: false, image_input: true, embed: false, rerank: false });
  assert.deepEqual(await ollama({}).discover(signal), {});
  await assert.rejects(ollama({ remote_host: 'https://example.com', capabilities: [] }).discover(signal), { code: 'NETWORK_DISABLED' });
  await ollama({}).ping(signal);
});

test('a real socket: answers, cancellation, redirects and size', async (t) => {
  // In a child process, because this process cannot open sockets.
  const dir = directory(t, {});
  const child = spawn(process.execPath, [fileURLToPath(new URL('./socket-check.ts', import.meta.url)), join(dir, 's.sock')], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
  await new Promise((r) => child.on('close', r));
  assert.deepEqual(JSON.parse(out), { answer: { ok: true, host: 'localhost' }, cancelled: 'CANCELLED', serverSawClose: true, redirect: 'ADAPTER_PROTOCOL', dropped: 'ADAPTER_UNAVAILABLE', absent: 'ADAPTER_UNAVAILABLE' });
});

const hasPython = spawnSync('python3', ['--version']).status === 0;
if (process.env['AXAL_REQUIRE_PYTHON'] === '1') test('Python is present for the MLX backend', () => assert.ok(hasPython));
const skip = hasPython ? false : 'python3 is not installed';

/** Loads the real backend file on top of stub mlx modules. It tests our code, not MLX. */
const STUBS = `
import importlib.metadata, sys, time, types
from types import SimpleNamespace as N
mx = types.ModuleType("mlx.core"); mlx = types.ModuleType("mlx"); lm = types.ModuleType("mlx_lm"); su = types.ModuleType("mlx_lm.sample_utils")
mx.random = N(seed=lambda s: None); mx.reset_peak_memory = lambda: None; mx.get_peak_memory = lambda: 12345
class Tok:
    added_tokens_decoder = {1: N(content="<|x|>", special=True), 2: N(content="<tool>", special=False)}
    def apply_chat_template(self, messages, add_generation_prompt, tokenize, enable_thinking): return list(range(sum(len(m["content"].split()) for m in messages)))
def load(path, trust_remote_code=False): assert not trust_remote_code; return object(), Tok()
state = N(ms=0)
mx.random.seed = lambda s: setattr(state, "ms", s if s >= 100 else 0)
def stream_generate(model, tok, prompt, max_tokens, sampler):
    time.sleep(state.ms / 2000)
    for i in range(1, max_tokens + 1): yield N(text=f"w{i} ", generation_tokens=i, finish_reason="length" if i == max_tokens else None)
lm.load = load; lm.stream_generate = stream_generate; su.make_sampler = lambda temp: None; mlx.core = mx
sys.modules.update({"mlx": mlx, "mlx.core": mx, "mlx_lm": lm, "mlx_lm.sample_utils": su})
importlib.metadata.version = lambda name: {"mlx-lm": "0.32.2", "mlx": "0.33.0"}[name]
`;
const BACKEND = fileURLToPath(new URL('../mlx_backend.py', import.meta.url));

test('MLX: the backend runs in the worker protocol and reports measured usage', { skip }, async (t) => {
  const dir = directory(t, { 'model.safetensors': 'synthetic', 'chat_template.jinja': 'T', 'config.json': '{}', 'stub.py': `${STUBS}\nexec(compile(open(${JSON.stringify(BACKEND)}).read(), "mlx_backend.py", "exec"))\n` });
  const adapter = new MlxAdapter({ modelDirectory: dir, contextTokens: 10, backend: join(dir, 'stub.py') });
  t.after(() => adapter.close());
  const configDigest = await configDigestIn(dir, signal);
  assert.deepEqual(await adapter.describe(signal), { runtime: 'mlx-lm', runtimeVersion: '0.32.2+mlx-0.33.0', weightsDigest: weightsDigest([{ name: 'model.safetensors', size: 9, sha256: sha256('synthetic').slice(7) }]), templateDigest: sha256('T'), contextTokens: 10, locality: 'local', configDigest });
  assert.equal(await adapter.countTokens(request().messages, signal), 2);
  const r = await adapter.chat(request(), signal);
  assert.deepEqual([r.text, r.finishReason, r.usage, r.peakMemoryBytes], ['w1 w2 w3 w4 w5 ', 'length', { inputTokens: 2, cachedInputTokens: 0, outputTokens: 5 }, 12345]);
  assert.ok(r.timeToFirstTokenMs !== null);
  const pieces: string[] = []; assert.equal((await adapter.chat(request(), signal, (p) => { pieces.push(p); })).text, 'w1 w2 w3 w4 w5 '); assert.deepEqual(pieces, ['w1 ', 'w2 ', 'w3 ', 'w4 ', 'w5 ']);
  // The worker answers one call at a time, so the later answer waited for the whole earlier one.
  const both = await Promise.all([adapter.chat(request({ seed: 700 }), signal), adapter.chat(request({ seed: 700 }), signal)]);
  const [early, late] = both.map((x) => x.timeToFirstTokenMs!).sort((a, b) => a - b);
  assert.ok(late! >= 700 && late! - early! >= 300, `${early} and ${late} ms`);
  await assert.rejects(adapter.chat(request({ maxOutputTokens: 9 }), signal), { code: 'CONTEXT_EXCEEDED' });
  const says = (content: string) => adapter.countTokens([{ role: 'system', content: 'rules' }, { role: 'user', content }], signal);
  await assert.rejects(says('a <|x|> b'), (e: Error & { code?: string }) => e.code === 'CONTROL_TOKEN' && !e.message.includes('<|x|>'));
  assert.equal(await says('a <tool> b'), 4);
  await assert.rejects(adapter.chat(request({ images: [{}] as never }), signal), { code: 'UNSUPPORTED_CAPABILITY' });
  // An evicted model has to come back, but not for a call that was already there.
  const running = Promise.allSettled([adapter.chat(request({ seed: 2000 }), signal), adapter.chat(request(), signal), adapter.describe(signal)]);
  await adapter.close();
  assert.deepEqual((await running).map((x) => (x.status === 'rejected' ? (x.reason as { code: string }).code : 'answered')), ['CANCELLED', 'CANCELLED', 'CANCELLED']);
  assert.equal((await adapter.chat(request(), signal)).text, r.text);
});

test('MLX: a model that was ended loads again, and two calls to end it are one', { skip }, async (t) => {
  const dir = directory(t, { 'model.safetensors': 'synthetic', 'chat_template.jinja': 'T', 'stub.py': `${STUBS}\nexec(compile(open(${JSON.stringify(BACKEND)}).read(), "mlx_backend.py", "exec"))\n` });
  const adapter = new MlxAdapter({ modelDirectory: dir, contextTokens: 10, backend: join(dir, 'stub.py') }); t.after(() => adapter.close());
  for (let i = 0; i < 3; i += 1) { assert.equal((await adapter.chat(request(), signal)).text, 'w1 w2 w3 w4 w5 '); await Promise.all([adapter.close(), adapter.close()]); }
  const once = adapter.close(); assert.equal(adapter.close(), once); await once;
  // A call that was already waiting ends, and one that comes during the end waits for it.
  const running = adapter.chat(request({ seed: 5000 }), signal); await new Promise((r) => { setTimeout(r, 50); });
  const ending = adapter.close(), next = adapter.chat(request(), signal); await assert.rejects(running, { code: 'CANCELLED' }); await ending; assert.equal((await next).text, 'w1 w2 w3 w4 w5 ');
});

test('MLX: two models take turns in one memory, and their processes never live at the same time', { skip }, async (t) => {
  // Each process holds the lock while it lives, as it holds its memory.
  const dir = directory(t, { 'model.safetensors': 'synthetic', 'chat_template.jinja': 'T', 'stub.py': `import fcntl, os\nheld = open(os.path.join(os.path.dirname(__file__), "lock"), "w"); fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)\n${STUBS}\nexec(compile(open(${JSON.stringify(BACKEND)}).read(), "mlx_backend.py", "exec"))\n` });
  const both = ['a', 'b'].map((id) => ({ entry: { id, parallel: 1, memory: { peakBytes: 60 } } as ModelEntry, adapter: new MlxAdapter({ modelDirectory: dir, contextTokens: 10, backend: join(dir, 'stub.py') }) }));
  t.after(() => Promise.all(both.map((m) => m.adapter.close()))); const governor = new MemoryGovernor(100);
  for (let i = 0; i < 8; i += 1) {
    const m = both[i % 2]!, release = await governor.acquire(m.entry, m.adapter); assert.equal(typeof release, 'function');
    assert.equal((await m.adapter.chat(request(), signal)).text, 'w1 w2 w3 w4 w5 ', `turn ${i}`); (release as () => void)(); assert.equal(governor.residentBytes(), 60);
  }
});

test('MLX: a process that does not end in time keeps the next one from starting', { skip }, async (t) => {
  const dir = directory(t, { 'model.safetensors': 'synthetic', 'chat_template.jinja': 'T', 'stub.py': `${STUBS}\nexec(compile(open(${JSON.stringify(BACKEND)}).read(), "mlx_backend.py", "exec"))\n` });
  const adapter = new MlxAdapter({ modelDirectory: dir, contextTokens: 10, backend: join(dir, 'stub.py'), exitMs: 1 }); await adapter.chat(request(), signal);
  // The time runs out before Node.js can hear of the end.
  const late = adapter.close(); for (const until = performance.now() + 20; performance.now() < until;); await assert.rejects(late, { code: 'ADAPTER_UNAVAILABLE' });
  await assert.rejects(adapter.chat(request(), signal), { code: 'ADAPTER_UNAVAILABLE' });
  await new Promise((r) => { setTimeout(r, 300); }); await adapter.close(); assert.equal((await adapter.chat(request(), signal)).text, 'w1 w2 w3 w4 w5 ');
  await new Promise((r) => { setTimeout(r, 0); }); await adapter.close().catch(() => undefined);
});

test('MLX: a repository name or a missing directory is refused, so nothing can be downloaded', { skip }, async () => {
  assert.throws(() => new MlxAdapter({ modelDirectory: 'mlx-community/some-model', contextTokens: 10 }), { code: 'ADAPTER_UNAVAILABLE' });
  await assert.rejects(new MlxAdapter({ modelDirectory: '/nonexistent/model', contextTokens: 10 }).describe(signal), { code: 'ADAPTER_UNAVAILABLE' });
});

test('everything next to the weights belongs to the identity of an MLX model, except prose', async (t) => {
  const files = { 'model.safetensors': 'w', 'config.json': '{"rope_theta":1}', 'tokenizer.json': '{"h":1}', 'README.md': 'a', '.gitattributes': 'a', LICENSE: 'a' };
  const dir = directory(t, files), now = () => configDigestIn(dir, signal), first = await now();
  for (const name of ['README.md', '.gitattributes', 'LICENSE', 'model.safetensors']) { writeFileSync(join(dir, name), 'edited'); assert.equal(await now(), first, name); }
  for (const name of ['config.json', 'tokenizer.json']) { writeFileSync(join(dir, name), '{"other":1}'); assert.notEqual(await now(), first, name); writeFileSync(join(dir, name), files[name as keyof typeof files]); assert.equal(await now(), first); }
  // A file that nobody knows, code, and a template in a folder of its own.
  for (const name of ['generation_config.json', 'modeling.py', 'additional_chat_templates/x.jinja']) {
    mkdirSync(join(dir, 'additional_chat_templates'), { recursive: true }); writeFileSync(join(dir, name), 'x'); assert.notEqual(await now(), first, name); rmSync(join(dir, name));
  }
  assert.equal(await now(), first);
  symlinkSync(join(dir, 'absent'), join(dir, 'vocab.json')); await assert.rejects(now(), { code: 'ADAPTER_UNAVAILABLE' });
  rmSync(join(dir, 'vocab.json'));
  symlinkSync(join(dir, 'tokenizer.json'), join(dir, 'vocab.json')); await assert.rejects(now(), { code: 'ADAPTER_UNAVAILABLE' });
  await assert.rejects(configDigestIn(directory(t, { 'model.safetensors': 'w' }), signal), { code: 'MODEL_MISMATCH' });
});

test('MLX refuses a tokenizer or weight replacement between describe and generation', { skip }, async (t) => {
  const dir = directory(t, { 'model.safetensors': 'weights', 'chat_template.jinja': 'T', 'stub.py': `${STUBS}\nexec(compile(open(${JSON.stringify(BACKEND)}).read(), "mlx_backend.py", "exec"))\n` });
  const adapter = new MlxAdapter({ modelDirectory: dir, contextTokens: 10, backend: join(dir, 'stub.py') });
  t.after(() => adapter.close());
  await adapter.describe(signal);
  for (const [file, original] of [['chat_template.jinja', 'T'], ['model.safetensors', 'weights']] as const) {
    writeFileSync(join(dir, file), 'replacement');
    await assert.rejects(adapter.countTokens(request().messages, signal), { code: 'MODEL_MISMATCH' });
    await assert.rejects(adapter.chat(request(), signal), { code: 'MODEL_MISMATCH' });
    writeFileSync(join(dir, file), original);
  }
  assert.equal((await adapter.chat(request(), signal)).text, 'w1 w2 w3 w4 w5 ');
});

test('llama.cpp: an adapter next to the weights is another model', async (t) => {
  const file = join(directory(t, { 'm.gguf': 'w' }), 'm.gguf'), props = { body: { model_path: file, build_info: 'b1' } };
  const describe = (lora: Reply) => new LlamaCppAdapter({ ...fake({ '/props': props, '/lora-adapters': lora }), weightFiles: [file], mode: 'chat' }).describe(signal);
  await describe({ body: [] });
  // One with the scale zero can be switched on during the run.
  await assert.rejects(describe({ body: [{ id: 0, path: '/x', scale: 0 }] }), { code: 'MODEL_MISMATCH' });
  await assert.rejects(describe({ body: {} }), { code: 'MODEL_MISMATCH' });
  await assert.rejects(describe({ status: 404, body: {} }), { code: 'UNSUPPORTED_CAPABILITY' });
});

test('a message that holds a control token is refused before the model sees it', async () => {
  const messages = [{ role: 'system' as const, content: 'rules' }, { role: 'user' as const, content: 'a <|x|> b' }];
  const llama = fake({ '/apply-template': { body: { prompt: '' } }, '/v1/chat/completions': { chunks: [] } }), a = new LlamaCppAdapter({ ...llama, weightFiles: [], mode: 'chat' });
  await assert.rejects(a.chat!(request({ messages }), signal), (e: Error & { code?: string }) => e.code === 'CONTROL_TOKEN' && !e.message.includes('<|x|>'));
  await assert.rejects(a.countTokens!(messages, signal), { code: 'CONTROL_TOKEN' });
  assert.ok(llama.sent.every((x) => x.path === '/tokenize'));
  // As a real llama-server read ` <s>` and a line break: a short control token takes two ordinary merges apart, and both readings have three tokens.
  const same = new LlamaCppAdapter({ transport: async (r) => fake({ '/tokenize': { body: { tokens: (r.body as { parse_special: boolean }).parse_special ? [32, 258, 10] : [256, 115, 257] } } }).transport(r), weightFiles: [], mode: 'chat' });
  await assert.rejects(same.countTokens!([{ role: 'user', content: ' <s>\n' }], signal), { code: 'CONTROL_TOKEN' });
  // Ollama has no tokenizer to ask, so it goes by the forms that chat models use.
  const ollama = fake({ '/api/chat': { chunks: [`${JSON.stringify({ message: { content: 'x' }, done: true, done_reason: 'stop' })}\n`] } }), o = new OllamaAdapter({ ...ollama, model: 'm', contextTokens: 8, mode: 'chat' });
  const says = (content: string) => o.chat!(request({ messages: [{ role: 'user', content }] }), signal);
  for (const bad of ['<|im_start|>', '<｜User｜>', 'x</s>', '[INST] x', '<start_of_turn>user']) await assert.rejects(says(bad), { code: 'CONTROL_TOKEN' }, bad);
  assert.equal(ollama.sent.length, 0);
  for (const good of ['a <| b |> c', 'Map<string, X | Y>', 'x[INSTALL]', '<strong>', 'a || b']) await says(good);
  assert.deepEqual([ollama.sent[0]!.body.truncate, ollama.sent[0]!.body.shift], [false, false]);
});

test('a prompt that is too long says so, and is no fault of the runtime', async () => {
  const words = { llama: { error: { code: 400, type: 'exceed_context_size_error', message: 'hello there' } }, ollama: { error: 'the prompt is longer than the context length currently available to the model' }, embed: { error: { message: 'input (902 tokens) is too large to process. hello there' } }, ollamaEmbed: { error: 'the input length exceeds the context length' } };
  const t = (path: string, body: unknown, status = 400) => ({ ...fake({ [path]: { status, body } }), weightFiles: [], model: 'm', contextTokens: 8 });
  const too = (e: Error & { code?: string }): boolean => e.code === 'CONTEXT_EXCEEDED' && !e.message.includes('hello there');
  await assert.rejects(new LlamaCppAdapter({ ...t('/v1/chat/completions', words.llama), mode: 'chat' }).chat!(request(), signal), too);
  await assert.rejects(new OllamaAdapter({ ...t('/api/chat', words.ollama), mode: 'chat' }).chat!(request(), signal), too);
  await assert.rejects(new LlamaCppAdapter({ ...t('/v1/embeddings', words.embed), mode: 'embedding' }).embed!(['a'], signal), too);
  await assert.rejects(new OllamaAdapter({ ...t('/api/embed', words.ollamaEmbed), mode: 'embedding' }).embed!(['a'], signal), too);
  await assert.rejects(new LlamaCppAdapter({ ...t('/v1/embeddings', words.embed, 503), mode: 'embedding' }).embed!(['a'], signal), { code: 'ADAPTER_UNAVAILABLE' });
});

test('the random models have one exact form, so a check of a runtime can be repeated', (t) => {
  const [one, two] = [directory(t, {}), directory(t, {})].map((d) => writeRandomModels(d)), bytes = (p: string): string => sha256(readFileSync(p));
  for (const k of ['chat', 'embedding', 'reranker', 'lora'] as const) { assert.equal(bytes(one![k]), bytes(two![k]), k); assert.equal(readFileSync(one![k]).subarray(0, 4).toString(), 'GGUF'); }
  const raw = readFileSync(join(one!.mlx, 'model.safetensors')), size = Number(raw.readBigUInt64LE()), header = JSON.parse(raw.subarray(8, 8 + size).toString()) as Record<string, { data_offsets?: [number, number] }>;
  assert.equal(Math.max(...Object.values(header).map((x) => x.data_offsets?.[1] ?? 0)), raw.length - 8 - size, 'the file ends where the last weight ends');
});

test('the identity of a model names each file as Git does, and prints no path', (t) => {
  const dir = directory(t, { 'model.safetensors': 'w', 'config.json': '{}', 'README.md': 'x' });
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('../identity.ts', import.meta.url)), ...args], { encoding: 'utf8' });
  const r = cli('--mlx', dir), out = JSON.parse(r.stdout) as LocalIdentity;
  // `printf '{}' | git hash-object --stdin`
  assert.deepEqual(out.files, [{ name: 'config.json', size: 2, sha256: sha256('{}'), gitBlob: '9e26dfeeb6e641a33dae4961196235bdb965b21b' }]);
  assert.deepEqual([out.runtimeVersion, out.weightsDigest], [null, weightsDigest([{ name: 'model.safetensors', size: 1, sha256: sha256('w').slice(7) }])]);
  for (const bad of [cli(), cli('--mlx', join(dir, 'absent')), cli('--mlx', dir, '--gguf', dir)]) assert.deepEqual([bad.status, bad.stdout, bad.stderr.includes(dir)], [1, '', false]);
});
