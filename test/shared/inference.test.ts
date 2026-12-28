import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PythonAdapter, SyntheticAdapter, type InferenceRequest } from '#shared';

const request = (content: string, maxOutputTokens = 100): InferenceRequest => ({ requestId: 'r1', messages: [{ role: 'user', content }], maxOutputTokens, temperatureMilli: 0, seed: 1 });

test('the synthetic adapter answers only what was scripted', async () => {
  const adapter = new SyntheticAdapter({ 'ping now': 'one two three' });
  assert.deepEqual(await adapter.generate(request('ping now', 2)), { requestId: 'r1', text: 'one two', finishReason: 'length', usage: { inputTokens: 2, outputTokens: 2, measured: false } });
  await assert.rejects(adapter.generate(request('other')), { code: 'ADAPTER_UNAVAILABLE' });
  await assert.rejects(adapter.generate(request('ping now'), AbortSignal.abort()), { code: 'CANCELLED' });
});

const hasPython = spawnSync('python3', ['--version']).status === 0;
// Python is optional on a developer machine. CI sets AXAL_REQUIRE_PYTHON so a skip cannot pass there.
if (process.env['AXAL_REQUIRE_PYTHON'] === '1') test('Python is present', () => assert.ok(hasPython));

const adapterWith = (t: TestContext, source: string, options = {}): PythonAdapter => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-py-'));
  writeFileSync(join(dir, 'backend.py'), source);
  const adapter = new PythonAdapter({ backend: join(dir, 'backend.py'), ...options });
  t.after(async () => { await adapter.close(); rmSync(dir, { recursive: true, force: true }); });
  return adapter;
};
const backend = (body: string): string => `import json, os, sys, time\nclass B:\n  def describe(self): return {}\n  def generate(self, p):\n    ${body}\ndef create(): return B()\n`;
const answer = (text: string): string => `return {"requestId": p["requestId"], "text": ${text}, "finishReason": "stop", "usage": {"inputTokens": 1, "outputTokens": 1, "measured": True}}`;

test('the Python worker answers in order over the protocol', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const adapter = new PythonAdapter();
  t.after(() => adapter.close());
  assert.equal((await adapter.describe()).adapterId, 'python-synthetic');
  const results = await Promise.all(['a b c', 'dé\u2028f'].map((c) => adapter.generate(request(c, 2))));
  assert.deepEqual(results.map((r) => r.text), ['a b', 'dé f']);
});

test('the Python worker does not inherit credentials, and is always offline', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  process.env['AXAL_TEST_SECRET'] = 'synthetic';
  t.after(() => { delete process.env['AXAL_TEST_SECRET']; });
  const adapter = adapterWith(t, backend(answer('json.dumps([os.environ.get("AXAL_TEST_SECRET"), os.environ.get("HF_HUB_OFFLINE")])')), { env: { HF_HUB_OFFLINE: '0' } });
  assert.equal((await adapter.generate(request('x'))).text, '[null, "1"]');
});

test('worker failures are typed, and the next call starts a new worker', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const source = backend(`m = p["messages"][0]["content"]\n    if m == "hang": time.sleep(60)\n    if m == "exit": os._exit(1)\n    if m == "raise": raise ValueError("private prompt text")\n    if m == "bad": return {"text": 1}\n    print("library noise")\n    ${answer('m')}`);
  const adapter = adapterWith(t, source, { timeoutMs: 3000 });
  const call = (m: string, signal?: AbortSignal) => adapter.generate(request(m), signal);
  await assert.rejects(call('raise'), (e: Error) => !e.message.includes('private'));
  await assert.rejects(call('bad'), { code: 'ADAPTER_PROTOCOL' });
  await assert.rejects(call('exit'), { code: 'ADAPTER_UNAVAILABLE' });
  assert.equal((await call('ok')).text, 'ok');
  await assert.rejects(call('hang', AbortSignal.timeout(200)), { code: 'CANCELLED' });
  assert.equal((await call('again')).text, 'again');
  await assert.rejects(call('hang'), { code: 'TIMEOUT' });
  await assert.rejects(new PythonAdapter({ python: '/nonexistent/python' }).describe(), { code: 'ADAPTER_UNAVAILABLE' });
});

test('a closed adapter answers nothing, not even a call that was waiting', { skip: hasPython ? false : 'python3 is not installed' }, async () => {
  const adapter = new PythonAdapter();
  const calls = Promise.allSettled([adapter.describe(), adapter.describe()]);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  await adapter.close();
  for (const r of await calls) assert.equal(r.status === 'rejected' && (r.reason as { code: string }).code, 'CANCELLED');
  await assert.rejects(adapter.describe(), { code: 'CANCELLED' });
});

test('a worker does not outlive a program that was killed', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-orphan-')), file = join(dir, 'backend.py'), pidFile = join(dir, 'pid');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  // It is busy, so it does not read that its input has ended.
  writeFileSync(file, backend(`open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid())); time.sleep(60)`));
  const parent = spawn(process.execPath, ['--no-warnings', '--input-type=module-typescript', '-e', `import { PythonAdapter } from '#shared'; await new PythonAdapter({ backend: ${JSON.stringify(file)} }).generate({ requestId: 'r', messages: [], maxOutputTokens: 1, temperatureMilli: 0, seed: 1 });`], { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: 'ignore' });
  const until = async (what: () => boolean, tries: number): Promise<boolean> => { for (let i = 0; i < tries; i += 1) { if (what()) return true; await new Promise((r) => { setTimeout(r, 50); }); } return false; };
  const pid = (): number => { try { return Number(readFileSync(pidFile, 'utf8')); } catch { return 0; } };
  const running = (): boolean => { try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid()}/stat`, 'utf8')); } catch { try { process.kill(pid(), 0); return !existsSync('/proc/self/stat'); } catch { return false; } } };
  assert.ok(await until(() => pid() > 0, 200), 'the worker started'); assert.ok(running());
  parent.kill('SIGKILL');
  const ended = await until(() => !running(), 100); if (!ended) process.kill(pid(), 'SIGKILL');
  assert.ok(ended, 'the worker ended by itself');
});

/** The number of the worker, as the worker says it. */
const PID = backend(`import subprocess\n    ${answer('str(os.getpid())')}`);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('close resolves only when the process has ended', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  for (let i = 0; i < 5; i += 1) {
    const adapter = adapterWith(t, PID), pid = Number((await adapter.generate(request('x'))).text);
    assert.equal(alive(pid), true); await adapter.close(); assert.equal(alive(pid), false); await adapter.close();
  }
});

test('after a cancelled call, the next worker starts only when the last one has ended', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const started: ChildProcess[] = [], besides: number[] = [];
  // A process has no number yet when Node.js tells of it.
  const seen = (message: unknown): void => { besides.push(started.filter((c) => c.pid !== undefined && alive(c.pid)).length); started.push((message as { process: ChildProcess }).process); };
  subscribe('child_process', seen); t.after(() => { unsubscribe('child_process', seen); });
  const adapter = adapterWith(t, backend(`if p["messages"][0]["content"] == "hang": time.sleep(60)\n    ${answer('"ok"')}`));
  for (let i = 0; i < 4; i += 1) {
    const stop = new AbortController(), hanging = adapter.generate(request('hang'), stop.signal), next = adapter.generate(request('x'));
    setTimeout(() => stop.abort(), 60); await assert.rejects(hanging, { code: 'CANCELLED' }); assert.equal((await next).text, 'ok');
  }
  assert.deepEqual(besides, [0, 0, 0, 0, 0]);
});

test('a worker that never started leaves nothing to wait for', async () => {
  const adapter = new PythonAdapter({ python: '/nonexistent/python' }); await assert.rejects(adapter.describe(), { code: 'ADAPTER_UNAVAILABLE' }); await adapter.close();
});

test('pieces arrive before the answer, in order, and only for a call that asked for them', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const adapter = adapterWith(t, `import time\nclass B:\n  def describe(self): return {}\n  def generate(self, p, emit=None):\n    kind = p["messages"][0]["content"]\n    for w in ["dé\\u2028", "", "b ", "c"]:\n      if emit: emit(w)\n      if kind == "slow": time.sleep(0.05)\n      if kind == "raise" and w == "b ": raise ValueError("private")\n    ${answer('"dé\\u2028b " if kind == "short" else "dé\\u2028b c"')}\ndef create(): return B()\n`);
  const call = async (kind: string, signal?: AbortSignal) => { const got: string[] = []; let end = 0; const at: number[] = []; const r = await adapter.generate(request(kind), signal, (p) => { got.push(p); at.push(performance.now()); }).finally(() => { end = performance.now(); }).then((x) => x.text, (e: { code: string }) => e.code); return { got, r, early: end - (at[0] ?? end) }; };
  const slow = await call('slow'); assert.deepEqual([slow.got, slow.r], [['dé\u2028', 'b ', 'c'], 'dé\u2028b c']); assert.ok(slow.early >= 100, `the first piece came ${slow.early} ms before the end`);
  assert.equal((await adapter.generate(request('plain'))).text, 'dé\u2028b c');
  assert.deepEqual([(await call('short')).r, (await call('raise')).r], ['ADAPTER_PROTOCOL', 'ADAPTER_PROTOCOL'], 'pieces that are not the answer, and an answer that breaks off');
  assert.equal((await adapter.generate(request('plain'), undefined, () => { throw new Error('reader'); })).text, 'dé\u2028b c');
  const stop = new AbortController(), cut: string[] = []; await assert.rejects(adapter.generate(request('slow'), stop.signal, (p) => { cut.push(p); stop.abort(); }), { code: 'CANCELLED' }); assert.deepEqual(cut, ['dé\u2028'], 'nothing comes after the end');
});

test('a worker that sends pieces nobody asked for is stopped', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const adapter = adapterWith(t, `import json, os\nclass B:\n  def describe(self): return {}\n  def generate(self, p):\n    os.write(1, (json.dumps({"v": 1, "id": "1", "piece": "x"}) + "\\n").encode())\n    ${answer('"x"')}\ndef create(): return B()\n`);
  await assert.rejects(adapter.generate(request('x')), { code: 'ADAPTER_PROTOCOL' });
});

test('pieces without an end are stopped', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const adapter = adapterWith(t, `class B:\n  def describe(self): return {}\n  def generate(self, p, emit=None):\n    while True: emit("x" * 1000000)\ndef create(): return B()\n`);
  let seen = 0; await assert.rejects(adapter.generate(request('x'), undefined, (p) => { seen += p.length; }), { code: 'ADAPTER_PROTOCOL', message: 'the worker sent too much output' }); assert.ok(seen > 0);
});
