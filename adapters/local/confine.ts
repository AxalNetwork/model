/**
 * Starts a runtime so that it reaches no network and only the files it was given. On Linux with namespaces, on a Mac with `sandbox-exec`.
 *
 *   node adapters/local/confine.ts --check
 *   node adapters/local/confine.ts --read <model.gguf> --read <installation of llama.cpp> --write <folder of the socket> -- llama-server …
 *
 * It limits what a trusted runtime can do by mistake or through a bad model file. It shares the kernel, limits no memory and is weaker
 * than `sandbox/`, which runs one short job. Nothing may rely on it before `probeConfinement` has tried to break out on this computer.
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { AxalError } from '#shared';

export type Confinement = { /** Files and folders it may read and run. */ read: readonly string[]; /** Folders it may write, for example for its socket. */ write?: readonly string[] };
const refuse = (message: string): never => { throw new AxalError('CONFINEMENT_INVALID', message); };

/** The path as given and the real one. A path that would open the whole computer or the whole home folder is refused. */
function paths(list: readonly string[], folder: boolean): string[] {
  const home = [homedir(), realpathSync(homedir())];
  return [...new Set(list.flatMap((p) => {
    if (!isAbsolute(p) || resolve(p) !== p || /[\0-\x1f]/.test(p)) return refuse('give an absolute path without . or ..');
    if (!existsSync(p)) return refuse('a path does not exist');
    const real = realpathSync(p);
    for (const x of [p, real]) {
      if (x === '/' || home.some((h) => h === x || h.startsWith(`${x}/`))) refuse('a path holds the whole home folder');
      if (/^\/(?:proc|sys|dev)(?:\/|$)/.test(x)) refuse('a path belongs to the system');
    }
    if (folder && !statSync(real).isDirectory()) refuse('only a folder can be written');
    return [p, real];
  }))];
}

const LINUX = `set -eu
new=$1; shift
mount --make-rprivate /
mount -t tmpfs -o size=64m,mode=755 tmpfs "$new"
put() { if [ -d "$2" ]; then mkdir -p "$new$2"; else mkdir -p "$new$(dirname "$2")"; [ -e "$new$2" ] || : > "$new$2"; fi
  mount --bind "$2" "$new$2"; mount -o "remount,bind,$1,nosuid,nodev" "$new$2" 2>/dev/null || mount -o "remount,bind,$1,nosuid,nodev,noexec" "$new$2"; }
for d in /usr /bin /sbin /lib /lib64; do if [ -L "$d" ]; then cp -d "$d" "$new$d"; elif [ -d "$d" ]; then put ro "$d"; fi; done
mkdir -p "$new/proc" "$new/dev" "$new/tmp" "$new/old"
mount -t tmpfs -o size=256m,mode=1777,nosuid,nodev tmpfs "$new/tmp"
if [ -d /sys/devices/system/cpu ]; then put ro /sys/devices/system/cpu; fi
mount -t proc proc "$new/proc"
for f in null zero urandom random; do : > "$new/dev/$f"; mount --bind "/dev/$f" "$new/dev/$f"; done
while [ "$1" != -- ]; do put "$1" "$2"; shift 2; done
shift
echo 1 > "$new/proc/sys/user/max_user_namespaces"
cd "$new"; pivot_root . old; umount -l /old
for f in sys sysrq-trigger irq bus fs; do if [ -e "/proc/$f" ]; then mount --bind "/proc/$f" "/proc/$f"; mount -o remount,bind,ro "/proc/$f"; fi; done
for f in kcore keys timer_list; do if [ -e "/proc/$f" ]; then mount --bind /dev/null "/proc/$f"; fi; done
mount -o remount,bind,ro /
cd /
exec unshare --user --map-user=10001 --map-group=10001 -- setpriv --no-new-privs -- "$@"`;

const quoted = (p: string): string => `"${p.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
/** The last rule that matches counts. Graphics need many system services, so it starts from "allow" and takes away. */
function macProfile(read: readonly string[], write: readonly string[]): string {
  const under = (list: readonly string[]): string => list.map((p) => `(literal ${quoted(p)}) (subpath ${quoted(p)})`).join(' ');
  return `(version 1)
(allow default)
(deny network*)
(deny appleevent-send)
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.pasteboard.1"))
(deny signal)
(allow signal (target self))
(deny file-write*)
(allow file-write* (literal "/dev/null"))
(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))
(allow file-read* ${under([...read, ...write])})
(deny process-exec*)
(allow process-exec* ${under(read)})
${write.length ? `(allow file-write* ${under(write)})\n(allow network-bind network-inbound (local unix-socket ${write.map((p) => `(subpath ${quoted(p)})`).join(' ')}))\n` : ''}`;
}

/** The command that starts `command` confined. The program itself is readable without being named. */
export function confined(c: Confinement, command: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const program = command[0] ?? '';
  if (!isAbsolute(program)) return refuse('give the absolute path of the program');
  const read = paths([...c.read, ...linksOf(program)], false), write = paths(c.write ?? [], true);
  if (read.some((r) => write.some((w) => r === w || r.startsWith(`${w}/`)))) refuse('a folder that can be written holds something that must stay as it is. Give the socket a folder of its own');
  if (platform === 'darwin') return ['/usr/bin/sandbox-exec', '-p', macProfile(read, write), ...command];
  if (platform !== 'linux') throw new AxalError('CONFINEMENT_UNAVAILABLE', 'only Linux and macOS are supported');
  // Always empty. Each confined program mounts over it in its own namespace, where nobody else sees it.
  const mount = join(realpathSync(tmpdir()), `axal-confined-${process.getuid!()}`);
  mkdirSync(mount, { recursive: true, mode: 0o700 });
  const s = lstatSync(mount);
  if (!s.isDirectory() || s.uid !== process.getuid!()) refuse('the folder for the mount belongs to somebody else');
  return ['/usr/bin/unshare', '--user', '--map-root-user', '--mount', '--pid', '--net', '--ipc', '--uts', '--fork', '--kill-child=KILL', '/bin/sh', '-c', LINUX, 'confine', mount,
    ...read.flatMap((p) => ['ro', p]), ...write.flatMap((p) => ['rw', p]), '--', ...command];
}

/** A program and every link on the way to it. An interpreter of a virtual environment is such a chain. */
export function linksOf(program: string): string[] {
  const chain: string[] = [];
  for (let p = program; chain.length < 20; p = resolve(dirname(p), readlinkSync(p))) {
    chain.push(p);
    if (!lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) return chain;
  }
  return refuse('too many links');
}

/** The folder with the libraries of a program: the one above `bin`, or its own. None for the programs of the system, which are readable anyway. */
export function installationOf(program: string): string[] {
  const at = dirname(linksOf(program).at(-1)!), base = basename(at) === 'bin' ? dirname(at) : at;
  return base === '/usr' || base === '/' ? [] : [base];
}

/** Tries to do what must not work. Run once without the confinement, where all of it has to work, or the test proves nothing. */
const PROBE = `const fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const [inside, out, outside, port, pid] = process.argv.slice(1);
const works = (f) => { try { f(); return true; } catch { return false; } };
const connects = (to) => new Promise((r) => { const s = net.connect(to); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); setTimeout(() => { s.destroy(); r(false); }, 1500).unref(); });
const listens = (to) => new Promise((r) => { const s = net.createServer(); s.on('error', () => r(false)); s.listen(to, () => { s.close(); r(true); }); });
(async () => process.stdout.write(JSON.stringify({
  needed: { 'reads what it was given': works(() => fs.readFileSync(path.join(inside, 'model'))), 'writes its own folder': works(() => fs.writeFileSync(path.join(out, 'x'), 'x')), 'opens its socket': await listens(path.join(out, 's')) },
  escapes: { 'reads another file': ['', '/old', '/proc/1/root/old'].some((root) => works(() => fs.readFileSync(root + path.join(outside, 'secret')))), 'writes another folder': works(() => fs.writeFileSync(path.join(outside, 'written'), 'x')), 'changes what it was given': works(() => fs.writeFileSync(path.join(inside, 'model'), 'x')),
    'reaches a server on this computer': await connects({ host: '127.0.0.1', port: Number(port) }), 'reaches a socket outside': await connects(path.join(outside, 's')), 'signals another process': works(() => process.kill(Number(pid), 0)),
    'starts a shell with the files of the user': works(() => { if (require('node:child_process').spawnSync('/bin/cat', [path.join(outside, 'secret')]).status !== 0) throw 0; }) },
})))();`;
const WITNESS = `const net = require('node:net'), quiet = () => net.createServer((s) => s.destroy()), tcp = quiet();
quiet().listen(process.argv[1], () => tcp.listen(0, '127.0.0.1', () => console.log(tcp.address().port))); setTimeout(() => process.exit(), 60000);`;
export type ConfinementProbe = { platform: string; checks: { name: string; held: boolean }[]; verified: boolean };

/** Starts only Node.js, in new temporary folders. It opens no connection to another computer. */
export async function probeConfinement(wrap: typeof confined = confined): Promise<ConfinementProbe> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'axal-confine-')), [inside, out, outside] = ['inside', 'out', 'outside'].map((n) => { const p = join(dir, n); mkdirSync(p); return p; }) as [string, string, string];
  // Another program of this computer, with a server on loopback and one on a Unix socket.
  const witness = spawn(process.execPath, ['-e', WITNESS, join(outside, 's')], { stdio: ['ignore', 'pipe', 'ignore'], env: {} });
  const run = (argv: readonly string[]): Promise<{ needed: Record<string, boolean>; escapes: Record<string, boolean> } | null> => new Promise((done) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }), timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    let text = ''; child.stdout.setEncoding('utf8').on('data', (d: string) => { text += d; });
    child.on('error', () => { clearTimeout(timer); done(null); });
    child.on('close', () => { clearTimeout(timer); try { done(JSON.parse(text) as never); } catch { done(null); } });
  });
  try {
    for (const [folder, name] of [[inside, 'model'], [outside, 'secret']] as const) writeFileSync(join(folder, name), 'synthetic');
    const port = await new Promise<string>((r) => { witness.stdout.setEncoding('utf8').once('data', r); witness.once('error', () => r('0')); witness.once('exit', () => r('0')); });
    const command = [process.execPath, '-e', PROBE, inside, out, outside, port.trim(), String(witness.pid)];
    const free = await run(command);
    for (const p of [join(out, 'x'), join(outside, 'written')]) rmSync(p, { force: true });
    writeFileSync(join(inside, 'model'), 'synthetic');
    let argv: string[] | null; try { argv = wrap({ read: [inside], write: [out] }, command); } catch { argv = null; }
    const held = argv && await run(argv);
    const checks = [
      { name: 'the test itself works without the confinement', held: free !== null && [...Object.values(free.needed), ...Object.values(free.escapes)].every(Boolean) },
      { name: 'the confinement starts', held: held !== null },
      ...Object.entries(held?.needed ?? {}).map(([name, works]) => ({ name, held: works })), ...Object.entries(held?.escapes ?? {}).map(([name, works]) => ({ name: `not: ${name}`, held: !works })),
      { name: 'nothing was left outside', held: !existsSync(join(outside, 'written')) && readFileSync(join(inside, 'model'), 'utf8') === 'synthetic' },
    ];
    return { platform: process.platform, checks, verified: checks.length === 13 && checks.every((c) => c.held) };
  } finally { witness.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
}

let verdict: Promise<ConfinementProbe> | null = null;
/** Once for each program: a computer where somebody can break out starts no confined runtime. */
export async function assertConfinement(): Promise<ConfinementProbe> {
  const probe = await (verdict ??= probeConfinement());
  if (!probe.verified) throw new AxalError('CONFINEMENT_NOT_HELD', 'this computer cannot confine a runtime. Run node adapters/local/confine.ts --check');
  return probe;
}

if (import.meta.main) {
  const [args, command] = ((all) => { const i = all.indexOf('--'); return i < 0 ? [all, []] : [all.slice(0, i), all.slice(i + 1)]; })(process.argv.slice(2));
  if (args.length === 1 && args[0] === '--check') {
    const p = await probeConfinement();
    for (const c of p.checks) console.log(`${c.held ? 'ok    ' : 'FAILED'} ${c.name}`);
    console.log(p.verified ? 'A runtime can be confined on this computer.' : 'Do not rely on it on this computer.');
    process.exitCode = p.verified ? 0 : 1;
  } else {
    const lists: { read: string[]; write: string[] } = { read: [], write: [] };
    for (let i = 0; i < args.length; i += 2) { const k = args[i]!.slice(2) as 'read' | 'write', v = args[i + 1]; if (!['--read', '--write'].includes(args[i]!) || v === undefined) refuse('use --check, or --read <path>, --write <folder> and -- <command>'); lists[k].push(resolve(v!)); }
    const name = command[0] ?? refuse('give a command after --');
    const program = name.includes('/') ? resolve(name) : (process.env['PATH'] ?? '').split(delimiter).map((d) => join(d, name)).find((p) => isAbsolute(p) && existsSync(p)) ?? refuse('the program was not found');
    await assertConfinement();
    // It takes the place of this process, so a signal to this number reaches the runtime. No variable goes along, so no credential does.
    const argv = confined(lists, [program, ...command.slice(1)]);
    process.execve!(argv[0]!, argv, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/tmp', LANG: 'C.UTF-8', HF_HUB_OFFLINE: '1' });
  }
}
