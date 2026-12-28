import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MlxAdapter } from '../../../adapters/local/index.ts';
import { runBenchmark } from '../harness.ts';
import { syntheticBench, syntheticEntry } from '../synthetic.ts';

const hasPython = spawnSync('python3', ['--version']).status === 0;
if (process.env['AXAL_REQUIRE_PYTHON'] === '1') test('Python is present', () => assert.ok(hasPython));

// The harness ends the process before each cell, to measure a cold start, and then uses the same adapter again.
test('the MLX adapter answers in every cell, each time from a new process', { skip: hasPython ? false : 'python3 is not installed' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-bench-mlx-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'backend.py'), 'import os\nopen(os.path.join(os.path.dirname(__file__), "starts"), "a").write("x")\nclass B:\n  def describe(self): return {}\n  def generate(self, p): return {"requestId": p["requestId"], "text": "w", "finishReason": "stop", "usage": {"inputTokens": 3, "outputTokens": 1, "measured": True}}\ndef create(): return B()\n');
  const e = syntheticEntry('m1'), adapter = new MlxAdapter({ modelDirectory: dir, contextTokens: 32768, backend: join(dir, 'backend.py') }); t.after(() => adapter.close());
  // Only the identity is replaced, because there are no weights here. The process is real.
  adapter.describe = async () => ({ runtime: 'synthetic', runtimeVersion: '1', weightsDigest: e.weightsDigest, templateDigest: null, contextTokens: 32768, locality: 'synthetic' });
  const r = await runBenchmark(syntheticBench({ monotonicMs: () => performance.now(), subjects: [{ entry: e, adapter }], plan: { rounds: 3, contexts: [8192], parallel: [1], builds: [false], caseIds: ['plan-order'] } }));
  assert.deepEqual(r.cells.map((c) => [c.status, c.reason]), [['run', null], ['run', null], ['run', null]]);
  assert.deepEqual(r.observations.map((x) => x.status), ['completed', 'completed', 'completed']); assert.ok(r.cells.every((c) => c.loadMs !== null && c.loadMs > 0));
  assert.equal(readFileSync(join(dir, 'starts'), 'utf8'), 'xxx');
});
