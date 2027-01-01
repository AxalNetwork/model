/** Guide rehearsal only. Both roles are simulated and both journals must remain ineligible for human signoff. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ManualClock } from '#shared';
import { DOCUMENTED_STEPS } from '../rehearsal/documented-steps.ts';
import { EXERCISES, type EvidenceFile } from '../rehearsal/kit.ts';
import { main } from '../rehearsal/run.ts';
import { EMPTY } from '../rehearsal/pair.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const env = { PATH: process.env['PATH'] ?? '' };
const run = (program: string, args: string[], input?: string): string => execFileSync(program, args, { cwd: ROOT, env, input, encoding: 'utf8', timeout: 30_000 });

function coldRead(role: 'A' | 'B'): number {
  const began = performance.now();
  if (role === 'A') {
    assert.match(run('python3', ['packages/cloudflare-connector/examples/stdio_client.py']), /Workers: api, web/);
  } else {
    const request = (id: number, method: string, params: object) => ({ jsonrpc: '2.0', id, method, params });
    const messages = [request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'scope-review-simulation', version: '1' } }),
      { jsonrpc: '2.0', method: 'notifications/initialized' }, request(2, 'tools/call', { name: 'cloudflare_workers_list', arguments: { target: 'main' } })];
    const input = messages.map(m => JSON.stringify(m)).join('\n') + '\n';
    const output = run(process.execPath, ['--no-warnings', '--import', './test/support/offline.ts', 'packages/cloudflare-connector/mcp/demo.ts', '--project', 'project-a'], input);
    const reply = output.trim().split('\n').map(line => JSON.parse(line) as { id: number; result?: { structuredContent?: { items: { name: string }[] } } }).find(x => x.id === 2);
    assert.deepEqual(reply?.result?.structuredContent?.items.map(x => x.name), ['api', 'web']);
  }
  return Math.round(performance.now() - began);
}

async function rehearse(folder: string, role: 'A' | 'B', commit: string) {
  const coldReadMs = coldRead(role), dir = join(folder, role);
  const clock = new ManualClock(role === 'A' ? '2026-12-28T09:00:00.000Z' : '2026-12-28T11:00:00.000Z');
  const command = (...words: string[]) => main([...words, '--dir', dir], clock);
  assert.equal((await command('start', '--as', role === 'A' ? 'automation' : 'model')).code, 0);
  let digest = '';
  for (const x of EXERCISES) {
    assert.equal((await command('next')).code, 0);
    if (role === 'B') { clock.advance(7000); await command('do', 'help'); }
    for (const step of DOCUMENTED_STEPS[x.id]!) {
      clock.advance(role === 'A' ? 10000 : 13000);
      const answer = await command('do', ...step.replace('<digest>', digest).split(' '));
      digest = /sha256:[0-9a-f]{64}/.exec(answer.text)?.[0] ?? digest;
    }
  }
  const evidence = await command('evidence');
  assert.equal(evidence.code, 0);
  const path = join(dir, 'evidence.json'), value = JSON.parse(evidence.text) as EvidenceFile;
  assert.ok(value.receipt.passed);
  writeFileSync(path, evidence.text, { mode: 0o600, flag: 'wx' });
  assert.equal((await main(['check', '--file', path], clock)).code, 0);
  // Facts unavailable in a simulation stay blank. No simulated witness or person can approve it.
  writeFileSync(join(dir, 'statement.json'), JSON.stringify({ ...EMPTY, operator: role, commit, isAPerson: false, offline: true }), { mode: 0o600, flag: 'wx' });
  return { role, mode: value.journal.operator, client: role === 'A' ? 'python-stdio-script' : 'simulated-json-rpc', coldReadMs,
    exercises: value.receipt.exercises.length, passed: value.receipt.exercises.filter(x => x.passed).length,
    report: value.receipt.resultDigest, evidence: value.digest, unqualified: value.receipt.notCountedBecause };
}

if (import.meta.main) {
  const [out, ...rest] = process.argv.slice(2);
  if (!out || rest.length) throw new Error('usage: rehearse-operators.ts <new directory>');
  const folder = resolve(out), commit = run('git', ['rev-parse', 'HEAD']).trim();
  mkdirSync(folder, { mode: 0o700 });
  const a = await rehearse(folder, 'A', commit), b = await rehearse(folder, 'B', commit);
  const pair = await main(['pair', '--dir', join(folder, 'A'), '--with', join(folder, 'B')]);
  const report = JSON.parse(pair.text) as { verdict: string; missing: string[] };
  assert.equal(pair.code, 1);
  assert.equal(report.verdict, 'incomplete');
  assert.ok(report.missing.includes('A:NOT_CONFIRMED_AS_A_PERSON') && report.missing.includes('B:NOT_CONFIRMED_AS_A_PERSON'));
  console.log(JSON.stringify({ commit, simulated: true, operators: [a, b], pair: report.verdict, remaining: report.missing }, null, 2));
}
