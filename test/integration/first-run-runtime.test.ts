import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '#shared';
import type { RunConfig } from '../../bench/models/run.ts';
import { LlamaCppAdapter, MlxAdapter } from '../../adapters/local/index.ts';
import { localRuntime } from '../../src/operations/first-run/index.ts';
import { SHA } from '../../eval/specialty/test/candidate.support.ts';
import { ARTIFACT, FirstRunWorld, RIGHTS_ID, TIER } from './first-run-world.ts';

const GiB = 1024 ** 3, code = (c: string) => (e: unknown): boolean => { assert.equal((e as { code?: string }).code, c, String((e as Error).message)); return true; };
/** The settings that the preparation of S06 makes, with files that are said to be right. */
async function config(f: FirstRunWorld): Promise<RunConfig> {
  const { config: c } = await f.runtime.check(f.settings['request'] as never, new AbortController().signal);
  return { ...c!, approval: { ...c!.approval, notBefore: f.w.now(), artifacts: c!.approval.artifacts.map((a) => ({ ...a, rightsExpiresAt: f.w.now(3_600_000) })) }, subjects: c!.subjects.map((s) => ({ ...s, runtimeVersion: '1.2.3' })) };
}

test('the real runtime names the pinned model, and describing it starts nothing', async (t) => {
  const f = new FirstRunWorld(); t.after(() => { f.end(); }); const c = await config(f), r = localRuntime(), { entry, rateCard } = r.model(c, f.w.clock);
  assert.deepEqual([r.origin, r.effects, entry.locality, entry.runtime, entry.license.expiresAt], ['measured', null, 'local', { name: 'mlx-lm', version: '1.2.3' }, f.w.now(3_600_000)]);
  const scope = r.benchScope(c, { totalBytes: 64 * GiB, sourceSha: SHA, clock: f.w.clock });
  assert.deepEqual([scope.purpose, scope.hardware, scope.models.length, scope.models[0]!.rightsDecisionId], ['hardware_benchmark', { profile: TIER, totalBytes: 64 * GiB }, 1, entry.license.decisionId]);
  assert.equal(scope.models[0]!.weightsDigest, entry.weightsDigest, 'the benchmark and the candidate are the same model'); assert.ok(rateCard);
  assert.ok(r.adapter(c) instanceof MlxAdapter);
  const [s] = c.subjects, { mlx: _, ...rest } = s!;
  // Without the path of the interpreter nobody knows what to open, so this shows that the wish arrives.
  assert.throws(() => r.adapter(c, { confined: true }), code('CONFINEMENT_INVALID')); assert.ok(r.adapter({ ...c, subjects: [{ ...s!, mlx: { ...s!.mlx!, python: '/usr/bin/python3' } }] }, { confined: true }) instanceof MlxAdapter);
  assert.ok(r.adapter({ ...c, subjects: [{ ...rest, llamaCpp: { socketPath: join(f.models, 'x.sock'), weightFile: join(f.models, 'w') } }] }) instanceof LlamaCppAdapter);
  assert.throws(() => r.adapter({ ...c, subjects: [rest] }), code('RUNTIME_UNSUPPORTED')); assert.throws(() => r.adapter({ ...c, subjects: [s!, s!] }), code('CONFIG_INVALID'));
  assert.equal(r.modelBytesAllowed(1 * GiB)! < r.modelBytesAllowed(64 * GiB)!, true);
});

test('the real file check refuses an empty folder', async (t) => {
  const f = new FirstRunWorld(); t.after(() => { f.end(); });
  const { report, config: none } = await localRuntime().check({ ...(f.settings['request'] as object), approval: { approver: 'human:approver-1', rightsDecisionId: RIGHTS_ID, expiresAt: '2099-01-01T00:00:00.000Z', maxCostMicros: 1 } } as never, AbortSignal.timeout(10_000));
  assert.deepEqual([report.state, report.artifactId, none, report.steps.find((s) => s.step === 'files')!.code], ['blocked', ARTIFACT, null, 'FILES_MISSING']);
});

test('the real benchmark is not opened with the approval of another model', async (t) => {
  const f = new FirstRunWorld(); t.after(() => { f.end(); }); const a = await f.ready('benchmark'), c = await config(f), r = localRuntime();
  const h = f.w; h.engine.admitDecision(a.decision, a.attestation);
  const db = openDatabase(':memory:', { clock: h.clock }); t.after(() => { db.close(); });
  // Signed, but for the scripted model.
  await assert.rejects(r.openBench(c, { authority: { verifier: h.engine, approval: a, policyVersion: h.engine.policy.version, revision: f.revision }, db, clock: h.clock, adapter: r.adapter(c), sample: () => ({ totalBytes: 64 * GiB, availableBytes: 40 * GiB, swapUsedBytes: 0, milliwatts: null }) }, new AbortController().signal), (e) => { assert.match((e as { code: string }).code, /MISMATCH|CHANGED/); return true; });
});
