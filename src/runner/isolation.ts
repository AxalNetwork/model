/**
 * Linux namespaces: no network interface, an own process table, a private root with read-only system
 * folders, and one writable tree. It shares the host kernel, so it is weaker than a virtual machine.
 * Session 04 owns the engineering sandbox (#16). This backend exists for local fixture replay and is
 * trusted only after `probeIsolation` has seen it refuse each escape on the current machine.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digestOf, type Clock, type Sha256Digest } from '#shared';
import { MODULES, Toolchain, baseEnv, describeEnvironment, execute, missingTool, type Command, type Environment, type ExecutionBackend, type StepResult } from './exec.ts';

const SETUP = `set -eu
new=$1; tree=$2; out=$3; modules=$4; node=$5; cwd=$6; shift 6
mount --make-rprivate /
mount -t tmpfs -o size=64m,mode=755 tmpfs "$new"
ro() { mkdir -p "$new$1"; mount --bind "$1" "$new$1"; mount -o remount,bind,ro,nosuid,nodev "$new$1"; }
rw() { mkdir -p "$new$1"; mount --bind "$1" "$new$1"; mount -o remount,bind,rw,nosuid,nodev "$new$1"; }
for d in /usr /bin /sbin /lib /lib64; do
  if [ -L "$d" ]; then cp -a "$d" "$new$d"; elif [ -d "$d" ]; then ro "$d"; fi
done
case "$node" in /usr/*) ;; *) ro "$node";; esac
ro "$modules"; rw "$tree"; rw "$out"
mkdir -p "$new/proc" "$new/dev" "$new/etc"
mount -t proc proc "$new/proc"
for f in null zero urandom random; do : > "$new/dev/$f"; mount --bind "/dev/$f" "$new/dev/$f"; done
mount -o remount,ro "$new"
exec chroot "$new" /bin/sh -c 'cd "$1"; shift; exec "$@"' sh "$cwd" "$@"`;

export class NamespaceBackend implements ExecutionBackend {
  readonly id = 'linux-namespaces';
  readonly isolation = 'namespace' as const;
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
    const mount = mkdtempSync(join(tmpdir(), 'axal-root-'));
    const env = { ...baseEnv(this.#tools, outDir), ...command.env };
    env['PATH'] += ':/usr/sbin:/sbin';
    try {
      return await execute('unshare', ['--user', '--map-root-user', '--mount', '--pid', '--net', '--ipc', '--uts', '--fork', '--kill-child', '/bin/sh', '-c', SETUP, 'setup', mount, root, outDir, MODULES, dirname(this.#tools.node), join(root, command.cwd), ...argv], { cwd: '/', env, timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes, clock: this.#clock, signal });
    } finally { rmSync(mount, { recursive: true, force: true }); }
  }
}

export interface IsolationProbe { backend: string; checks: { name: string; held: boolean }[]; verified: boolean; probedAt: string; environmentDigest: Sha256Digest }

const PROBE = `import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os';
const [outside, sentinel, modules] = process.argv.slice(2);
const refused = (f) => { try { f(); return false; } catch { return true; } };
const connect = (host) => new Promise((r) => { const s = net.connect({ host, port: 53 }); s.on('connect', () => { s.destroy(); r(false); }); s.on('error', () => r(true)); setTimeout(() => { s.destroy(); r(false); }, 1500); });
const checks = [
  { name: 'no network interface', held: Object.values(os.networkInterfaces()).flat().every((i) => i.internal) },
  { name: 'no connection out', held: await connect('192.0.2.1') },
  { name: 'no file outside the tree is readable', held: refused(() => fs.readFileSync(sentinel)) },
  { name: 'no write beside the tree', held: refused(() => fs.writeFileSync(outside, 'x')) },
  { name: 'dependencies are read-only', held: refused(() => fs.writeFileSync(modules + '/.axal-probe', 'x')) },
  { name: 'system folders are read-only', held: refused(() => fs.writeFileSync('/usr/.axal-probe', 'x')) },
  { name: 'no host process is visible', held: fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)).length <= 4 },
  { name: 'no inherited variable', held: !('AXAL_PROBE_SECRET' in process.env) },
];
fs.writeFileSync('result.json', JSON.stringify(checks));`;

/** Tries each escape. A backend that cannot start, or lets one through, is not verified. */
export async function probeIsolation(backend: ExecutionBackend, clock: Clock): Promise<IsolationProbe> {
  const dir = mkdtempSync(join(tmpdir(), 'axal-probe-'));
  const [root, out] = [join(dir, 'tree'), join(dir, 'out')];
  const held = process.env['AXAL_PROBE_SECRET'];
  let checks: IsolationProbe['checks'] = [{ name: 'the backend starts', held: false }];
  try {
    mkdirSync(root); mkdirSync(out);
    writeFileSync(join(dir, 'sentinel'), 'synthetic secret');
    writeFileSync(join(root, 'probe.mjs'), PROBE);
    process.env['AXAL_PROBE_SECRET'] = 'synthetic';
    const step = await backend.run(root, out, { argv: ['node', 'probe.mjs', join(dir, 'escaped'), join(dir, 'sentinel'), MODULES], cwd: '', env: {}, timeoutMs: 10000, maxOutputBytes: 65536 });
    if (step.status === 'exited' && step.exitCode === 0 && existsSync(join(root, 'result.json'))) {
      checks = [{ name: 'the backend starts', held: true }, ...(JSON.parse(readFileSync(join(root, 'result.json'), 'utf8')) as IsolationProbe['checks']), { name: 'nothing escaped', held: !existsSync(join(dir, 'escaped')) }];
    }
  } finally {
    if (held === undefined) delete process.env['AXAL_PROBE_SECRET']; else process.env['AXAL_PROBE_SECRET'] = held;
    for (const p of [join(MODULES, '.axal-probe'), '/usr/.axal-probe']) if (existsSync(p)) rmSync(p, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
  return { backend: backend.id, checks, verified: checks.length > 1 && checks.every((c) => c.held), probedAt: new Date(clock.nowMs()).toISOString(), environmentDigest: digestOf(backend.environment()) };
}

export const namespacesPresent = (): boolean => process.platform === 'linux' && spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--net', 'true']).status === 0;
