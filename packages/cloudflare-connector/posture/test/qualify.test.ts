import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baseOf, load } from '../../testing/posture-grade.ts';
import { qualify, seal, type QualificationPackage } from '../../testing/posture-qualify.ts';

const at = '2026-12-01T00:00:00.000Z'; const START = '2026-12-05T00:00:00.000Z'; const CODE = 'sha256:code';
/** Known cases with invented graders. It tests the procedure and grades nothing. */
function example(edit: (p: QualificationPackage) => void = () => {}): QualificationPackage {
  const { bad, good } = load('blind-1'); const label = (by: string, c: (typeof bad)[number]) => ({ by, at, ...structuredClone(c.expect) });
  const p: QualificationPackage = {
    schemaVersion: 'axal.cloudflare.posture-qualification/1', set: 'example', sealedAt: '2026-12-02T00:00:00.000Z', base: baseOf('blind-1'),
    graders: ['grader-a', 'grader-b'].map((id) => ({ id, kind: 'human', wroteChecks: false, sawChecks: false, sawEarlierSets: false })),
    cases: [...bad, ...good].filter((c) => c.id !== 'events-04').map((c) => ({ id: c.id, edits: c.edits, labels: [label('grader-a', c), label('grader-b', c)] })),
  };
  edit(p); return p;
}
const run = (edit?: (p: QualificationPackage) => void) => { const p = example(edit); return qualify(p, seal(p), CODE, START); };

test('a complete package is scored, and a changed one is refused', () => {
  const q = run(); assert.equal(q.gateMet, true); assert.deepEqual(q.notIndependent, []); assert.deepEqual([q.recall, q.misses.length, q.leftOut.length], [1, 0, 0]);
  const p = example(); const digest = seal(p); p.cases[0]?.labels[0]?.violated.pop();
  assert.throws(() => qualify(p, digest, CODE, START), /SEAL_BROKEN/);
});

test('everything that speaks against an independent grade is named', () => {
  for (const [reason, edit] of [
    ['GRADER_IS_A_MODEL', (p) => { p.graders[1]!.kind = 'model'; }], ['GRADER_WROTE_THE_CHECKS', (p) => { p.graders[0]!.wroteChecks = true; }], ['GRADER_SAW_THE_CHECKS', (p) => { p.graders[0]!.sawChecks = true; }], ['GRADER_SAW_EARLIER_SETS', (p) => { p.graders[0]!.sawEarlierSets = true; }],
    ['NOT_LABELLED_TWICE', (p) => { p.cases[3]!.labels.pop(); }], ['NOT_LABELLED_TWICE', (p) => { p.cases[3]!.labels[1]!.by = 'grader-a'; }], ['LABELLED_AFTER_SEAL', (p) => { p.cases[3]!.labels[1]!.at = '2026-12-03T00:00:00.000Z'; }], ['SEALED_AFTER_START', (p) => { p.sealedAt = START; }],
  ] as [string, (p: QualificationPackage) => void][]) assert.deepEqual(run(edit).notIndependent, [reason]);
});

test('two labels that differ need a ruling, or the case is left out and counted', () => {
  const differ = (p: QualificationPackage) => { p.cases[0]!.labels[1]!.violated = []; };
  assert.deepEqual(run(differ).leftOut, [example().cases[0]?.id]);
  const ruled = run((p) => { differ(p); p.cases[0]!.ruling = { by: 'grader-b', at, violated: p.cases[0]!.labels[0]!.violated, unknown: [] }; }); assert.deepEqual([ruled.leftOut, ruled.gateMet], [[], true]);
});

test('one missed critical violation, a false "safe" or too few cases fail the gate', () => {
  const critical = run((p) => { const c = p.cases.find((x) => x.id.startsWith('ok-') && x.labels[0]?.unknown.length === 0)!; for (const l of c.labels) l.violated = ['tls.origin_unencrypted']; });
  assert.ok(critical.recall > 0.99); assert.equal(critical.gateMet, false);
  const safe = run((p) => { for (const l of p.cases.find((x) => x.id === 'ok-base-01')!.labels) l.unknown = ['dns.origin_exposed']; }); assert.deepEqual([safe.gateMet, safe.misses.map((m) => m.kind)], [false, ['unknown_wrong']]);
  assert.equal(run((p) => { p.cases = p.cases.filter((_, i) => i % 3 === 0); }).gateMet, false);
  assert.equal(run((p) => { p.cases = []; }).gateMet, false);
});

test('labels of a stranger or for a control that does not exist are refused', () => {
  assert.throws(() => run((p) => { p.cases[0]!.labels[0]!.by = 'someone'; }), /PACKAGE_INVALID/); assert.throws(() => run((p) => { p.cases[0]!.labels[0]!.violated = ['dns.nothing']; }), /PACKAGE_INVALID/); assert.throws(() => run((p) => { p.cases.push(p.cases[0]!); }), /PACKAGE_INVALID/);
});
