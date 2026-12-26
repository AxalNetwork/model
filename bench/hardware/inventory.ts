import { execFileSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { digestOf } from '#shared';
import { linuxMemory, type Exec } from './sampler.ts';

export type Inventory = {
  schemaVersion: 'axal.inventory/1'; platform: string; arch: string; osVersion: string | null;
  chip: string | null; cpuCores: number | null; gpuCores: number | null; memoryBytes: number | null; gpuLimitBytes: number | null; freeDiskBytes: number | null;
  runtimes: { name: string; version: string | null }[];
};
const RUNTIMES: readonly [string, string, readonly string[]][] = [
  ['llama.cpp', 'llama-server', ['--version']], ['ollama', 'ollama', ['--version']],
  ['mlx-lm', 'python3', ['-c', 'from importlib.metadata import version; print(version("mlx-lm"))']], ['mlx', 'python3', ['-c', 'from importlib.metadata import version; print(version("mlx"))']],
  ['node', 'node', ['--version']], ['python', 'python3', ['--version']],
];
const int = (s: string | null | undefined): number | null => { const n = s?.trim(); return n && /^\d+$/.test(n) ? Number(n) : null; };
const line = (s: string | null): string | null => s?.trim().split('\n')[0]?.slice(0, 120) ?? null;

/** Facts about hardware and runtimes. It asks for no serial number, host name, user name, address or model name. */
export function inventory(platform: string, arch: string, exec: Exec, read: (path: string) => string | null, freeDisk: () => number | null): Inventory {
  const mac = platform === 'darwin';
  const sysctl = (name: string): string | null => (mac ? exec('/usr/sbin/sysctl', ['-n', name]) : null);
  const wired = int(sysctl('iogpu.wired_limit_mb'));
  return {
    schemaVersion: 'axal.inventory/1', platform, arch, osVersion: mac ? line(exec('/usr/bin/sw_vers', ['-productVersion'])) : platform === 'linux' ? line(exec('uname', ['-r'])) : null,
    chip: mac ? line(sysctl('machdep.cpu.brand_string')) : /^model name\s*:\s*(.+)$/m.exec(read('/proc/cpuinfo') ?? '')?.[1] ?? null,
    cpuCores: mac ? int(sysctl('hw.physicalcpu')) : (read('/proc/cpuinfo') ?? '').match(/^processor\s*:/gm)?.length ?? null,
    gpuCores: mac ? int(/"gpu-core-count" = (\d+)/.exec(exec('/usr/sbin/ioreg', ['-rc', 'AGXAccelerator', '-d', '1']) ?? '')?.[1]) : null,
    memoryBytes: mac ? int(sysctl('hw.memsize')) : linuxMemory(read('/proc/meminfo') ?? '').totalBytes,
    // Zero means that macOS uses its default, which this command does not show.
    gpuLimitBytes: wired ? wired * 2 ** 20 : null,
    freeDiskBytes: freeDisk(), runtimes: RUNTIMES.map(([name, file, args]) => ({ name, version: line(exec(file, args)) })),
  };
}

export const systemExec: Exec = (file, args) => {
  try { return execFileSync(file, [...args], { encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
};
export const systemRead = (path: string): string | null => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = inventory(process.platform, process.arch, systemExec, systemRead, () => { try { const s = statfsSync('.'); return s.bavail * s.bsize; } catch { return null; } });
  console.log(JSON.stringify({ ...found, digest: digestOf(found) }, null, 2));
}
