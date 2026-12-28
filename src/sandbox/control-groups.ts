import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Limits } from './contract.ts';

const NEEDED = ['memory', 'pids', 'cpu'] as const;
type Layout = { version: 1 | 2; roots: string[] };
const read = (path: string): string => { try { return readFileSync(path, 'utf8').trim(); } catch { return ''; } };
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Limits for memory, processes and CPU that hold for the whole guest, however many processes it starts.
 * Supports cgroup v1 and v2. Null when this user cannot create groups, and then nothing runs.
 */
export class ControlGroups {
  readonly #layout: Layout;
  private constructor(layout: Layout) { this.#layout = layout; }
  get version(): 1 | 2 { return this.#layout.version; }

  static open(name = 'axal-sandbox', mount = '/sys/fs/cgroup'): ControlGroups | null {
    try {
      const v2 = existsSync(join(mount, 'cgroup.controllers'));
      if (v2) {
        for (const c of NEEDED) if (!read(join(mount, 'cgroup.subtree_control')).split(' ').includes(c)) writeFileSync(join(mount, 'cgroup.subtree_control'), `+${c}`);
      } else if (!NEEDED.every((c) => existsSync(join(mount, c, 'cgroup.procs')))) return null;
      const roots = v2 ? [join(mount, name)] : NEEDED.map((c) => join(mount, c, name));
      for (const root of roots) { mkdirSync(root, { recursive: true }); accessSync(root, constants.W_OK); } // another user may own it
      if (v2) for (const c of NEEDED) writeFileSync(join(roots[0] ?? '', 'cgroup.subtree_control'), `+${c}`);
      return new ControlGroups({ version: v2 ? 2 : 1, roots });
    } catch { return null; }
  }

  #paths(id: string): string[] { return this.#layout.roots.map((r) => join(r, id)); }
  /** Which file belongs to which controller: v1 has one folder for each, v2 has one for all. */
  #file(id: string, controller: (typeof NEEDED)[number], name: string): string { return join(this.#paths(id)[this.version === 2 ? 0 : NEEDED.indexOf(controller)] ?? '', name); }

  /** Null when the group exists already. Creating the first folder is atomic, so one caller wins. */
  create(id: string, limits: Limits): string[] | null {
    const paths = this.#paths(id);
    try { for (const path of paths) mkdirSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null; throw error; }
    const set = (c: (typeof NEEDED)[number], name: string, value: string): void => writeFileSync(this.#file(id, c, name), value);
    if (this.version === 2) {
      set('memory', 'memory.max', String(limits.memoryBytes));
      if (existsSync(this.#file(id, 'memory', 'memory.swap.max'))) set('memory', 'memory.swap.max', '0');
      // memory.oom.group stays off: it would also kill the launcher, which reports how the job ended. Any kill already fails the job.
      set('pids', 'pids.max', String(limits.processes));
      set('cpu', 'cpu.max', `${limits.cpuPercent * 1000} 100000`);
    } else {
      set('memory', 'memory.limit_in_bytes', String(limits.memoryBytes));
      if (existsSync(this.#file(id, 'memory', 'memory.memsw.limit_in_bytes'))) set('memory', 'memory.memsw.limit_in_bytes', String(limits.memoryBytes));
      set('pids', 'pids.max', String(limits.processes));
      set('cpu', 'cpu.cfs_period_us', '100000');
      set('cpu', 'cpu.cfs_quota_us', String(limits.cpuPercent * 1000));
    }
    return paths;
  }

  processes(id: string): number[] { return [...new Set(this.#paths(id).flatMap((p) => read(join(p, 'cgroup.procs')).split('\n').filter(Boolean).map(Number)))]; }

  usage(id: string): { outOfMemory: boolean; peakMemoryBytes: number | null; processLimitHits: number } {
    const event = (text: string, key: string): number => Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(text)?.[1] ?? 0);
    const memory = this.version === 2 ? read(this.#file(id, 'memory', 'memory.events')) : read(this.#file(id, 'memory', 'memory.oom_control'));
    const peak = Number(read(this.#file(id, 'memory', this.version === 2 ? 'memory.peak' : 'memory.max_usage_in_bytes')) || NaN);
    return { outOfMemory: event(memory, 'oom_kill') > 0, peakMemoryBytes: Number.isFinite(peak) ? peak : null, processLimitHits: event(read(this.#file(id, 'pids', 'pids.events')), 'max') };
  }

  /** Kills everything in the group and keeps the group. False when something is still there afterwards. */
  async empty(id: string): Promise<boolean> {
    for (let round = 0; round < 200; round += 1) {
      const pids = this.processes(id);
      if (!pids.length) return true;
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ } }
      await pause(10);
    }
    return false;
  }

  /** Kills everything in the group and removes it. False when something is still there afterwards. */
  async destroy(id: string): Promise<boolean> {
    for (let round = 0; round < 200; round += 1) {
      const pids = this.processes(id);
      if (this.version === 2 && existsSync(this.#file(id, 'pids', 'cgroup.kill'))) { try { writeFileSync(this.#file(id, 'pids', 'cgroup.kill'), '1'); } catch { /* already gone */ } }
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ } }
      if (!pids.length) {
        for (const path of this.#paths(id)) { try { rmdirSync(path); } catch { /* the last process is still leaving */ } }
        if (this.#paths(id).every((p) => !existsSync(p))) return true;
      }
      await pause(10);
    }
    return false;
  }
}
