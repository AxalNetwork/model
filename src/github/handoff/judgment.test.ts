/** The handoff wants an outside judge: wrong on the base, right on the change, on the cases of this host. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf } from '#shared';
import type { HandoffBundle, HandoffConfig } from './index.ts';
import { HandoffWorld, ISSUE, WANTED } from './testing.ts';

type Judgment = HandoffBundle['judgment'];
const attempt = async (make: (w: HandoffWorld, good: Judgment) => unknown, config: Partial<HandoffConfig> = {}): Promise<string> => {
  const w = new HandoffWorld(undefined, config);
  const answer = await w.prepare(w.draft(), { ...w.evidence(), judgment: make(w, w.judgment()) as Judgment });
  return answer.ok ? 'OK' : answer.code;
};

test('a packet says what the judge saw, and a person reads it in the draft', async () => {
  const w = new HandoffWorld(), bundle = await w.prepared(), { judgment } = bundle.packet;
  assert.deepEqual([judgment.inventory, judgment.cases, judgment.failedBefore], [WANTED.inventory, WANTED.cases, [WANTED.cases[0]]]);
  const published = await w.publish(bundle, w.approve(bundle.packet));
  assert.ok(published.ok);
  assert.match(w.drafts.created[0]!.body, /wrong before, right now: answers 404 for an unknown id\n {2}- right before and now: answers 200/);
});

test('without a judge there is no handoff, however good the tests are', async () => {
  assert.equal(await attempt((_, good) => good), 'OK');
  assert.equal(await attempt((_, good) => good, { judge: () => null }), 'JUDGMENT_MISSING', 'nobody has set cases');
  for (const [i, make] of [() => null, () => ({}), (_: HandoffWorld, g: Judgment) => ({ before: g.before }), (_: HandoffWorld, g: Judgment) => ({ after: g.after })].entries()) assert.equal(await attempt(make), 'JUDGMENT_MISSING', `case ${i}`);
});

test('each half of the judgment must be about its own tree, and must have ended as a judge ends', async () => {
  const seen: [string, string, (w: HandoffWorld, good: Judgment) => Judgment][] = [
    ['the base passes everything', 'JUDGMENT_REFUSED', (w, g) => ({ ...g, before: w.judged('before', undefined, undefined, {}, ['passed', 'passed']) })],
    ['the change fails a case', 'JUDGMENT_REFUSED', (w, g) => ({ ...g, after: w.judged('after', undefined, undefined, {}, ['passed', 'wrong']) })],
    ['a case is gone', 'JUDGMENT_REFUSED', (w, g) => ({ ...g, after: w.judged('after', undefined, undefined, {}, ['passed']) })],
    ['the halves are swapped', 'JUDGMENT_REFUSED', (_, g) => ({ before: g.after, after: g.before })],
    ['the change was judged twice, the base never', 'JUDGMENT_REFUSED', (_, g) => ({ before: g.after, after: g.after })],
    ['the run on the base only crashed', 'JUDGMENT_REFUSED', (w, g) => ({ ...g, before: w.judged('before', undefined, undefined, { error: { code: 'TIMEOUT', message: 'late', retryable: false } }) })],
    ['the change ended with an error', 'JUDGMENT_REFUSED', (w, g) => ({ ...g, after: w.judged('after', undefined, undefined, { exitCode: 1 }) })],
    ['a test run in place of a judge', 'JUDGMENT_REFUSED', (w, g) => ({ ...g, after: w.judged('after', undefined, undefined, {}, undefined, { commandId: 'node.test' }) })],
    ['a judge with other cases', 'JUDGMENT_REFUSED', (w, g) => ({ ...g, after: w.judged('after', undefined, undefined, {}, undefined, { judge: { inventory: digestOf('easy'), driverDigest: digestOf('driver') } }) })],
    ['another base', 'RECEIPT_OTHER_CHANGE', (w, g) => ({ ...g, before: w.judged('before', undefined, undefined, {}, undefined, { treeDigest: digestOf('elsewhere') }) })],
    ['the base with an edit', 'RECEIPT_OTHER_CHANGE', (w, g) => ({ ...g, before: w.judged('before', undefined, undefined, {}, undefined, { patchDigest: digestOf('edit') }) })],
    ['another tree than the tests saw', 'RECEIPT_OTHER_CHANGE', (w, g) => ({ ...g, after: w.judged('after', undefined, digestOf('elsewhere')) })],
    ['a subject that was not signed', 'RECEIPT_OTHER_CHANGE', (_, g) => ({ ...g, after: { ...g.after, subject: { ...g.after.subject, files: [] } } })],
    ['a result that was not signed', 'JUDGMENT_REFUSED', (w, g) => { const bad = w.judged('after', undefined, undefined, {}, ['wrong', 'wrong']); return { ...g, after: { ...bad, result: g.after.result! } }; }],
    ['a signature of the author', 'RECEIPT_FORGED', (w, g) => ({ ...g, after: { ...g.after, attestation: w.world.sign('agent:writer-1', 'receipt', g.after.record.digest) } })],
  ];
  for (const [why, code, make] of seen) assert.equal(await attempt(make), code, why);
});

test('the judgment is checked again when the draft is made', async () => {
  let wanted: typeof WANTED | null = WANTED;
  const w = new HandoffWorld(undefined, { judge: (issue) => { assert.equal(issue, ISSUE); return wanted; } });
  const bundle = await w.prepared(), approval = w.approve(bundle.packet);
  const code = async (b = bundle) => { const a = await w.publish(b, approval); return a.ok ? 'OK' : a.code; };
  wanted = null;
  assert.equal(await code(), 'JUDGMENT_MISSING', 'the cases were withdrawn');
  wanted = { ...WANTED, inventory: digestOf('newer') };
  assert.equal(await code(), 'JUDGMENT_MISSING', 'the cases changed');
  wanted = WANTED;
  assert.equal(await code({ ...bundle, judgment: w.judgment() }), 'JUDGMENT_MISSING', 'other receipts than the approved ones');
  assert.equal(await code(), 'OK');
});
