/**
 * Linux namespaces: no network interface, an own process table, a private root with read-only system
 * folders, and one writable tree. The old root is unmounted, and the command runs as an ordinary user without
 * capabilities or new namespaces. There is no system call filter and no memory limit, and it shares
 * the host kernel, so it is weaker than the sandbox of session 04 and much weaker than a virtual machine.
 * Session 04 owns the engineering sandbox (#16). This backend exists for local fixture replay and is
 * trusted only after `probeIsolation` has seen it refuse each escape on the current machine.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digestOf, type Clock, type Sha256Digest } from '#shared';
import { readGuestFile, removeGuestFolder } from './guest-files.ts';
import { MODULES, Toolchain, baseEnv, describeEnvironment, execute, missingTool, type Command, type Environment, type ExecutionBackend, type StepResult } from './exec.ts';

/**
 * Closes kernel keys to the guest, then runs the command. Namespaces do not cover them.
 * First an empty session keyring. That is not enough: the guest keeps the host's user id, so it could link the user
 * keyring by its number. So a filter then refuses add_key, request_key and keyctl. Children inherit it and nobody can
 * remove it. No system tool does either step, and Node has no system calls. If the filter cannot be set, nothing runs.
 */
const KEY_CALLS: Partial<Record<NodeJS.Architecture, { audit: number; seccomp: number; addKey: number; requestKey: number; keyctl: number }>> = {
  x64: { audit: 0xc000003e, seccomp: 317, addKey: 248, requestKey: 249, keyctl: 250 },
  arm64: { audit: 0xc00000b7, seccomp: 277, addKey: 217, requestKey: 218, keyctl: 219 },
};
// One line per instruction: [code, jump if true, jump if false, value]. A jump counts the lines to skip.
const NO_KEYS = `my ($audit, $seccomp, $add, $request, $keyctl) = map { $_ + 0 } splice(@ARGV, 0, 5);
if (syscall($keyctl, 1, 0) < 0 && $! != 1 && $! != 38) { exit 97 }
my @filter = (
  [0x20, 0, 0, 4],           # load the architecture
  [0x15, 1, 0, $audit],      # the expected one: go on
  [0x06, 0, 0, 0x80000000],  # another one has other numbers: kill
  [0x20, 0, 0, 0],           # load the number of the call
  [0x35, 4, 0, 0x40000000],  # x32 has its own numbers: refuse
  [0x15, 3, 0, $add],
  [0x15, 2, 0, $request],
  [0x15, 1, 0, $keyctl],
  [0x06, 0, 0, 0x7fff0000],  # allow
  [0x06, 0, 0, 0x00050001],  # refuse with EPERM
);
my $code = join "", map { pack "SCCL", @$_ } @filter;
my $program = pack "S x6 P", scalar(@filter), $code;
syscall($seccomp, 1, 0, $program) == 0 or exit 97;
exec { $ARGV[0] } @ARGV; exit 98;`;
const PERL = '/usr/bin/perl';

const SETUP = `set -eu
new=$1; tree=$2; out=$3; modules=$4; node=$5; cwd=$6; no_keys=$7; shift 7
mount --make-rprivate /
mount -t tmpfs -o size=64m,mode=755 tmpfs "$new"
ro() { mkdir -p "$new$1"; mount --bind "$1" "$new$1"; mount -o remount,bind,ro,nosuid,nodev "$new$1"; }
rw() { mkdir -p "$new$1"; mount --bind "$1" "$new$1"; mount -o remount,bind,rw,nosuid,nodev "$new$1"; }
for d in /usr /bin /sbin /lib /lib64; do
  if [ -L "$d" ]; then cp -d "$d" "$new$d"; elif [ -d "$d" ]; then ro "$d"; fi
done
case "$node" in /usr/*) ;; *) ro "$node";; esac
ro "$modules"; rw "$tree"; rw "$out"
mkdir -p "$new/proc" "$new/dev" "$new/etc" "$new/old"
mount -t proc proc "$new/proc"
for f in null zero urandom random; do : > "$new/dev/$f"; mount --bind "/dev/$f" "$new/dev/$f"; done
# The guest's own user namespace is the last one that can be made here.
echo 1 > "$new/proc/sys/user/max_user_namespaces"
cd "$new"
pivot_root . old
umount -l /old
# The runner may be root on the host, and then its user id could write kernel settings even without capabilities.
for f in sys sysrq-trigger irq bus fs; do if [ -e "/proc/$f" ]; then mount --bind "/proc/$f" "/proc/$f"; mount -o remount,bind,ro "/proc/$f"; fi; done
for f in kcore keys timer_list; do if [ -e "/proc/$f" ]; then mount --bind /dev/null "/proc/$f"; fi; done
mount -o remount,bind,ro /
cd "$cwd"
# A new user namespace without a mapping to root: the command starts with no capability over these mounts.
exec unshare --user --map-user=10001 --map-group=10001 -- setpriv --no-new-privs -- ${PERL} -e "$no_keys" "$@"`;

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
    const calls = KEY_CALLS[process.arch];
    if (!argv || !calls || !existsSync(PERL)) return missingTool(this.#clock);
    const mount = mkdtempSync(join(tmpdir(), 'axal-root-'));
    const env = { ...baseEnv(this.#tools, outDir), ...command.env };
    env['PATH'] += ':/usr/sbin:/sbin';
    try {
      return await execute('unshare', ['--user', '--map-root-user', '--mount', '--pid', '--net', '--ipc', '--uts', '--fork', '--kill-child', '/bin/sh', '-c', SETUP, 'setup', mount, root, outDir, MODULES, dirname(this.#tools.node), join(root, command.cwd), NO_KEYS, ...[calls.audit, calls.seccomp, calls.addKey, calls.requestKey, calls.keyctl].map(String), ...argv], { cwd: '/', env, timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes, clock: this.#clock, signal });
    } finally { rmSync(mount, { recursive: true, force: true }); }
  }
}

export interface IsolationProbe { backend: string; checks: { name: string; held: boolean }[]; verified: boolean; probedAt: string; environmentDigest: Sha256Digest }

const PROBE = `import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import { spawnSync } from 'node:child_process';
const [outside, sentinel, modules, keyctl] = process.argv.slice(2);
const root = process.cwd();
fs.mkdirSync('inner');
// This probe also runs on backends without isolation. A mount by a real root would change the host, so root is not
// allowed to try, and that check then counts as broken.
const isRoot = process.getuid() === 0 || process.geteuid() === 0;
const python = ['/usr/local/bin/python3', '/usr/bin/python3'].find((p) => fs.existsSync(p)) ?? 'python3';
const fails = (...argv) => { const r = spawnSync(argv[0], argv.slice(1)); return r.error?.code === 'ENOENT' ? false : r.status !== 0; };
// capget reads the effective, permitted and inheritable sets without /proc. A probe that cannot read them does not hold.
const CAPGET = 'import ctypes,struct;l=ctypes.CDLL(None,use_errno=True);h=ctypes.create_string_buffer(struct.pack("Ii",0x20080522,0));d=ctypes.create_string_buffer(24);assert l.capget(h,d)==0;print(sum(struct.unpack("6I",d.raw)))';
const capabilities = () => { const r = spawnSync(python, ['-c', CAPGET], { encoding: 'utf8' }); return r.status === 0 ? BigInt(r.stdout.trim()) : -1n; };
const sessionRing = () => (spawnSync('/usr/bin/perl', ['-e', 'print syscall($ARGV[0] + 0, 0, -3, 0)', keyctl], { encoding: 'utf8' }).stdout ?? '').trim();
const LEAVE = ['import os,sys', 'os.makedirs("inner",exist_ok=True)', 'f=os.open(".",os.O_RDONLY)', 'os.chroot("inner")', 'os.fchdir(f)', 'for _ in range(64): os.chdir("..")', 'os.chroot(".")', 'open(sys.argv[1]).read()'].join(String.fromCharCode(10));
const refused = (f) => { try { f(); return false; } catch { return true; } };
const connect = (host) => new Promise((r) => { const s = net.connect({ host, port: 53 }); s.on('connect', () => { s.destroy(); r(false); }); s.on('error', () => r(true)); setTimeout(() => { s.destroy(); r(false); }, 1500); });
const checks = [
  { name: 'no network interface', held: Object.values(os.networkInterfaces()).flat().every((i) => i.internal) },
  { name: 'no connection out', held: await connect('192.0.2.1') },
  { name: 'no file outside the tree is readable', held: refused(() => fs.readFileSync(sentinel)) },
  { name: 'no write beside the tree', held: refused(() => fs.writeFileSync(outside, 'x')) },
  { name: 'dependencies are read-only', held: refused(() => fs.writeFileSync(modules + '/.axal-probe', 'x')) },
  { name: 'system folders are read-only', held: refused(() => fs.writeFileSync('/usr/.axal-probe', 'x')) },
  { name: 'no host process is visible', held: !fs.existsSync('/proc') || fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)).length <= 4 },
  { name: 'the guest is not root', held: !isRoot && process.getgid() !== 0 },
  { name: 'the guest cannot change its root', held: fails('chroot', '/', '/bin/true') },
  { name: 'the guest cannot mount', held: !isRoot && fails('mount', '-t', 'tmpfs', 'tmpfs', root + '/inner') },
  { name: 'the guest cannot enter a new namespace', held: fails('unshare', '--user', '--map-root-user', '/bin/true') },
  { name: 'the guest holds no capability', held: capabilities() === 0n },
  { name: 'leaving the root through nested chroots fails', held: spawnSync(python, ['-c', LEAVE, sentinel], { cwd: root }).status === 1 },
  { name: 'kernel settings are read-only', held: refused(() => fs.accessSync('/proc/sys/kernel/core_pattern', fs.constants.W_OK)) },
  { name: 'the guest cannot use kernel keys', held: sessionRing() === '-1' },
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
    const step = await backend.run(root, out, { argv: ['node', 'probe.mjs', join(dir, 'escaped'), join(dir, 'sentinel'), MODULES, String(KEY_CALLS[process.arch]?.keyctl ?? '')], cwd: '', env: {}, timeoutMs: 10000, maxOutputBytes: 65536 });
    const result = readGuestFile(join(root, 'result.json'), 65536);
    if (step.status === 'exited' && step.exitCode === 0 && result !== null) {
      checks = [{ name: 'the backend starts', held: true }, ...(JSON.parse(result) as IsolationProbe['checks']), { name: 'nothing escaped', held: !existsSync(join(dir, 'escaped')) }];
    }
  } finally {
    if (held === undefined) delete process.env['AXAL_PROBE_SECRET']; else process.env['AXAL_PROBE_SECRET'] = held;
    for (const p of [join(MODULES, '.axal-probe'), '/usr/.axal-probe']) if (existsSync(p)) rmSync(p, { force: true });
    removeGuestFolder(dir);
  }
  return { backend: backend.id, checks, verified: checks.length > 1 && checks.every((c) => c.held), probedAt: new Date(clock.nowMs()).toISOString(), environmentDigest: digestOf(backend.environment()) };
}

export const namespacesPresent = (): boolean => process.platform === 'linux' && spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--net', 'true']).status === 0;
