/**
 * Whole MCP servers in processes of their own, with one task, one account and one set of state files. They read pages,
 * try again after faults, check the credential, get killed and start again. The provider's own log is what counts.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ManualClock, toUtc } from '../contracts.ts';
import type { RatePolicy } from '../security/policy.ts';
import { RequestQuota } from '../security/quota.ts';

const root = new URL('../../../', import.meta.url).pathname;
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
/** Servers that still run, so that a failed test leaves none. */
const open = new Map<ChildProcess, Promise<void>>();
type Answer = { code: string; next: string | null };
/** One server and its client. After a kill, `ask` says so. */
function start(folder: string, name: string, limits: readonly number[], policy: Partial<RatePolicy> = {}) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', './test/support/offline.ts', 'packages/cloudflare-connector/testing/shared-worker.ts', folder, name, String(limits[0]), String(limits[1]), String(limits[2] ?? 600), JSON.stringify(policy)], { cwd: root });
  const waiting = new Map<number, (a: Answer) => void>();
  let left = '', id = 0, errors = '';
  const over = new Promise<void>((resolve) => { child.on('close', () => { for (const done of waiting.values()) done({ code: 'ENDED', next: null }); resolve(); }); });
  child.stdin.on('error', () => {});
  // The server says how its credential check went once it is up.
  const ready = new Promise<void>((resolve) => { child.stderr.on('data', (d) => { errors += String(d); if (errors.includes('\n')) resolve(); }); void over.then(resolve); });
  child.stdout.on('data', (d) => {
    const parts = (left + String(d)).split('\n'); left = parts.pop() ?? '';
    for (const p of parts) {
      const m = JSON.parse(p) as { id: number; error?: { message: string }; result?: { isError: boolean; content: { text: string }[]; structuredContent?: { nextCursor: string | null } } };
      const code = m.error ? m.error.message : m.result?.isError ? (JSON.parse(String(m.result.content[0]?.text)) as { code: string }).code : 'OK';
      waiting.get(m.id)?.({ code, next: m.result?.structuredContent?.nextCursor ?? null }); waiting.delete(m.id);
    }
  });
  const ask = (cursor: string | null): Promise<Answer> => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve({ code: 'ENDED', next: null }); return; }
    id += 1; waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'cloudflare_workers_versions_list', arguments: { target: 'main', worker: 'api', pageSize: 5, ...(cursor ? { cursor } : {}) }, _meta: META } })}\n`);
  });
  /** Follows pages, and begins again after an error, until it has asked `times` or the budget is clearly used up. */
  const work = async (times: number): Promise<string[]> => { const codes: string[] = []; for (let cursor: string | null = null; codes.length < times && codes.at(-1) !== 'ENDED' && codes.slice(-3).filter((c) => c === 'BUDGET_EXHAUSTED').length < 3;) { const a: Answer = await ask(cursor); codes.push(a.code); cursor = a.next; } return codes; };
  open.set(child, over); void over.then(() => open.delete(child));
  return { work, ready, kill: () => { child.kill('SIGKILL'); return over; }, end: () => { child.stdin.end(); return over; }, errors: () => errors, peakRssKiB: () => Number(/^peak-rss-kib=(\d+)$/m.exec(errors)?.[1]) };
}
const from = (folder: string, name: string): number => (existsSync(join(folder, 'provider.log')) ? readFileSync(join(folder, 'provider.log'), 'utf8').split('\n').filter((l) => l.endsWith(` ${name}`)).length : 0);
const logged = (folder: string, kind: string): number => (existsSync(join(folder, 'provider.log')) ? readFileSync(join(folder, 'provider.log'), 'utf8').split('\n').filter((l) => l.startsWith(`${kind} `)).length : 0);
async function inFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'connector-shared-'));
  try { await run(folder); } finally {
    await Promise.all([...open].map(([child, ended]) => { child.kill('SIGKILL'); return ended; }));
    rmSync(folder, { recursive: true, force: true });
  }
}

test('servers that read, repeat, are killed and start again never send more than one limit allows', () => inFolder(async (folder) => {
  const READS = 60, CHECKS = 5, limits = [READS, CHECKS];
  const first = ['a', 'b', 'c'].map((n) => start(folder, n, limits));
  // One that is killed while it starts can lose its check in the same way as a read, so all are up first.
  await Promise.all(first.map((s) => s.ready));
  const running = first.map((s) => s.work(100));
  const startDeadline = performance.now() + 15_000;
  while (logged(folder, 'read') < 15 && performance.now() < startDeadline) await new Promise((r) => setTimeout(r, 2));
  assert.ok(logged(folder, 'read') >= 15, first.map((s) => s.errors()).join(' '));
  // Two die in the middle of their work, and others take their place.
  await Promise.all([first[0]!.kill(), first[1]!.kill()]);
  const second = ['d', 'e'].map((n) => start(folder, n, limits));
  const codes = [...await Promise.all([...running, ...second.map((s) => s.work(100))])];
  assert.ok(codes[0]?.at(-1) === 'ENDED' && codes[1]?.at(-1) === 'ENDED');
  assert.ok(codes.flat().filter((c) => c === 'OK').length >= 15);
  for (const c of codes.slice(2)) assert.equal(c.at(-1), 'BUDGET_EXHAUSTED', c.slice(-3).join());
  // A place that a killed server took may have been used or not. It stays taken, so the sum can only be smaller.
  const reads = logged(folder, 'read');
  assert.ok(reads <= READS && reads >= READS - 2, `${reads} reads`);
  assert.equal(logged(folder, 'check'), 5);
  // The checks are used up, so one more start gets no credential, sends nothing and offers nothing.
  const late = start(folder, 'f', limits);
  assert.deepEqual([...new Set(await late.work(3))], ['Unknown tool']);
  assert.match(late.errors(), /^CREDENTIAL_UNAVAILABLE$/m);
  await Promise.all([first[2], ...second, late].map((s) => s!.end()));
  assert.deepEqual([logged(folder, 'read'), logged(folder, 'check')], [reads, 5]);
  const quota = new RequestQuota(join(folder, 'quota.db'), new ManualClock(toUtc(Date.now()))), report = quota.report(); quota.dispose();
  assert.deepEqual(report.map((q) => [q.binding === 'one-task' ? 'reads' : 'checks', q.remaining]).sort(), [['checks', 0], ['reads', 0]]);
}));

test('servers share the rate of one window: checks, pages and attempts together', { timeout: 60_000 }, (t) => inFolder(async (folder) => {
  const started = performance.now();
  const limits = [1000, 100, 20], servers = ['a', 'b', 'c', 'd'].map((n) => start(folder, n, limits));
  const codes = (await Promise.all(servers.map((s) => s.work(30)))).flat();
  const all = logged(folder, 'read') + logged(folder, 'check');
  assert.equal(all, 20, `${all} requests in one window`);
  assert.ok(codes.includes('OK') && codes.includes('RATE_LIMITED'));
  // A server that starts now finds the window full.
  const late = start(folder, 'e', limits), found = await late.work(2);
  assert.ok(!found.includes('OK'), found.join());
  assert.equal(logged(folder, 'read') + logged(folder, 'check'), 20);
  const elapsedMs = performance.now() - started;
  await Promise.all([...servers, late].map((s) => s.end()));
  const peakRssKiB = Math.max(...servers.map((s) => s.peakRssKiB()));
  assert.ok(Number.isFinite(peakRssKiB) && peakRssKiB > 0);
  t.diagnostic(JSON.stringify({
    cap: limits[2],
    providerRequests: all,
    logicalCalls: codes.length,
    providerReads: logged(folder, 'read'),
    credentialChecks: logged(folder, 'check'),
    elapsedMs: Math.round(elapsedMs),
    admittedRequestsPerSecond: Number((all * 1000 / elapsedMs).toFixed(2)),
    providerRequestsPerLogicalCall: Number((all / codes.length).toFixed(3)),
    maxWorkerPeakRssKiB: peakRssKiB,
  }));
}));

test('a server with another policy does not start, and sends nothing, whichever number it would like', () => inFolder(async (folder) => {
  const limits = [1000, 100, 12], first = start(folder, 'a', limits);
  await first.ready;
  const others: [string, Partial<RatePolicy>, RegExp][] = [
    ['more', { requestsPerWindow: 600 }, /RATE_POLICY_CONFLICT/], ['fewer', { requestsPerWindow: 3, requestsPerOperation: 3 }, /RATE_POLICY_CONFLICT/], ['window', { windowMs: 600_000 }, /RATE_POLICY_CONFLICT/], ['newer', { revision: 2, requestsPerWindow: 600 }, /RATE_POLICY_CONFLICT/],
    ['short', { windowMs: 1000 }, /RATE_POLICY_INVALID/], ['above', { requestsPerWindow: 1201 }, /RATE_POLICY_INVALID/],
  ];
  const wrong = others.map(([name, policy, want]) => ({ name, want, server: start(folder, name, limits, policy) }));
  for (const { name, want, server } of wrong) {
    assert.deepEqual(await server.work(3), ['ENDED'], name);
    await server.end();
    assert.match(server.errors(), want, name);
    assert.ok(!/[0-9a-f]{32}|synthetic-credential/.test(server.errors()), name);
    assert.equal(from(folder, name), 0, name);
  }
  // The first one was never disturbed, and has exactly its own limit.
  assert.ok((await first.work(20)).includes('RATE_LIMITED'));
  assert.equal(logged(folder, 'read') + logged(folder, 'check'), 12);
  await first.end();
}));

test('six servers that start at one moment with two policies agree on one, and only its servers send', () => inFolder(async (folder) => {
  const small = [1000, 100, 7], large = [1000, 100, 30];
  const servers = ['s1', 'l1', 's2', 'l2', 's3', 'l3'].map((name) => ({ name, server: start(folder, name, name.startsWith('s') ? small : large) }));
  await Promise.all(servers.map((s) => s.server.work(20)));
  const sizes = new Set(servers.filter((s) => from(folder, s.name) > 0).map((s) => s.name[0]));
  assert.equal(sizes.size, 1, [...sizes].join());
  assert.equal(logged(folder, 'read') + logged(folder, 'check'), sizes.has('s') ? 7 : 30);
  await Promise.all(servers.map((s) => s.server.end()));
}));

test('a storm of restarts, each killed at another moment, stays inside one window', () => inFolder(async (folder) => {
  const limits = [1000, 1000, 25];
  let n = 0;
  const lane = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      const s = start(folder, `r${n += 1}`, limits), work = s.work(50);
      // Some die before they are up, some in the middle of their reads.
      if (i % 3 > 0) await s.ready;
      await new Promise((r) => setTimeout(r, i * 7));
      await s.kill(); await work;
    }
  };
  await Promise.all([lane(), lane(), lane()]);
  const last = start(folder, 'last', limits);
  await last.work(40);
  const all = logged(folder, 'read') + logged(folder, 'check');
  // A place that a killed server took before it sent stays taken.
  assert.ok(all <= 25 && all >= 10, `${all} requests`);
  assert.ok((await last.work(2)).every((c) => c === 'RATE_LIMITED' || c === 'Unknown tool'));
  assert.equal(logged(folder, 'read') + logged(folder, 'check'), all);
  await last.end();
}));
