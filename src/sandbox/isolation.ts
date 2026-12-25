import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chownSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nowUtc, parseUtc, sha256, type Clock } from '#shared';
import { ControlGroups } from './control-groups.ts';
import { DEFAULT_LIMITS, GUEST_ENV, limitsOf, refuse, type Limits } from './contract.ts';
import { LAUNCHER, runGuest, type GuestEnd } from './guest.ts';
import type { Toolchain } from './store.ts';

const PROBE = fileURLToPath(new URL('../../sandbox/probe.mjs', import.meta.url));
const MAX_AGE_MS = 3_600_000;
/** Host users without an account, one for each job. Two jobs can then never signal or read each other. */
export const FIRST_HOST_ID = 700_000;
export const HOST_IDS = 4096;

export type IsolationCheck = { name: string; passed: boolean; detail: string };
export type IsolationReport = { platform: string; kernel: string; controlGroups: 1 | 2 | null; privilegedHost: boolean; launcherDigest: string; toolchainDigest: string | null; checkedAt: string; checks: IsolationCheck[] };

const bootId = (): string => { try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return 'unknown'; } };
export const launcherDigest = (): string => sha256(readFileSync(LAUNCHER));

/** Processes of one host user that can still run. A zombie has no memory, files or threads left. */
export function processesOf(hostId: number): number[] {
  return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).filter((n) => {
    try { const status = readFileSync(`/proc/${n}/status`, 'utf8'); return Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) === hostId && !/^State:\s+[ZX]/m.test(status); } catch { return false; }
  }).map(Number);
}
/** Waits for killed processes to finish leaving. False when one is still there after two seconds. */
export async function allGone(hostId: number): Promise<boolean> {
  for (let round = 0; round < 100; round += 1) { if (processesOf(hostId).length === 0) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
}

/**
 * Reserves a host user for one run by creating its control group. That creation is atomic for the whole
 * machine, so two executors can never give two guests the same user.
 */
export function claimHostUser(groups: ControlGroups, limits: Limits): { hostId: number; group: string; paths: string[] } {
  const start = randomBytes(2).readUInt16BE() % HOST_IDS;
  for (let i = 0; i < HOST_IDS; i += 1) {
    const hostId = FIRST_HOST_ID + ((start + i) % HOST_IDS);
    const paths = groups.create(`user-${hostId}`, limits);
    if (paths) return { hostId, group: `user-${hostId}`, paths };
  }
  return refuse('SETUP_FAILED', 'every sandbox user is taken');
}

/** The guest user must be able to walk to its own folder. Null when it can. */
export function unreachable(path: string): string | null {
  for (let at = resolve(path); at !== '/'; at = dirname(at)) { const s = lstatSync(at); if (s.isSymbolicLink()) return 'the sandbox folder is behind a symbolic link'; if ((s.mode & 0o001) === 0) return 'a folder above the sandbox is closed to other users'; }
  return null;
}

/**
 * Proof that the boundary held on this machine, in this boot, with this launcher and toolchain. Only
 * `verifyIsolation` can make one, and the executor runs nothing without it. A proof lasts one hour.
 */
export class Isolation {
  readonly report: IsolationReport;
  readonly groups: ControlGroups;
  readonly toolchain: Toolchain;
  readonly #boot = bootId();
  static readonly #key = Symbol('isolation');
  constructor(key: symbol, report: IsolationReport, groups: ControlGroups, toolchain: Toolchain) {
    if (key !== Isolation.#key) throw new TypeError('an isolation proof comes from verifyIsolation only');
    this.report = Object.freeze(report); this.groups = groups; this.toolchain = toolchain;
  }
  static make(report: IsolationReport, groups: ControlGroups, toolchain: Toolchain): Isolation | null { return report.checks.length >= REQUIRED && report.checks.every((c) => c.passed) ? new Isolation(Isolation.#key, report, groups, toolchain) : null; }
  isCurrent(clock: Clock): boolean {
    const age = clock.nowMs() - parseUtc(this.report.checkedAt);
    return age >= 0 && age < MAX_AGE_MS && this.#boot === bootId() && this.report.launcherDigest === launcherDigest();
  }
}
/** Number of checks a full run makes. A shorter list means that a probe did not run. */
const REQUIRED = 27;

/**
 * Tries to break out in harmless ways and reports what happened. Returns no proof when any check
 * fails, or when the platform lacks what the guest needs. There is no weaker fallback.
 */
export async function verifyIsolation(options: { root: string; toolchain: () => Toolchain; clock: Clock; python?: string }): Promise<{ isolation: Isolation | null; report: IsolationReport }> {
  const { root, clock } = options;
  const report: IsolationReport = { platform: `${process.platform}-${process.arch}`, kernel: release(), controlGroups: null, privilegedHost: process.getuid?.() === 0, launcherDigest: launcherDigest(), toolchainDigest: null, checkedAt: nowUtc(clock), checks: [] };
  const check = (name: string, passed: boolean, detail: unknown = null): boolean => { report.checks.push({ name, passed, detail: passed ? '' : JSON.stringify(detail).slice(0, 300) }); return passed; };
  const stop = (): { isolation: null; report: IsolationReport } => ({ isolation: null, report });

  if (!check('platform is supported', process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64'), report.platform)) return stop();
  const groups = ControlGroups.open();
  if (!check('control groups can be created', groups !== null) || !groups) return stop();
  report.controlGroups = groups.version;
  mkdirSync(root, { recursive: true });
  const blocked = report.privilegedHost ? unreachable(root) : null;
  if (!check('the guest user can reach the sandbox folder', blocked === null, blocked)) return stop();
  const toolchain = options.toolchain();
  report.toolchainDigest = toolchain.digest;

  const folder = mkdtempSync(join(root, 'probe-'));
  const sentinel = join(folder, 'sentinel');
  const secret = randomBytes(16).toString('hex');
  try {
    chmodSync(folder, 0o711);
    writeFileSync(sentinel, secret, { mode: 0o644 }); // readable by every host user, so only the boundary hides it
    const run = async (mode: string, change: Partial<Limits>): Promise<GuestEnd & { usage: ReturnType<ControlGroups['usage']>; cleaned: boolean; left: number; gone: boolean }> => {
      const job = join(folder, mode);
      const limits = limitsOf({ ...DEFAULT_LIMITS, wallMs: 15_000, ...change });
      for (const d of ['', 'tree', 'mnt']) { mkdirSync(join(job, d)); chmodSync(join(job, d), 0o755); }
      writeFileSync(join(job, 'tree', 'probe.mjs'), readFileSync(PROBE));
      chmodSync(join(job, 'tree', 'probe.mjs'), 0o666); // open to all, so only the read-only mount can refuse a write
      const { hostId, group: id, paths: controlGroups } = claimHostUser(groups, limits);
      if (report.privilegedHost) chownSync(join(job, 'mnt'), hostId, hostId);
      const kill = (): void => { for (const pid of groups.processes(id)) { try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ } } };
      process.env['AXAL_SANDBOX_SENTINEL'] = secret;
      const end = await runGuest({ mountpoint: join(job, 'mnt'), toolchain: toolchain.path, tree: join(job, 'tree'), dependencies: null, controlGroups, hostId, argv: ['/toolchain/bin/node', '/work/probe.mjs', mode, sentinel], env: GUEST_ENV, limits }, kill, options.python);
      delete process.env['AXAL_SANDBOX_SENTINEL'];
      const usage = groups.usage(id);
      const left = groups.processes(id).length;
      const gone = !report.privilegedHost || await allGone(hostId);
      const cleaned = await groups.destroy(id);
      return { ...end, usage, cleaned, left, gone };
    };

    const a = await run('boundary', { storageBytes: 8 << 20 });
    let seen: Record<string, unknown> & { readHost?: Record<string, unknown>; write?: Record<string, unknown>; network?: Record<string, unknown>; storage?: { full?: unknown; filled?: number } } = {};
    try { seen = JSON.parse(a.stdout.toString('utf8')) as typeof seen; } catch { /* the checks below fail */ }
    if (!check('the guest starts and ends', a.started && a.exitCode === 0 && seen.uid !== undefined, { problem: a.problem, exitCode: a.exitCode, signal: a.signal, stderr: a.stderr.toString('utf8').slice(0, 200) })) return stop();
    const same = (x: unknown, y: unknown): boolean => JSON.stringify(x) === JSON.stringify(y);
    check('the guest is not root', seen['uid'] === 10001 && seen['gid'] === 10001 && a.exitCode === 0 && !(seen['groups'] as number[]).includes(0), [seen['uid'], seen['gid'], seen['groups']]);
    check('it cannot become root', seen['becomeRoot'] !== 'ok', seen['becomeRoot']);
    check('nothing is inherited from the environment', same(seen['environment'], Object.keys(GUEST_ENV).sort()), seen['environment']);
    check('only the expected folders exist', same((seen['root'] as string[]).filter((n) => !['lib', 'lib64'].includes(n)), ['dev', 'out', 'tmp', 'toolchain', 'work']), seen['root']);
    check('only harmless devices exist', same(seen['devices'], ['full', 'null', 'random', 'urandom', 'zero']), seen['devices']);
    const host = seen.readHost ?? {};
    check('host files are not there', host['sentinel'] === 'ENOENT' && host['passwd'] === 'ENOENT' && host['proc'] === 'ENOENT' && host['sys'] === 'ENOENT', host);
    check('a symbolic link does not lead out', host['link'] === 'ENOENT', host);
    check('no host socket is there', host['docker'] === 'ENOENT' && seen.network?.['hostSocket'] === 'ENOENT', [host['docker'], seen.network]);
    const w = seen.write ?? {};
    check('the source is read-only', w['source'] === 'EROFS' && w['existing'] === 'EROFS' && w['remove'] === 'EROFS' && w['chmod'] === 'EROFS', w);
    check('the programs are read-only', w['toolchain'] === 'EROFS' && w['root'] === 'EROFS', w);
    check('temporary folders are writable', w['tmp'] === 'ok' && w['out'] === true, w);
    check('a written file cannot be executed', seen['executeWritten'] === 'EACCES', seen['executeWritten']);
    check('there is no shell', seen['shell'] === 'ENOENT', seen['shell']);
    check('no TCP connection is possible', ['loopback', 'outside', 'ipv6'].every((k) => seen.network?.[k] === 'EPERM'), seen.network);
    check('no datagram leaves', !['ok', undefined].includes(seen.network?.['datagram'] as string), seen.network);
    check('storage is limited', seen.storage?.full === 'ENOSPC' && (seen.storage.filled ?? Infinity) <= 4 << 20, seen.storage);
    check('nothing survives the first process', a.left === 0 && a.cleaned, a.left);

    const [memory, processes, forever, output] = [await run('memory', { memoryBytes: 128 << 20 }), await run('processes', { processes: 64 }), await run('forever', { wallMs: 700 }), await run('output', { outputBytes: 10_000 })];
    check('memory is limited', memory.started && memory.exitCode !== 0 && memory.usage.outOfMemory, [memory.exitCode, memory.signal, memory.usage]);
    let counted = { running: Infinity, refused: 0 };
    try { counted = JSON.parse(processes.stdout.toString('utf8')) as typeof counted; } catch { /* the limit can also stop the counter itself */ }
    check('the number of processes is limited', processes.started && processes.usage.processLimitHits > 0, [counted, processes.usage]);
    check('children left behind are gone', processes.left === 0 && processes.cleaned, processes.left);
    check('time is limited', forever.timedOut && forever.exitCode === null, [forever.timedOut, forever.exitCode, forever.signal]);
    check('a detached child is gone after the time limit', forever.left === 0 && forever.cleaned, forever.left);
    check('output is limited', output.outputExceeded && output.stdout.byteLength === 10_000 && output.cleaned, output.stdout.byteLength);
    check('no process of the guest user is left', [a, memory, processes, forever, output].every((r) => r.gone));
    check('the host folder is unchanged', readFileSync(sentinel, 'utf8') === secret && !existsSync(join(folder, 'created')));
  } catch (error) {
    // Whatever went wrong, the boundary was not proved.
    check('the probe ran to its end', false, (error as { code?: string }).code ?? 'unknown');
    return stop();
  } finally { rmSync(folder, { recursive: true, force: true }); }
  return { isolation: Isolation.make(report, groups, toolchain), report };
}
