import type { HostSample } from '../models/harness.ts';

/** Runs a fixed program and returns its output, or null when it is missing or fails. */
export type Exec = (file: string, args: readonly string[]) => string | null;
const number = (s: string | undefined): number | null => (s !== undefined && /^\d+(\.\d+)?$/.test(s) ? Number(s) : null);

export function linuxMemory(meminfo: string): Omit<HostSample, 'milliwatts'> {
  const kb = (name: string): number | null => { const n = number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(meminfo)?.[1]); return n === null ? null : n * 1024; };
  const total = kb('SwapTotal'); const free = kb('SwapFree');
  return { totalBytes: kb('MemTotal'), availableBytes: kb('MemAvailable'), swapUsedBytes: total === null || free === null ? null : total - free };
}
/** Free, inactive, speculative and purgeable pages can be given to a program without swapping. */
export function macMemory(memsize: string | null, vmStat: string | null, swapUsage: string | null): Omit<HostSample, 'milliwatts'> {
  const page = number(/page size of (\d+) bytes/.exec(vmStat ?? '')?.[1]);
  const pages = ['Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable'].map((n) => number(new RegExp(`^${n}:\\s+(\\d+)\\.`, 'm').exec(vmStat ?? '')?.[1]));
  const used = /used = (\d+(?:\.\d+)?)([KMG])/.exec(swapUsage ?? '');
  return {
    totalBytes: number(memsize?.trim()),
    availableBytes: page === null || pages.includes(null) ? null : page * pages.reduce<number>((a, b) => a + b!, 0),
    swapUsedBytes: used ? Math.round(Number(used[1]) * { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30 }[used[2] as 'K' | 'M' | 'G']) : null,
  };
}
/** Last reading in a `powermetrics` log. */
export function lastPower(log: string): number | null { return number([...log.matchAll(/^Combined Power \(CPU \+ GPU \+ ANE\): (\d+) mW$/gm)].at(-1)?.[1]); }

/**
 * Reads memory and swap of the whole machine. Power needs administrator rights on macOS, so an operator
 * writes it to a file and this module only reads the file. A missing source gives null, never zero.
 */
export function hostSampler(platform: string, exec: Exec, read: (path: string) => string | null, powerLog: string | null): () => HostSample {
  return () => {
    const memory = platform === 'linux' ? linuxMemory(read('/proc/meminfo') ?? '')
      : platform === 'darwin' ? macMemory(exec('/usr/sbin/sysctl', ['-n', 'hw.memsize']), exec('/usr/bin/vm_stat', []), exec('/usr/sbin/sysctl', ['-n', 'vm.swapusage']))
      : { totalBytes: null, availableBytes: null, swapUsedBytes: null };
    return { ...memory, milliwatts: powerLog === null ? null : lastPower(read(powerLog) ?? '') };
  };
}
