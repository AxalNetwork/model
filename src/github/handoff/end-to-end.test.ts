/** The real sandbox, policy engine and handoff together: a synthetic bug becomes one reviewed mock draft. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { FILES, FIXED, SandboxWorld, sandboxSkip, snapshot } from '../../sandbox/testing.ts';
import type { JudgeCase } from '../../sandbox/index.ts';
import type { ReceiptEvidence } from './index.ts';
import { HandoffWorld } from './testing.ts';

test('a repair goes from the sandbox to one mock draft, and a later edit does not', { skip: await sandboxSkip() }, async () => {
  const sandbox = await SandboxWorld.isolated();
  const cases: JudgeCase[] = [[[2, 3], 5], [[0, 0], 0], [[-4, 9], 5]].map(([args, returns], i) => ({ id: `sum ${i + 1}`, module: 'src/add.mjs', export: 'add', args: args as number[], expect: { returns } }));
  let inventory = '';
  const w = new HandoffWorld(sandbox.world, { securityTests: { 'test/safe.test.mjs': ['runs no code'] }, judge: () => ({ inventory, cases: cases.map((c) => c.id) }) });
  const evidenceOf = (a: Awaited<ReturnType<SandboxWorld['run']>>): ReceiptEvidence => { assert.ok(a.signed && a.run, JSON.stringify(a).slice(0, 1000)); return { record: a.signed.receipt, attestation: a.signed.attestation, subject: { ...a.run.evidence }, result: { ...a.run.output } }; };
  const files = { ...FILES, 'test/safe.test.mjs': "import fs from 'node:fs'; import test from 'node:test'; import assert from 'node:assert/strict'; test('runs no code', () => assert.doesNotMatch(fs.readFileSync('src/add.mjs', 'utf8'), /eval|child_process/));\n" };
  const id = await sandbox.opened({}, snapshot(files));
  const before = evidenceOf(await sandbox.judge(id, cases));
  inventory = String((before.subject['judge'] as { inventory: string }).inventory);
  assert.ok((await sandbox.write(id, 'src/add.mjs', FIXED, FILES['src/add.mjs'] ?? '')).ok);
  const receipts = [];
  for (const [file, name] of [['test/add.test.mjs', 'adds'], ['test/safe.test.mjs', 'runs no code']] as const) {
    const answer = await sandbox.run(id, { files: [file], expected: [{ file, name }] });
    assert.ok(answer.ok, JSON.stringify(answer).slice(0, 1000));
    receipts.push(evidenceOf(answer));
  }
  const judgment = { before, after: evidenceOf(await sandbox.judge(id, cases)) };
  const patch = sandbox.executor.patch(id);
  const packetPatch = { digest: patch.digest, baseTreeDigest: patch.manifest.baseTreeDigest, files: patch.manifest.files };
  const review = w.review(receipts[0]!.record, {}, 'agent:reviewer-1', patch.digest);
  const bundle = await w.prepared(w.draft({ patch: packetPatch }), { receipts, review, judgment });
  const published = await w.publish(bundle, w.approve(bundle.packet));
  assert.ok(published.ok);
  assert.deepEqual(bundle.packet.judgment.failedBefore, ['sum 1', 'sum 3'], 'zero and zero was right before as well');
  assert.equal(w.drafts.created[0]?.patchDigest, patch.digest);

  assert.match(w.drafts.created[0]?.body ?? '', /passed: test\/add\.test\.mjs &gt; adds/);

  // One more edit makes another patch. Its old tests and review no longer count.
  assert.ok((await sandbox.write(id, 'src/keep.mjs', 'export const keep = 2;\n', FILES['src/keep.mjs'] ?? '')).ok);
  const later = sandbox.executor.patch(id);
  assert.notEqual(later.digest, patch.digest);
  const refused = await w.prepare(w.draft({ patch: { digest: later.digest, baseTreeDigest: later.manifest.baseTreeDigest, files: later.manifest.files } }), { receipts, review, judgment });
  assert.equal(refused.ok ? 'OK' : refused.code, 'RECEIPT_OTHER_CHANGE');
  await sandbox.executor.destroy(id);
});
