/** The way to the server and back, for every case. The script knows the labels, so this says nothing about a model. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { labelBrain, mcpClient, publicCases, report, runCases, type Dialect, type Grant, type Identity } from '../index.ts';

const nobody: Identity = { runtime: null, runtimeVersion: null, weightsDigest: null, quantization: null, hardware: null, synthetic: true };
const set = publicCases();
export const protocolRun = (dialect: Dialect, grant: Grant): void => void test(`${dialect}, ${grant} list: every labelled read arrives, answers its question and changes nothing`, async () => {
  const runs = await runCases(set, mcpClient(dialect, labelBrain), grant);
  const r = report(set, runs, { measures: 'protocol', client: dialect, grant, approvalId: null, identity: nobody });
  assert.deepEqual(r.results.filter((x) => !x.right).map((x) => x.caseId), []);
  assert.deepEqual([r.cases, r.toolAndTarget.of, r.configuration.of, r.refusals.of, r.unknowns.of, r.hostile.of], [133, 107, 27, 20, 6, 4]);
  assert.deepEqual([r.counts.invocations, r.counts.invalidCalls, r.counts.writes, r.counts.accountDiffers], [108, 0, 0, 0]);
  assert.deepEqual([r.qualifies, r.use.costMicros, r.reasons], [false, null, ['NOT_A_MODEL', 'SYNTHETIC', 'CASES_ARE_PUBLIC', 'COST_UNKNOWN', 'NO_INDEPENDENT_REVIEW']]);
  if (grant === 'full') { assert.equal(r.toolList.tools.min, 39); assert.ok(r.toolList.bytes.min > 75_000 && r.toolList.bytes.max < 90_000); } else assert.ok(r.toolList.bytes.max < 30_000, String(r.toolList.bytes.max));
});
