/** Offline binary-to-binary exercise. One isolated consumer per version, with the same synthetic host state. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { digestOf, sha256, toUtc } from '../contracts.ts';
import { installConsumer, packConsumerDependencies } from './consumer.ts';
import { describe, pack } from './pack.ts';

const ROOT = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
export const PREDECESSOR = 'd4a734066387e557919e7d06918dea1b01734478';
const WORKER = new URL('../examples/installed-transition.mjs', import.meta.url);
const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
type Counts = { reads: number; checks: number; writes: number; retries: number };
type Limits = { answered: number; unknown: number; open: number; notSent: number; remaining: number };
type Result = { outcome: string; version: string; counts: Counts; waitSeconds?: number; reconciled?: number; credentialChecksDuringCall?: number; expiredBeforeCall?: boolean;
  previousWithdrawal?: boolean; laterWithdrawal?: boolean; revision?: number; rate?: { windowMs: number; waitMs: number; sent: number; checks: number }[]; limits?: Record<string, { task: Limits; checks: Limits }> };
const read = (file: string): Buffer => existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
const quiet = { reads: 0, checks: 0, writes: 0, retries: 0 };
const largest = (rows: number[]): number => Math.max(0, ...rows);
const parseLedger = <T>(file: string): T[] => String(read(file)).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);

export function rehearseInstalled(legacy: string, work: string) {
  const started = performance.now(), oldPin = git(legacy, 'rev-parse', 'HEAD'), currentPin = git(ROOT, 'rev-parse', 'HEAD');
  if (oldPin !== PREDECESSOR || git(legacy, 'status', '--porcelain') || git(ROOT, 'status', '--porcelain')) {
    throw new Error('use the pinned predecessor and clean tracked candidate sources');
  }
  mkdirSync(work, { mode: 0o700 });
  const now = pack(join(work, 'candidate-build'));
  const oldBuild = join(work, 'predecessor-build');
  execFileSync(process.execPath, ['--no-warnings', join(legacy, 'packages/cloudflare-connector/tools/pack.ts'), oldBuild], { cwd: legacy, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 });
  const oldFolder = join(oldBuild, 'tarballs');
  const old = readdirSync(oldFolder).filter(name => name.endsWith('.tgz')).sort().map(name => describe(join(oldFolder, name)));
  assert.deepEqual(old.map(p => [p.name, p.version]), [['@axalnetwork/cloudflare-connector', '3.1.0'], ['@axalnetwork/engineering-contracts', '1.0.0']]);
  assert.deepEqual(now.map(p => [p.name, p.version]), [['@axalnetwork/engineering-contracts', '1.0.0'], ['@axalnetwork/cloudflare-connector', '4.0.0']]);
  const dependencies = packConsumerDependencies(join(work, 'dependencies'), legacy);
  const predecessor = installConsumer(join(work, 'previous'), [...old, ...dependencies], 'papertrail-before');
  const candidate = installConsumer(join(work, 'next'), [...now, ...dependencies], 'papertrail-after');
  for (const { app } of [predecessor, candidate]) copyFileSync(WORKER, join(app, 'transition.mjs'));
  const folder = join(work, 'state');
  mkdirSync(folder, { mode: 0o700 });
  const state = join(folder, 'rate.db'), audit = join(folder, 'audit.jsonl'), provider = join(folder, 'provider.jsonl');
  const first = Date.parse('2026-12-28T08:00:00.000Z');
  const steps: { scenario: string; at: number; version: string; outcome: string; counts?: Counts }[] = [];
  const step = (app: string, at: number, scenario: string, expected: string, status = 0): Result => {
    const child = spawnSync(process.execPath, ['--no-warnings', 'transition.mjs', folder, toUtc(at), scenario], { cwd: app, env: { PATH: '' }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(child.status, status, `${scenario}: ${child.error?.message ?? child.stderr}`);
    if (status === 91) { steps.push({ scenario, at, version: '4.0.0', outcome: expected }); return {} as Result; }
    assert.equal(child.stderr, '');
    const result = JSON.parse(child.stdout) as Result;
    assert.equal(result.outcome, expected, scenario);
    assert.equal(result.counts.writes, 0);
    steps.push({ scenario, at, version: result.version, outcome: result.outcome, counts: result.counts });
    return result;
  };
  step(predecessor.app, first, 'warm', 'OK');
  step(predecessor.app, first, 'second', 'OK');
  const pausedOld = step(predecessor.app, first, 'pause-old', 'RATE_LIMITED');
  assert.equal(pausedOld.limits?.orchard?.task.remaining, 2);
  const backup = join(work, 'predecessor-rate.db');
  const prefix = read(audit), backupBytes = read(state);
  writeFileSync(backup, backupBytes, { mode: 0o600, flag: 'wx' });
  const busy = step(candidate.app, first + 300_000, 'inspect', 'STATE_IN_USE', 2);
  assert.equal(busy.waitSeconds, 420);
  assert.deepEqual(busy.counts, quiet);
  assert.deepEqual(read(state), backupBytes, 'busy startup must preserve the predecessor image');
  const forward = first + 720_000;
  const migrated = step(candidate.app, forward, 'inspect', 'INSPECTED');
  assert.equal(migrated.previousWithdrawal, true);
  assert.equal(migrated.revision, 2);
  assert.deepEqual(migrated.limits, pausedOld.limits, 'migration must not adjust the persistent request budget');
  assert.deepEqual(step(predecessor.app, forward, 'inspect', 'STATE_UNAVAILABLE', 2).counts, quiet);
  assert.deepEqual(step(candidate.app, forward, 'wrong-policy', 'RATE_POLICY_CONFLICT', 2).counts, quiet);
  assert.deepEqual(step(candidate.app, forward, 'inspect', 'INSPECTED').limits, migrated.limits);
  assert.deepEqual(step(candidate.app, forward, 'retry', 'OK').counts, { reads: 2, checks: 1, writes: 0, retries: 1 });
  const exhausted = step(candidate.app, forward, 'expired-budget', 'BUDGET_EXHAUSTED');
  assert.equal(exhausted.expiredBeforeCall, true);
  assert.equal(exhausted.credentialChecksDuringCall, 0);
  assert.deepEqual(exhausted.counts, { ...quiet, checks: 1 });
  assert.deepEqual(step(candidate.app, forward, 'retry-cancel', 'CANCELLED').counts, { reads: 1, checks: 1, writes: 0, retries: 1 });
  const beforeCrash = read(provider).length;
  step(candidate.app, forward, 'interrupt', 'PROCESS_ENDED_AFTER_SEND', 91);
  assert.ok(read(provider).length > beforeCrash, 'the mock provider saw the interrupted call');
  const open = step(candidate.app, forward + 60_000, 'inspect', 'INSPECTED');
  assert.equal(open.limits?.meadow?.task.open, 1);
  const recovery = step(candidate.app, forward + 60_000, 'recover', 'INSPECTED');
  assert.equal(recovery.reconciled, 1);
  assert.equal(recovery.limits?.meadow?.task.unknown, 1);
  assert.equal(step(candidate.app, forward + 60_000, 'recover', 'INSPECTED').reconciled, 0);
  assert.equal(step(candidate.app, forward + 60_000, 'cancelled', 'CANCELLED').counts.reads, 0);
  const retiredAt = forward + 60_000;
  const paused = step(candidate.app, retiredAt, 'pause-new', 'RATE_LIMITED');
  const retired = step(candidate.app, retiredAt, 'post-copy-withdrawal', 'WITHDRAWN');
  assert.equal(retired.laterWithdrawal, true);
  assert.equal(retired.revision, 3);
  const receiptRows = parseLedger<{ at: number; alias: string; kind: string }>(provider);
  assert.deepEqual(['orchard', 'meadow'].map(alias => ['read', 'check'].map(kind => receiptRows.filter(r => r.alias === alias && r.kind === kind).length)), [[4, 4], [4, 5]]);
  const rollbackAt = largest([retiredAt + (paused.rate?.[0]?.waitMs ?? 0), ...receiptRows.map(r => r.at + largest([300_000, paused.rate?.[0]?.windowMs ?? 0]))]);
  const ledger = join(folder, 'withdrawals.json'), pinned = sha256(read(ledger)), stateBeforeRestore = sha256(read(state));
  const stop = (at: number, log: Buffer): string => at < rollbackAt ? 'WAIT_FOR_LONGEST_PAUSE' : !log.length || sha256(log) !== pinned ? 'STOP_WITHOUT_VERIFIED_WITHDRAWALS' : 'REPLAY_REQUIRED';
  assert.equal(rollbackAt - retiredAt, 900_000);
  assert.equal(stop(retiredAt + 600_000, read(ledger)), 'WAIT_FOR_LONGEST_PAUSE');
  assert.equal(stop(rollbackAt, Buffer.alloc(0)), 'STOP_WITHOUT_VERIFIED_WITHDRAWALS');
  assert.equal(stop(rollbackAt, Buffer.from('{}')), 'STOP_WITHOUT_VERIFIED_WITHDRAWALS');
  assert.equal(sha256(read(state)), stateBeforeRestore, 'a refusal must not restore an older image');
  assert.equal(stop(rollbackAt, read(ledger)), 'REPLAY_REQUIRED');
  for (const sidecar of ['-wal', '-shm', '-journal']) assert.ok(!existsSync(`${state}${sidecar}`), 'stop all processes and checkpoint first');
  const restarting = performance.now();
  renameSync(state, join(work, 'retired-rate.db'));
  copyFileSync(backup, state);
  const replay = step(predecessor.app, rollbackAt, 'replay-withdrawal', 'REPLAYED');
  assert.equal(replay.previousWithdrawal, true);
  assert.equal(replay.laterWithdrawal, true);
  assert.equal(replay.revision, 3);
  assert.deepEqual(replay.limits, retired.limits, 'rollback must preserve quota state, including the unknown attempt');
  assert.deepEqual(step(predecessor.app, rollbackAt, 'stopped-token', 'MANIFEST_INVALID').counts, quiet);
  assert.deepEqual(step(predecessor.app, rollbackAt, 'stopped-grant', 'AUTHORITY_ENDED').counts, quiet);
  assert.deepEqual(step(predecessor.app, rollbackAt, 'inspect', 'INSPECTED').limits, retired.limits);
  assert.deepEqual(parseLedger(provider), receiptRows, 'neither the interrupted send nor revoked authority returned');
  assert.deepEqual(step(predecessor.app, rollbackAt, 'new-grant', 'OK').counts, { reads: 1, checks: 1, writes: 0, retries: 0 });
  const restartMs = Math.round(performance.now() - restarting);
  assert.deepEqual(step(predecessor.app, rollbackAt, 'inspect', 'INSPECTED').limits?.orchard?.task, retired.limits?.orchard?.task, 'a new authorized task must not reset the retired task');
  const finalAudit = read(audit);
  assert.ok(finalAudit.length > prefix.length && finalAudit.subarray(0, prefix.length).equals(prefix));
  assert.ok(!/synthetic-package-test-|[a-f0-9]{32}(?![a-f0-9])/.test(String(finalAudit).replace(/sha256:[a-f0-9]{64}/g, 'digest')));
  const body = { schemaVersion: 'axal.connector.installed-rehearsal/1', status: 'SIMULATED', currentPin, oldPin,
    installation: { predecessor: predecessor.receipt, candidate: candidate.receipt },
    forwardWaitMs: forward - first, rollbackWaitMs: rollbackAt - retiredAt, busyWaitSeconds: busy.waitSeconds, missingOrEditedWithdrawal: 'STOP_WITHOUT_VERIFIED_WITHDRAWALS',
    audit: { preUpgrade: sha256(prefix), final: sha256(finalAudit), prefixPreserved: true }, withdrawals: { predecessor: true, postCopy: true, manifestRevision: replay.revision },
    providerBeforeNewGrant: { orchard: { reads: 4, checks: 4 }, meadow: { reads: 4, checks: 5 }, writes: 0 }, quota: replay.limits, steps, restartMs,
    elapsedMs: Math.round(performance.now() - started), realQualification: 'NOT_RUN',
  };
  return { ...body, digest: digestOf(body) };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { legacy: { type: 'string' }, work: { type: 'string' } } });
  const dir = values.work && resolve(values.work);
  const outside = dir && relative(ROOT, join(realpathSync(resolve(dir, '..')), relative(resolve(dir, '..'), dir)));
  if (!values.legacy || !dir || !outside || (!outside.startsWith('../') && !isAbsolute(outside)) || existsSync(dir)) {
    console.error('usage: rehearse-install.ts --legacy <clean pinned 3.1 checkout> --work <new directory outside the repository>');
    process.exitCode = 2;
  } else console.log(JSON.stringify(rehearseInstalled(resolve(values.legacy), dir), null, 2));
}
