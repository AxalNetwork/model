import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bytesOf, loadCatalogue, modelOf } from '../../models/catalogue.ts';
import { inventory } from '../inventory.ts';
import { current, heaviest } from '../matrix.ts';
import { breakEvenTokensPerSecond, cacheBytes, decodeCeiling, fit, hourlyCost, loadTiers, modelBytesAllowed, peakBytes } from '../plan.ts';
import { hostSampler, lastPower, linuxMemory, macMemory } from '../sampler.ts';

const c = loadCatalogue(); const t = loadTiers();
const art = (id: string) => c.artifacts.find((a) => a.id === id)!;
const host = (id: string) => t.hosts.find((h) => h.id === id)!;

test('the published matrix matches its data', () => assert.equal(readFileSync(new URL('../../../docs/hardware/MATRIX.md', import.meta.url), 'utf8'), current(), 'run node bench/hardware/matrix.ts --write'));

test('the cache formula gives known sizes', () => {
  // 2 (keys and values) * 48 layers * 4 heads * 128 * 2 bytes * 32768 tokens
  assert.equal(cacheBytes({ kv: { layers: 48, heads: 4, headDim: 128 } }, 32_768, 1), 3_221_225_472);
  assert.equal(cacheBytes({ kv: { layers: 48, heads: 4, headDim: 128 } }, 32_768, 2), 6_442_450_944);
});

test('memory is checked for one machine, and unknown memory never fits', () => {
  const next = art('qwen3-coder-next.mlx-4bit');
  const peak = peakBytes(modelOf(c, next), bytesOf(next), { contextTokens: 8192, parallel: 1 }, t.assumptions);
  assert.equal(fit(host('m5-pro-64'), [peak], false, t.assumptions).fits, false);
  // Two 64 GB machines have 128 GB together, and still neither can run it.
  assert.equal(heaviest(c, t, host('m5-pro-64'), next), 'no');
  assert.equal(fit(host('existing-mac'), [1], false, t.assumptions).reason, 'MEMORY_UNKNOWN');
  assert.equal(fit(host('linux-test-32'), [1], false, t.assumptions).reason, 'NO_MODELS_HERE');
});

test('the limit for a benchmark run is the same limit as in the matrix', () => {
  for (const id of ['small-24', 'small-32', 'm5-pro-64', 'large-128']) for (const build of [false, true]) {
    const h = host(id); const max = modelBytesAllowed(h.memoryGiB! * 2 ** 30, build, t.assumptions);
    assert.equal(fit(h, [max], build, t.assumptions).fits, true);
    assert.equal(fit(h, [max + 1], build, t.assumptions).fits, false);
  }
});

test('few active parameters raise the speed limit but not the memory limit', () => {
  const [sparse, dense] = [art('qwen3-coder-30b-a3b.mlx-4bit'), art('qwen2.5-coder-32b.mlx-4bit')];
  const h = host('m5-pro-64');
  assert.ok(decodeCeiling(h, modelOf(c, sparse), bytesOf(sparse))! > 5 * decodeCeiling(h, modelOf(c, dense), bytesOf(dense))!);
  assert.equal(decodeCeiling(host('large-128'), modelOf(c, sparse), bytesOf(sparse)), null);
});

test('an hour costs more when the machine is used less', () => {
  const p = t.purchase;
  assert.equal(hourlyCost(p, 40).hardwareMicros, Math.ceil(p.priceMicros / 36 / 40));
  assert.equal(hourlyCost(p, 40).energyMicros, 28_000);
  assert.ok(hourlyCost(p, 20).totalMicros > hourlyCost(p, 400).totalMicros * 10);
  assert.throws(() => hourlyCost(p, 0), { code: 'PLAN_INVALID' });
  assert.equal(breakEvenTokensPerSecond(3_600_000, { inputMicrosPerMTok: 0, outputMicrosPerMTok: 10_000_000 }, 10), 100);
});

const VM = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               100.\nPages active:                             999.\nPages inactive:                           200.\nPages speculative:                         10.\nPages wired down:                         555.\nPages purgeable:                            5.\n';
test('memory, swap and power are read from the documented formats, and a gap is null', () => {
  assert.deepEqual(macMemory('68719476736\n', VM, 'total = 2048.00M  used = 1.50M  free = 2046.50M  (encrypted)\n'), { totalBytes: 68_719_476_736, availableBytes: 315 * 16_384, swapUsedBytes: 1_572_864 });
  assert.deepEqual(macMemory(null, 'nonsense', null), { totalBytes: null, availableBytes: null, swapUsedBytes: null });
  assert.deepEqual(linuxMemory('MemTotal:       1000 kB\nMemAvailable:    400 kB\nSwapTotal:       100 kB\nSwapFree:         90 kB\n'), { totalBytes: 1_024_000, availableBytes: 409_600, swapUsedBytes: 10_240 });
  assert.equal(lastPower('Combined Power (CPU + GPU + ANE): 1200 mW\nx\nCombined Power (CPU + GPU + ANE): 34567 mW\n'), 34_567);
  assert.deepEqual(hostSampler('win32', () => null, () => null, null)(), { totalBytes: null, availableBytes: null, swapUsedBytes: null, milliwatts: null });
  assert.equal(hostSampler('linux', () => null, () => null, '/missing')().milliwatts, null);
});

test('the inventory asks for no serial number, user or host name', () => {
  const asked: string[] = [];
  const answers: Record<string, string> = { 'machdep.cpu.brand_string': 'Apple M9 Test\n', 'hw.memsize': '68719476736\n', 'hw.physicalcpu': '18\n', 'iogpu.wired_limit_mb': '0\n' };
  const found = inventory('darwin', 'arm64', (file, args) => {
    asked.push([file, ...args].join(' '));
    if (file.endsWith('sysctl')) return answers[args[1]!] ?? null;
    if (file.endsWith('ioreg')) return '  "IOPlatformSerialNumber" = "SECRET123"\n  "gpu-core-count" = 20\n';
    if (file === 'ollama') return 'ollama version is 0.40.25\nWarning: other text\n';
    return null;
  }, () => null, () => 5);
  assert.deepEqual([found.chip, found.memoryBytes, found.gpuCores, found.gpuLimitBytes, found.freeDiskBytes], ['Apple M9 Test', 68_719_476_736, 20, null, 5]);
  assert.equal(found.runtimes.find((r) => r.name === 'ollama')!.version, 'ollama version is 0.40.25');
  assert.equal(found.runtimes.find((r) => r.name === 'llama.cpp')!.version, null);
  assert.ok(!JSON.stringify(found).includes('SECRET123'));
  assert.ok(!asked.some((a) => /hostname|whoami|system_profiler|ollama list|kern\.hostname/.test(a)));
});
