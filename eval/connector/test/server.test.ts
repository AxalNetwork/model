import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ServerLog } from '../index.ts';

test('the server for outside clients writes one new log for each case, and prints no label', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-client-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const log = join(dir, 'log.json'); const flags = ['--disable-warning=ExperimentalWarning'];
  const file = (n: string): string => new URL(`../${n}`, import.meta.url).pathname;
  const args = [...flags, file('server.ts'), '--case', 'tool-kv-list-live', '--grant', 'reduced', '--log', log];
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  const exit = new Promise((resolve) => { child.once('exit', resolve); });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  const send = (o: object): void => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`); };
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
  send({ id: 2, method: 'tools/call', params: { name: 'cloudflare_kv_list', arguments: { target: 'shop-live' } } });
  while (!out.includes('"id":2')) await new Promise((r) => { setTimeout(r, 20); });
  const early = JSON.parse(readFileSync(log, 'utf8')) as ServerLog;
  assert.deepEqual(early.calls, [{ tool: 'cloudflare_kv_list', arguments: { target: 'shop-live' }, code: null }], 'saved before the answer left');
  child.stdin.end(); assert.equal(await exit, 0);
  assert.equal(statSync(log).mode & 0o777, 0o600);
  const [again, printed, wrong] = [args, [...flags, file('run.ts'), '--print', 'config-cpu-staging'], [...flags, file('run.ts')]].map((a) => spawnSync(process.execPath, a, { encoding: 'utf8', input: '' }));
  assert.notEqual(again!.status, 0, 'an old log is not overwritten');
  assert.deepEqual([Object.keys(JSON.parse(printed!.stdout) as object), /200|workers_settings/.test(printed!.stdout), wrong!.status], [['system', 'prompt'], false, 2]);
});
