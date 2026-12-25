/** The real sandbox, policy engine and handoff together: a synthetic bug becomes one reviewed mock draft. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { FILES, FIXED, SandboxWorld, sandboxSkip, snapshot } from '../../sandbox/testing.ts';
import { HandoffWorld } from './testing.ts';

test('a repair goes from the sandbox to one mock draft, and a later edit does not', { skip: await sandboxSkip() }, async () => {
  const sandbox = await SandboxWorld.isolated();
  const w = new HandoffWorld(sandbox.world);
  const files = { ...FILES, 'test/safe.test.mjs': "import fs from 'node:fs'; import assert from 'node:assert/strict'; assert.doesNotMatch(fs.readFileSync('src/add.mjs', 'utf8'), /eval|child_process/);\n" };
  const id = await sandbox.opened({}, snapshot(files));
  assert.ok((await sandbox.write(id, 'src/add.mjs', FIXED, FILES['src/add.mjs'] ?? '')).ok);
  const receipts = [];
  for (const [type, file] of [['test', 'test/add.test.mjs'], ['security', 'test/safe.test.mjs']] as const) {
    const answer = await sandbox.run(id, { files: [file] });
    assert.ok(answer.ok, JSON.stringify(answer).slice(0, 1000));
    receipts.push({ type, name: file, record: answer.signed.receipt, attestation: answer.signed.attestation, subject: { ...answer.run.evidence } });
  }
  const patch = sandbox.executor.patch(id);
  const packetPatch = { digest: patch.digest, files: patch.manifest.files.map(({ path, before, after }) => ({ path, before, after })) };
  const review = w.review(receipts[0]!.record, {}, 'agent:reviewer-1', patch.digest);
  const bundle = await w.prepared(w.draft({ patch: packetPatch }), { receipts, review });
  const published = await w.publish(bundle, w.approve(bundle.packet));
  assert.ok(published.ok);
  assert.equal(w.drafts.created[0]?.patchDigest, patch.digest);

  // One more edit makes another patch. Its old tests and review no longer count.
  assert.ok((await sandbox.write(id, 'src/keep.mjs', 'export const keep = 2;\n', FILES['src/keep.mjs'] ?? '')).ok);
  const later = sandbox.executor.patch(id);
  assert.notEqual(later.digest, patch.digest);
  const refused = await w.prepare(w.draft({ patch: { ...packetPatch, digest: later.digest } }), { receipts, review });
  assert.equal(refused.ok ? 'OK' : refused.code, 'RECEIPT_OTHER_CHANGE');
  await sandbox.executor.destroy(id);
});
