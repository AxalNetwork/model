/** Repeated measurement of the TypeScript checker: matched, interleaved, cold and warm. */
import { spawnSync } from 'node:child_process';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOf, type Sha256Digest } from '#shared';
import { MODULES, Toolchain } from '../../src/runner/index.ts';
import type { Measurement, TimedCell } from './contract.ts';
import { VARIANTS, type VariantName } from './workloads/typecheck.ts';

export const environmentDigest = (): Sha256Digest => digestOf({ platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? 'unknown', cores: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), tools: new Toolchain().describe() });

const WORKER = fileURLToPath(new URL('./workloads/typecheck.ts', import.meta.url));
interface WorkerResult { samplesMs: number[]; errors: number; instantiations: number; peakRssKiB: number; cpuMs: number }

function worker(variant: VariantName, warmup: number, samples: number): WorkerResult | null {
  const r = spawnSync(process.execPath, ['--no-warnings', WORKER, variant, String(warmup), String(samples), join(MODULES, 'typescript', 'lib')], { encoding: 'utf8', timeout: 60000, env: { PATH: '/usr/bin:/bin', TZ: 'UTC', LANG: 'C.UTF-8' } });
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout) as WorkerResult; } catch { return null; }
}

/** Alternates the subjects, so that a slow phase of the machine hits both. */
export function measureTypecheck(names: readonly VariantName[], samples = 20): Map<VariantName, Measurement> {
  if (samples < 20) throw new RangeError('a timed cell needs at least 20 samples');
  const environment = environmentDigest();
  const cells = new Map(names.map((n) => [n, { cold: [] as number[], warm: [] as number[], failures: 0, exact: null as WorkerResult | null, peakRssKiB: 0, cpuMs: 0 }]));
  const BLOCK = 5;
  for (let i = 0; i < samples; i++) {
    for (const n of i % 2 ? names.toReversed() : names) {
      const cell = cells.get(n)!;
      const r = worker(n, 0, 1);
      if (r) { cell.cold.push(...r.samplesMs); cell.exact = r; cell.peakRssKiB = Math.max(cell.peakRssKiB, r.peakRssKiB); cell.cpuMs += r.cpuMs; } else cell.failures++;
      if (i % BLOCK === 0) { const w = worker(n, 3, BLOCK); if (w) cell.warm.push(...w.samplesMs); else cell.failures++; }
    }
  }
  return new Map([...cells].map(([n, c]) => {
    const timed = (condition: TimedCell['condition'], samplesMs: number[]): TimedCell => ({ metric: 'typescript.check_ms', condition, samplesMs, failures: c.failures });
    return [n, { subject: digestOf(VARIANTS[n]), environment, exact: c.exact ? { 'typescript.errors': c.exact.errors, 'typescript.instantiations': c.exact.instantiations } : {}, timed: [timed('cold', c.cold), timed('warm', c.warm)], resources: { peakRssKiB: c.peakRssKiB, cpuMs: c.cpuMs } }];
  }));
}
