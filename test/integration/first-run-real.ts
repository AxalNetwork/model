/**
 * The whole first run with a real runtime and a model made of random numbers (#214): request, signature, benchmark, questions,
 * receipt, hand-over and grade. The keys are for tests, and the folders are deleted. Nothing here is a measurement.
 *
 *   node test/integration/first-run-real.ts --mlx-python <venv>/bin/python
 *   node test/integration/first-run-real.ts --llama-server <llama-server>
 *
 * With `--confined` the runtime reaches no network and only its own files. See `adapters/local/confine.ts`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { AxalError, systemClock } from '#shared';
import { assertConfinement, confined, installationOf } from '../../adapters/local/confine.ts';
import { ggufIdentity, mlxIdentity } from '../../adapters/local/identity.ts';
import { writeRandomModels } from '../../adapters/local/interop/random-models.ts';
import { localTransport, LlamaCppAdapter } from '../../adapters/local/index.ts';
import { loadCatalogue, type Catalogue } from '../../bench/models/catalogue.ts';
import { hashedFile } from '../../adapters/local/weights.ts';
import { readTree } from '../../eval/spec/calibration/cases.ts';
import { localRuntime } from '../../src/operations/first-run/index.ts';
import type { HostRuntime } from '../../src/operations/first-run/runtime.ts';
import { HOUR } from '../../security/testing.ts';
import { ARTIFACT, FirstRunWorld } from './first-run-world.ts';

const { values: v } = parseArgs({ options: { 'mlx-python': { type: 'string' }, 'llama-server': { type: 'string' }, confined: { type: 'boolean' } } });
if (!v['mlx-python'] === !v['llama-server']) { console.error('Name either --mlx-python or --llama-server'); process.exit(1); }
const f = new FirstRunWorld(), show = (title: string, x: unknown): void => { console.log(`${title}: ${JSON.stringify(x)}`); };
let server: ChildProcess | null = null;
for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => { server?.kill('SIGKILL'); f.end(); process.exit(1); });
try {
  const signal = AbortSignal.timeout(280_000), m = writeRandomModels(f.models, 65_536), gguf = v['llama-server'] !== undefined, run = join(f.models, 'run'), socketPath = join(run, 'model.sock');
  mkdirSync(run);
  if (gguf) {
    // As in docs/operations/first-run.md.
    const plain = [realpathSync(v['llama-server']!), '--offline', '--host', socketPath, '-m', m.chat, '-c', '32768', '-np', '1'];
    if (v.confined) await assertConfinement();
    const [program, ...args] = v.confined ? confined({ read: [m.chat, ...installationOf(plain[0]!)], write: [run] }, plain) : plain;
    server = spawn(program!, args, { stdio: 'ignore' });
    const a = new LlamaCppAdapter({ transport: localTransport({ socketPath }), weightFiles: [m.chat], mode: 'chat' });
    for (let i = 0; ; i += 1) { try { await a.ping(signal); break; } catch (e) { if (i > 200) throw e; await sleep(100); } }
  }
  const id = gguf ? await ggufIdentity(m.chat, socketPath, signal) : await mlxIdentity(m.mlx, v['mlx-python']!, signal), pinned = loadCatalogue(), real = pinned.artifacts.find((a) => a.id === ARTIFACT)!;
  // The same catalogue, in which one model is replaced by the random one.
  const catalogue: Catalogue = { ...pinned, artifacts: pinned.artifacts.map((a) => (a.id === ARTIFACT ? { ...real, format: gguf ? 'gguf' : 'mlx', templateDigest: id.templateDigest, files: [hashedFile(gguf ? m.chat : join(m.mlx, 'model.safetensors'))] } : a)) };
  const local = localRuntime({ catalogue }), runtime: HostRuntime = {
    ...local,
    // Two rounds of two short cases, so that it ends within a minute and each model is loaded twice. The random models read one
    // byte as one token, and a real tokenizer reads several. With the usual size no prompt would fit.
    check: async (...x) => { const p = await local.check(...x); return p.config ? { ...p, config: { ...p.config, rounds: 2, contexts: [4096], caseIds: ['triage-type-error', 'plan-order'], bytesPerTokenTenths: 9 } } : p; },
    model: (c, clock) => { const x = local.model(c, clock); f.entry = x.entry; return x; },
  };
  Object.assign(f.runtime, runtime);
  const memoryHome = join(f.top, 'host-memory');
  mkdirSync(memoryHome, { mode: 0o700 });
  const host = f.host.bind(f);
  f.host = (options = {}) => host({ testMemoryHome: memoryHome, ...options });
  // The local runtime reads the time of the computer, so the test keys and the approvals start from there too.
  f.w.clock.advance(systemClock.nowMs() - f.w.clock.nowMs());
  const s = f.settings as { request: Record<string, unknown> } & Record<string, unknown>;
  const plan = s['plan'] as { limits: object };
  f.settings = { ...s, ...(v.confined && !gguf ? { confined: true } : {}), plan: { ...plan, limits: { ...plan.limits, callTimeoutMs: 60_000 } }, notBefore: f.w.now(), runtimeVersion: id.runtimeVersion, request: { ...s.request, approval: { ...s.request['approval'] as object, expiresAt: f.w.now(48 * HOUR) }, local: gguf ? { runtime: 'llama.cpp', weightFile: m.chat, socketPath } : { runtime: 'mlx-lm', modelDirectory: m.mlx, python: v['mlx-python'] } } };
  f.put('host', 'host.json', f.settings);
  console.log('A real runtime with random numbers as a model, and test keys. This is no measurement.\n'); show('Runtime', { runtime: id.runtime, version: id.runtimeVersion, confined: v.confined === true });
  show('Open at the start', (await f.with((h) => h.prepare(signal))).findings.filter((x) => !x.ready).map((x) => `${x.step} ${x.code}`));
  const began = systemClock.nowMs();
  await f.ready('benchmark'); show('Open before the run', (await f.with((h) => h.prepare())).findings.filter((x) => !x.ready).map((x) => `${x.step} ${x.code}`));
  const { receipt: bench } = await f.with((h) => h.run('benchmark', signal)); show('Benchmark', { state: bench.state, code: bench.code, counts: bench.counts, cost: bench.cost, filesAfter: bench.filesAfter });
  const a = await f.sign('candidate'), { receipt } = await f.with((h) => h.run('candidate', signal)); show('Candidate', { state: receipt.state, code: receipt.code, counts: receipt.counts, cost: receipt.cost, filesAfter: receipt.filesAfter, effects: receipt.effects, open: receipt.open, grants: receipt.grants });
  await f.handOver(bench.verification.taskId, 'benchmark'); await f.handOver(a.task.id, 'candidate'); const g = f.grader(), { grade } = g.grade(f.pack, readTree); show('Grade', { right: grade.report.metrics['passRate']!.numerator, of: grade.planned, unconfirmed: grade.unconfirmed, effectsUnobserved: grade.report.counts.effectsUnobserved.value });
  const b = g.bundle(f.pack, readTree, { contextTokens: 4096, parallel: 1, build: false }); g.save(b); show('For the reviewer', { origin: b.result.origin, runtime: b.result.runtime, gatesPassed: b.result.gatesPassed });
  // Random numbers cannot answer. What counts is that every part ran, was paid and is confirmed by the records.
  const ran = receipt.counts.completed + receipt.counts.failed, good = bench.counts.completed === bench.counts.planned && ran === receipt.counts.planned && [bench, receipt].every((r) => r.state === 'finished' && r.filesAfter === 'same' && r.cost.unknown === 0 && r.origin === 'measured') && grade.unconfirmed.length === 0;
  if (!good) process.exitCode = 1;
  show('Every part ran', good); show('Seconds', Math.round((systemClock.nowMs() - began) / 1000));
} catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : e); process.exitCode = 1; } finally { server?.kill('SIGKILL'); f.end(); }
