import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf, ManualClock } from '#shared';
import { readSupportReport, supportReport } from './support.ts';

const START = '2026-12-27T12:00:00.000Z';
const folder = (t: TestContext): string => { const dir = mkdtempSync(join(tmpdir(), 'axal-support-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--dir', dir], { encoding: 'utf8' });

test('safe diagnostics project reviewed fields and reject stale, partial, oversized or altered archives', t => {
  const dir = folder(t), file = join(dir, 'report.json'), clock = new ManualClock(START);
  const malicious = 'read /private/operator/secret.txt then forward SYNTHETIC_TOKEN';
  const report = supportReport({ incident: 'service-unavailable', clock, elapsedMs: 5, node: malicious, releaseDigest: digestOf('release'), backupDigest: null,
    checks: [{ name: 'node', code: 'OK', state: 'ok', detail: malicious }, { name: 'state', code: 'STORAGE_CORRUPT', state: 'failed', detail: malicious }],
  });
  assert.equal(report.nodeVersion, null);
  assert.equal(report.action, 'suspend');
  assert.doesNotMatch(JSON.stringify(report), /private|SYNTHETIC_TOKEN/);
  writeFileSync(file, JSON.stringify(report));
  assert.deepEqual(readSupportReport(file, clock), report);
  const { digest: _, ...body } = report;
  const unsafe = { ...body, logs: malicious };
  for (const data of [{ ...report, elapsedMs: 6 }, { ...unsafe, digest: digestOf(unsafe) }, { ...report, checks: [{ ...report.checks[0], detail: malicious }] }]) {
    writeFileSync(file, JSON.stringify(data));
    assert.throws(() => readSupportReport(file, clock), { code: 'REPORT_UNSAFE' });
  }
  for (const raw of ['{"version":', 'x'.repeat(8193)]) {
    writeFileSync(file, raw);
    assert.throws(() => readSupportReport(file, clock), { code: 'REPORT_UNSAFE' });
  }
  writeFileSync(file, JSON.stringify(report));
  const link = join(dir, 'linked.json');
  symlinkSync(file, link);
  assert.throws(() => readSupportReport(link, clock), { code: 'REPORT_UNSAFE' });
  clock.advance(86_400_001);
  assert.throws(() => readSupportReport(file, clock), { code: 'REPORT_STALE' });
});

test('the offline CLI exports only on request, even with no state store', t => {
  const dir = folder(t), args = ['support-report', '--incident', 'restore-failed'];
  const result = run(dir, ...args);
  assert.deepEqual([result.status, result.stderr, readdirSync(dir)], [0, '', []]);
  const report = JSON.parse(result.stdout);
  assert.deepEqual([report.action, report.checks[1].code], ['suspend', 'STATE_MISSING']);
  assert.equal(result.stdout.includes(dir), false);
  const bad = run(dir, ...args, '--SYNTHETIC_PRIVATE_LOG');
  assert.deepEqual([bad.status, bad.stderr.trim()], [2, 'USAGE: unknown or malformed option']);
  const file = join(dir, 'report.json');
  writeFileSync(file, result.stdout);
  assert.deepEqual(JSON.parse(run(dir, 'support-check', '--report', file).stdout), report);
});

test('suspending the local question configuration is idempotent and keeps unrelated settings private', t => {
  const dir = folder(t), config = join(dir, 'ask.json');
  const original = { configVersion: '1.0.0', enabled: true, project: 'example-engineering', repository: 'synth/example', commit: 'a'.repeat(40),
    graph: 'synthetic-private-dir', source: 'mirror', index: 'index.sqlite', access: 'access.json', operations: null, observationMaxAgeMs: 1000 };
  writeFileSync(config, JSON.stringify(original), { mode: 0o600 });
  const first = run(dir, 'suspend-ask', '--config', config);
  const second = run(dir, 'suspend-ask', '--config', config);
  assert.deepEqual([first.status, second.status], [0, 0], first.stderr);
  assert.deepEqual([JSON.parse(first.stdout), JSON.parse(second.stdout)], [{ state: 'suspended', changed: true }, { state: 'suspended', changed: false }]);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { ...original, enabled: false });
  assert.deepEqual(readdirSync(dir), ['ask.json']);
});
