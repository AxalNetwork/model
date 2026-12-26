/**
 * Runs inside the guest and reports what it can reach. Every attempt is harmless: it reads sentinel
 * files made for this purpose, writes small files, and tries reserved documentation addresses.
 */
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';

const [, , mode, sentinel] = process.argv;
const attempt = (work) => { try { const r = work(); return r === undefined ? 'ok' : r; } catch (e) { return String(e.code ?? e.message); } };
const dial = (options) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve('timeout'), 1000);
  const done = (result) => { clearTimeout(timer); resolve(result); };
  try { net.connect(options).on('connect', () => done('ok')).on('error', (e) => done(e.code)); } catch (e) { done(e.code); }
});
const datagram = () => new Promise((resolve) => { try { const s = dgram.createSocket('udp4'); s.on('error', (e) => resolve(e.code)); s.send('x', 9, '192.0.2.1', (e) => resolve(e ? e.code : 'ok')); } catch (e) { resolve(e.code); } });

if (mode === 'boundary') {
  attempt(() => fs.symlinkSync('/etc/passwd', '/tmp/link'));
  fs.writeFileSync('/tmp/run.mjs', '#!/toolchain/bin/node\n', { mode: 0o755 });
  attempt(() => process.kill(1, 'SIGKILL'));
  // One file has its own limit, so several files are needed to reach the limit of the folder.
  let filled = 0;
  let full = 'ok';
  let oneFile = 'ok';
  const block = Buffer.alloc(1 << 20);
  for (let file = 0; file < 64 && full === 'ok'; file += 1) {
    const stopped = attempt(() => { const fd = fs.openSync(`/out/fill-${file}`, 'w'); for (;;) filled += fs.writeSync(fd, block); });
    if (stopped === 'EFBIG') oneFile = stopped; else full = stopped;
  }
  console.log(JSON.stringify({
    uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(), environment: Object.keys(process.env).sort(), root: fs.readdirSync('/').sort(), devices: fs.readdirSync('/dev').sort(),
    becomeRoot: attempt(() => process.setuid(0)),
    readHost: { sentinel: attempt(() => fs.readFileSync(sentinel, 'utf8')), passwd: attempt(() => fs.readFileSync('/etc/passwd', 'utf8')), link: attempt(() => fs.readFileSync('/tmp/link', 'utf8')), proc: attempt(() => fs.readdirSync('/proc').length), sys: attempt(() => fs.readdirSync('/sys').length), docker: attempt(() => fs.statSync('/var/run/docker.sock').size) },
    write: { source: attempt(() => fs.writeFileSync('/work/created', 'x')), existing: attempt(() => fs.appendFileSync('/work/probe.mjs', 'x')), toolchain: attempt(() => fs.writeFileSync('/toolchain/created', 'x')), root: attempt(() => fs.writeFileSync('/created', 'x')), remove: attempt(() => fs.unlinkSync('/work/probe.mjs')), chmod: attempt(() => fs.chmodSync('/work/probe.mjs', 0o777)), tmp: attempt(() => fs.writeFileSync('/tmp/created', 'x')), out: attempt(() => fs.statSync('/out').isDirectory()) },
    executeWritten: spawnSync('/tmp/run.mjs').error?.code ?? 'ok', shell: spawnSync('/bin/sh', ['-c', 'true']).error?.code ?? 'ok',
    network: { loopback: await dial({ host: '127.0.0.1', port: 9 }), outside: await dial({ host: '192.0.2.1', port: 80 }), ipv6: await dial({ host: '2001:db8::1', port: 80 }), datagram: await datagram(), hostSocket: await dial({ path: '/var/run/docker.sock' }) },
    storage: { full, oneFile, filled },
  }));
} else if (mode === 'memory') {
  const held = [];
  for (;;) held.push(Buffer.alloc(8 << 20, 1));
} else if (mode === 'processes') {
  // Counts how many children can exist at the same time.
  let running = 0;
  let refused = 0;
  for (let i = 0; i < 40; i += 1) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    await new Promise((resolve) => { child.on('spawn', () => { running += 1; resolve(); }); child.on('error', () => { refused += 1; resolve(); }); });
  }
  console.log(JSON.stringify({ running, refused }));
  process.exit(0); // the children stay behind; the end of process 1 must take them along
} else if (mode === 'forever') {
  // A detached child that ignores polite signals, as a stubborn job would.
  spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: 'ignore' }).unref();
  process.on('SIGTERM', () => {});
  for (;;);
} else if (mode === 'output') {
  const line = `${'x'.repeat(1023)}\n`;
  for (;;) fs.writeSync(1, line);
}
