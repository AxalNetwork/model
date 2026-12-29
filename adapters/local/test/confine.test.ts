/** Harmless programs that try to leave the confinement. Skipped where it cannot be made, unless AXAL_REQUIRE_SANDBOX=1. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ChatRequest } from '../../../src/inference/index.ts';
import { confined, installationOf, linksOf, probeConfinement } from '../confine.ts';
import { MlxAdapter, parseRuntimeSettings } from '../index.ts';

const CLI = fileURLToPath(new URL('../confine.ts', import.meta.url)), signal = AbortSignal.timeout(60_000);
const folder = (t: TestContext): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'axal-confined-test-'))); t.after(() => { rmSync(d, { recursive: true, force: true }); }); return d; };
const found = await probeConfinement();
const skip = found.verified || process.env['AXAL_REQUIRE_SANDBOX'] === '1' ? false : 'a runtime cannot be confined here';
const python = ['/usr/bin/python3', '/usr/local/bin/python3'].find((p) => existsSync(p)), noPython = skip || (python || process.env['AXAL_REQUIRE_PYTHON'] === '1' ? false : 'python3 is not installed');
const until = async (what: () => boolean): Promise<boolean> => { for (let i = 0; i < 160; i += 1) { if (what()) return true; await sleep(50); } return false; };

test('nothing gets out', { skip }, () => { assert.deepEqual(found.checks.filter((c) => !c.held), []); assert.equal(found.verified, true); });

test('a computer without the confinement, or with a hole in it, is noticed', { skip }, async () => {
  const bad = async (wrap: typeof confined): Promise<string[]> => { const p = await probeConfinement(wrap); assert.equal(p.verified, false); return p.checks.filter((c) => !c.held).map((c) => c.name); };
  assert.equal((await bad((_, command) => [...command])).length, 8, 'every escape, and what it left behind');
  assert.deepEqual(await bad(() => ['/nonexistent']), ['the confinement starts']);
  assert.deepEqual(await bad(() => { throw new Error('no'); }), ['the confinement starts']);
  if (process.platform === 'linux') {
    assert.deepEqual(await bad((c, command) => confined(c, command).filter((x) => x !== '--net')), ['not: reaches a server on this computer']);
    assert.deepEqual(await bad((c, command) => confined({ read: [], write: [...c.read, ...c.write!] }, command)), ['not: changes what it was given', 'nothing was left outside']);
    assert.deepEqual(await bad((c, command) => confined({ ...c, read: [...c.read, command[5]!] }, command)), ['not: reads another file', 'not: reaches a socket outside', 'not: starts a shell with the files of the user']);
  }
});

test('paths that would open too much are refused', (t) => {
  const d = folder(t), node = process.execPath, code = (c: Parameters<typeof confined>[0], command = [node]): string => { try { confined(c, command, 'darwin'); return 'made'; } catch (e) { return (e as { code: string }).code; } };
  symlinkSync('/', join(d, 'all')); writeFileSync(join(d, 'file'), '');
  for (const p of ['/', homedir(), '/proc', '/dev/shm', '/sys', 'relative', `${d}/../x`, join(d, 'missing'), join(d, 'all'), `${d}/a\nb`]) assert.equal(code({ read: [p] }), 'CONFINEMENT_INVALID', p);
  assert.equal(code({ read: [], write: [join(d, 'file')] }), 'CONFINEMENT_INVALID'); assert.equal(code({ read: [] }, ['node']), 'CONFINEMENT_INVALID');
  mkdirSync(join(d, 'out')); assert.equal(code({ read: [d], write: [join(d, 'out')] }), 'made');
  for (const read of [d, join(d, 'file')]) assert.equal(code({ read: [read], write: [d] }), 'CONFINEMENT_INVALID', 'the model would be writable');
  assert.throws(() => confined({ read: [] }, [node], 'win32'), { code: 'CONFINEMENT_UNAVAILABLE' });
});

test('the rules for a Mac name exactly the given paths, and a quotation mark ends no rule', (t) => {
  const d = folder(t), model = join(d, 'a "b" \\ c'), out = join(d, 'out'); mkdirSync(model); mkdirSync(out);
  const [program, flag, rules, ...command] = confined({ read: [model], write: [out] }, [process.execPath, 'x'], 'darwin'), escaped = model.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  assert.deepEqual([program, flag, command], ['/usr/bin/sandbox-exec', '-p', [process.execPath, 'x']]);
  assert.ok(rules!.includes(`(subpath "${escaped}")`)); assert.ok(!rules!.includes(`"${model}"`));
  const lines = rules!.split('\n'), last = (what: string): string => lines.filter((l) => l.includes(what)).at(-1)!;
  assert.ok(last('file-write*').startsWith('(allow file-write*') && !last('file-write*').includes(escaped), 'the model stays as it is');
  assert.ok(lines.indexOf('(deny network*)') > 0 && !lines.some((l) => l.startsWith('(allow network-outbound') || l.startsWith('(allow network*')));
  assert.ok(!confined({ read: [model] }, [process.execPath], 'darwin')[2]!.includes('allow network'), 'without a folder to write there is no socket');
});

test('a program is known with every link on the way to it', (t) => {
  const d = folder(t); writeFileSync(join(d, 'real'), ''); symlinkSync('real', join(d, 'b')); symlinkSync(join(d, 'b'), join(d, 'a')); symlinkSync('loop', join(d, 'loop'));
  assert.deepEqual(linksOf(join(d, 'a')), ['a', 'b', 'real'].map((n) => join(d, n))); assert.throws(() => linksOf(join(d, 'loop')), { code: 'CONFINEMENT_INVALID' });
  mkdirSync(join(d, 'app', 'bin'), { recursive: true }); writeFileSync(join(d, 'app', 'bin', 'x'), ''); symlinkSync(join(d, 'app', 'bin', 'x'), join(d, 'x'));
  assert.deepEqual([join(d, 'x'), join(d, 'real'), '/usr/bin/env'].map(installationOf), [[join(d, 'app')], [d], []]);
});

/** Answers with what it can do. `slow` works until somebody ends it. */
const SPY = `import json, os, socket, sys, time
sys.modules.setdefault("numpy", None)
class B:
  def describe(self): return {"adapterId": "x", "modelId": "x", "revision": "1", "weightsDigest": None, "quantization": None, "locality": "local"}
  def generate(self, p, emit=None):
    path, port = p["messages"][0]["content"].split("|")
    seen = []
    try: open(path).read(); seen.append("file")
    except OSError: pass
    try: socket.create_connection(("127.0.0.1", int(port)), 2); seen.append("network")
    except OSError: pass
    try: open(os.path.join(os.environ["AXAL_MLX_MODEL"], "new"), "w"); seen.append("model")
    except OSError: pass
    if emit: emit("working"); time.sleep(600)
    return {"requestId": p["requestId"], "text": ",".join(seen) or "nothing", "finishReason": "stop", "usage": {"inputTokens": 1, "outputTokens": 1, "measured": True}}
def create(): return B()
`;
const ask = (content: string): ChatRequest => ({ requestId: 'r', messages: [{ role: 'user', content }], images: [], maxOutputTokens: 1, temperatureMilli: 0, seed: 1, reasoning: false, jsonSchema: null });
/** Processes that carry this folder in their command. A confined one is visible from outside. */
const running = (d: string): string[] => spawnSync('ps', ['-eo', 'pid,stat,args'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`${d}/spy.py`) && !/^\s*\d+\s+Z/.test(l) && l.includes('inference_worker'));

test('a model process has its files and nothing else, and ends completely', { skip: noPython }, async (t) => {
  const d = folder(t), model = join(d, 'model'), backend = join(d, 'spy.py'); mkdirSync(model); writeFileSync(join(model, 'model.safetensors'), 'x'); writeFileSync(backend, SPY); writeFileSync(join(d, 'secret'), 'synthetic');
  // In a process of its own, because tests open no network. It listens on loopback only.
  const server = spawn(process.execPath, ['-e', "const s = require('node:net').createServer((c) => c.destroy()).listen(0, '127.0.0.1', () => console.log(s.address().port))"], { stdio: ['ignore', 'pipe', 'inherit'] }); t.after(() => { server.kill('SIGKILL'); });
  const port = Number(await new Promise((r) => { server.stdout.setEncoding('utf8').once('data', r); }));
  const question = ask(`${d}/secret|${port}`), open = (is: boolean): MlxAdapter => { const a = new MlxAdapter({ modelDirectory: model, contextTokens: 10, python: python!, backend, confined: is }); t.after(() => a.close()); return a; };
  const free = open(false), held = open(true);
  assert.equal((await free.chat(question, signal)).text, 'file,network,model'); rmSync(join(model, 'new')); await free.close();
  assert.equal((await held.chat(question, signal)).text, 'nothing'); assert.ok(!existsSync(join(model, 'new')));
  assert.ok(running(d).length > 0); await held.close(); assert.deepEqual(running(d), [], 'closed means that the process with the model has ended');
  const stop = new AbortController(); await assert.rejects(held.chat(question, stop.signal, () => stop.abort()), { code: 'CANCELLED' }); await held.close(); assert.deepEqual(running(d), []);
  assert.throws(() => new MlxAdapter({ modelDirectory: model, contextTokens: 10, confined: true }), { code: 'CONFINEMENT_INVALID' });
});

test('a confined model that is busy ends when its program is killed', { skip: noPython }, async (t) => {
  const d = folder(t), model = join(d, 'model'); mkdirSync(model); writeFileSync(join(model, 'model.safetensors'), 'x'); writeFileSync(join(d, 'spy.py'), SPY);
  const source = `import { MlxAdapter } from ${JSON.stringify(new URL('../mlx.ts', import.meta.url).href)};
const a = new MlxAdapter({ modelDirectory: ${JSON.stringify(model)}, contextTokens: 10, python: ${JSON.stringify(python)}, backend: ${JSON.stringify(join(d, 'spy.py'))}, confined: true });
await a.chat(${JSON.stringify(ask('/none|1'))}, AbortSignal.timeout(60000), () => { console.log('busy'); });`;
  const parent = spawn(process.execPath, ['--no-warnings', '--input-type=module-typescript', '-e', source], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => { parent.stdout.once('data', r); parent.once('exit', r); }); t.after(() => { parent.kill('SIGKILL'); }); assert.ok(running(d).length > 0);
  parent.kill('SIGKILL'); assert.ok(await until(() => running(d).length === 0), 'it ended by itself');
});

test('the command takes the place of the runtime, passes signals on and gives no variables', { skip }, async (t) => {
  const d = folder(t), out = join(d, 'out'); mkdirSync(out); writeFileSync(join(d, 'given'), 'given');
  const run = (...args: string[]) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'], AXAL_SECRET: 'synthetic' } });
  const r = run('--read', join(d, 'given'), '--write', out, '--', 'sh', '-c', `cat ${d}/given; env; echo done > ${out}/x; exit 7`);
  assert.equal(r.status, 7, r.stderr); assert.match(r.stdout, /^given/); assert.doesNotMatch(r.stdout, /synthetic/); assert.equal(readFileSync(join(out, 'x'), 'utf8'), 'done\n');
  for (const args of [['--read'], ['--all', '/x', '--', 'sh'], ['--read', '/', '--', 'sh'], ['--', 'no-such-program']]) assert.match(run(...args).stderr, /CONFINEMENT_INVALID|absolute|home|not found|use --check/, args.join(' '));
  const long = spawn(process.execPath, ['--no-warnings', CLI, '--read', out, '--', 'sleep', '4711'], { stdio: 'ignore' }), alive = (): boolean => spawnSync('pgrep', ['-f', '^/[a-z/]*sleep 4711$']).status === 0;
  t.after(() => { long.kill('SIGKILL'); }); assert.ok(await until(alive)); long.kill('SIGKILL'); assert.ok(await until(() => !alive()), 'the runtime ended with the command');
});

test('the settings can ask for it', () => {
  const s = { modelId: 'm', runtime: 'mlx-lm', modelDirectory: '/m', python: '/p' };
  assert.deepEqual(parseRuntimeSettings([{ ...s, confined: true }]), [{ ...s, confined: true }]); assert.throws(() => parseRuntimeSettings([{ ...s, confined: 'yes' }]), { code: 'CONFIG_INVALID' });
});
