/** Runs one command in one directory and says exactly what happened, including when it did not finish. */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxalError, digestOf, nowUtc, sha256, type Clock, type Sha256Digest } from '#shared';

export type ToolName = 'node' | 'tsc' | 'python3';
export interface Command {
  /** First item is a tool name, never a path. The backend decides which binary that is. */
  argv: [ToolName, ...string[]];
  /** Relative to the tree. Empty is its root. */
  cwd: string;
  /** Added to the fixed environment. Values are recorded as a digest, names in clear. */
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
}
export type StepStatus = 'exited' | 'timeout' | 'interrupted' | 'output_limit' | 'signalled' | 'tool_missing' | 'spawn_failed';
export interface OutputInfo { digest: Sha256Digest; bytes: number; truncated: boolean }
export interface ResourceUsage { method: 'proc-sampled'; samples: number; maxRssKb: number; cpuMs: number }
export interface StepResult {
  status: StepStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  stdout: OutputInfo;
  stderr: OutputInfo;
  /** Null when the platform gives no measurement. Never estimated. */
  usage: ResourceUsage | null;
  /** Kept in memory for diagnosis only. Never part of a manifest, because output can hold anything. */
  tail: string;
}
export interface Environment {
  platform: string; arch: string;
  /** Digest of the container image, or null when nobody supplied one. */
  imageDigest: Sha256Digest | null;
  tools: Partial<Record<ToolName, { version: string; digest: Sha256Digest }>>;
  envNames: string[]; envDigest: Sha256Digest;
}
export type Isolation = 'none' | 'namespace' | 'external';
export interface ExecutionBackend {
  readonly id: string;
  readonly isolation: Isolation;
  environment(): Environment;
  run(root: string, outDir: string, command: Command, signal?: AbortSignal): Promise<StepResult>;
}

export const MODULES = fileURLToPath(new URL('../../node_modules', import.meta.url));
const TSC = join(MODULES, 'typescript', 'lib', 'tsc.js');
const which = (name: string): string | null => (process.env['PATH'] ?? '').split(delimiter).map((d) => join(d, name)).find((p) => existsSync(p)) ?? null;
const fileDigest = (path: string): Sha256Digest => sha256(readFileSync(path));

/** Real binaries behind the tool names. A missing tool stays missing; nothing is installed. */
export class Toolchain {
  readonly node = process.execPath;
  readonly python3: string | null;
  readonly #info: Environment['tools'];
  constructor(options: { python3?: string | null } = {}) {
    this.python3 = options.python3 === undefined ? which('python3') : options.python3;
    this.#info = { node: { version: process.version, digest: fileDigest(this.node) } };
    if (existsSync(TSC)) this.#info.tsc = { version: (JSON.parse(readFileSync(join(MODULES, 'typescript', 'package.json'), 'utf8')) as { version: string }).version, digest: fileDigest(TSC) };
    if (this.python3) this.#info.python3 = { version: spawnSync(this.python3, ['--version'], { encoding: 'utf8' }).stdout.trim(), digest: fileDigest(this.python3) };
  }
  describe(): Environment['tools'] { return this.#info; }
  resolve(argv: Command['argv']): string[] | null {
    const [tool, ...rest] = argv;
    if (tool === 'node') return [this.node, ...rest];
    if (tool === 'tsc') return existsSync(TSC) ? [this.node, TSC, ...rest] : null;
    if (tool === 'python3') return this.python3 ? [this.python3, '-I', '-B', ...rest] : null;
    throw new AxalError('TOOL_NOT_ALLOWED', 'only node, tsc and python3 can run');
  }
}

/** Nothing from the parent environment is inherited, so a credential there cannot reach the code. */
export const baseEnv = (toolchain: Toolchain, tmp: string): Record<string, string> => ({ PATH: `${dirname(toolchain.node)}${delimiter}/usr/bin${delimiter}/bin`, HOME: tmp, TMPDIR: tmp, TZ: 'UTC', LANG: 'C.UTF-8', CI: '1', NO_COLOR: '1' });

export function describeEnvironment(toolchain: Toolchain, imageDigest: Sha256Digest | null): Environment {
  const env = baseEnv(toolchain, '<tmp>');
  return { platform: process.platform, arch: process.arch, imageDigest, tools: toolchain.describe(), envNames: Object.keys(env).sort(), envDigest: digestOf({ ...env, PATH: '<tools>' }) };
}

class Capture {
  readonly #hash = createHash('sha256');
  readonly #limit: number;
  readonly #kept: Buffer[] = [];
  #keptBytes = 0;
  bytes = 0;
  constructor(limit: number) { this.#limit = limit; }
  add(chunk: Buffer): void {
    this.#hash.update(chunk);
    this.bytes += chunk.length;
    const part = chunk.subarray(0, Math.max(0, this.#limit - this.#keptBytes));
    if (part.length) { this.#kept.push(part); this.#keptBytes += part.length; }
  }
  info(): OutputInfo { return { digest: `sha256:${this.#hash.digest('hex')}`, bytes: this.bytes, truncated: this.bytes > this.#limit }; }
  text(): string { return Buffer.concat(this.#kept).toString('utf8'); }
}

/** Reads /proc for the whole process group. Short runs can fall between samples, so `samples` is reported. */
function sampler(leader: number): { stop(): ResourceUsage | null } {
  if (process.platform !== 'linux') return { stop: () => null };
  const cpu = new Map<number, number>();
  let maxRssKb = 0;
  let samples = 0;
  const sample = (): void => {
    let rss = 0;
    let seen = false;
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(f[2]) !== leader && Number(f[3]) !== leader) continue; // process group or session
        cpu.set(Number(name), (Number(f[11]) + Number(f[12])) * 10);
        rss += Number(f[21]) * 4;
        seen = true;
      } catch { /* the process ended between listing and reading */ }
    }
    if (seen) { samples++; maxRssKb = Math.max(maxRssKb, rss); }
  };
  const timer = setInterval(sample, 20);
  sample();
  return { stop: () => { clearInterval(timer); return samples ? { method: 'proc-sampled', samples, maxRssKb, cpuMs: [...cpu.values()].reduce((a, b) => a + b, 0) } : null; } };
}

const EMPTY: OutputInfo = { digest: sha256(''), bytes: 0, truncated: false };

export async function execute(file: string, args: readonly string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number; maxOutputBytes: number; clock: Clock; signal?: AbortSignal | undefined }): Promise<StepResult> {
  const { clock, signal } = options;
  const startedAt = nowUtc(clock);
  const begin = process.hrtime.bigint();
  const end = (part: Pick<StepResult, 'status' | 'exitCode' | 'signal' | 'usage' | 'tail'> & Partial<StepResult>): StepResult => ({
    startedAt, finishedAt: nowUtc(clock), durationMs: Math.round(Number(process.hrtime.bigint() - begin) / 1e6), stdout: EMPTY, stderr: EMPTY, ...part,
  });
  if (signal?.aborted) return end({ status: 'interrupted', exitCode: null, signal: null, usage: null, tail: '' });
  return await new Promise((resolve) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const [out, err] = [new Capture(options.maxOutputBytes), new Capture(options.maxOutputBytes)];
    let stopped: StepStatus | null = null;
    const kill = (why: StepStatus): void => {
      stopped ??= why;
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const usage = child.pid ? sampler(child.pid) : null;
    const timer = setTimeout(() => kill('timeout'), options.timeoutMs);
    const abort = (): void => kill('interrupted');
    signal?.addEventListener('abort', abort, { once: true });
    const take = (c: Capture) => (chunk: Buffer): void => { c.add(chunk); if (c.bytes > options.maxOutputBytes * 16) kill('output_limit'); };
    child.stdout.on('data', take(out));
    child.stderr.on('data', take(err));
    const finish = (part: Pick<StepResult, 'status' | 'exitCode' | 'signal'>): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      // A background child must not outlive the step.
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none left */ }
      resolve(end({ ...part, usage: usage?.stop() ?? null, stdout: out.info(), stderr: err.info(), tail: `${out.text()}\n${err.text()}`.slice(-4000) }));
    };
    child.on('error', () => finish({ status: 'spawn_failed', exitCode: null, signal: null }));
    child.on('close', (code, sig) => finish({ status: stopped ?? (sig ? 'signalled' : 'exited'), exitCode: stopped ? null : code, signal: sig }));
  });
}

/** No isolation at all. Only trees that a person approved by digest may run here; see `admission.ts`. */
export class ProcessBackend implements ExecutionBackend {
  readonly id = 'process';
  readonly isolation = 'none' as const;
  readonly #clock: Clock;
  readonly #tools: Toolchain;
  readonly #image: Sha256Digest | null;
  constructor(options: { clock: Clock; toolchain?: Toolchain; imageDigest?: Sha256Digest | null }) {
    this.#clock = options.clock;
    this.#tools = options.toolchain ?? new Toolchain();
    this.#image = options.imageDigest ?? null;
  }
  environment(): Environment { return describeEnvironment(this.#tools, this.#image); }
  async run(root: string, outDir: string, command: Command, signal?: AbortSignal): Promise<StepResult> {
    const argv = this.#tools.resolve(command.argv);
    if (!argv) return missingTool(this.#clock);
    return execute(argv[0]!, argv.slice(1), { cwd: join(root, command.cwd), env: { ...baseEnv(this.#tools, outDir), ...command.env }, timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes, clock: this.#clock, signal });
  }
}

export function missingTool(clock: Clock): StepResult {
  const at = nowUtc(clock);
  return { status: 'tool_missing', exitCode: null, signal: null, startedAt: at, finishedAt: at, durationMs: 0, stdout: EMPTY, stderr: EMPTY, usage: null, tail: '' };
}
