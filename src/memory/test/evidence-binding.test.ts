import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, linkTo, type ContractRecord } from '#shared';
import { claim, receipt, review, sourceRef } from '#test-support/records';
import type { LessonDraft } from '../index.ts';
import { sealLesson, type Lesson } from '../index.ts';
import { admit, FILE, FIX, find, lesson, rejected, REPO, store, throwsCode } from './support.ts';

const ELSEWHERE = 'e'.repeat(40), HASHED = ['id', 'digest', 'format'];
/** The same lesson with other records behind it, sealed again as its writer could do. */
function rebuilt(x: { lesson: Lesson; records: ContractRecord[] }, swap: (r: ContractRecord) => ContractRecord, over: Partial<LessonDraft> = {}) {
  const records = x.records.map(swap), draft = Object.fromEntries(Object.entries(x.lesson).filter(([k]) => !HASHED.includes(k))) as LessonDraft;
  const evidence = draft.evidence.map((l) => linkTo(l.rel, records[x.records.findIndex((r) => r.id === l.id)]!));
  return { records, lesson: sealLesson({ ...draft, evidence, ...over }) };
}
const refused = (code: string, x: { lesson: Lesson; records: ContractRecord[] }) => assert.throws(() => store().s.stage(x.lesson, x.records, []), throwsCode(code), code);
const accepted = (x: { lesson: Lesson; records: ContractRecord[] }) => assert.equal(store().s.stage(x.lesson, x.records, []).state, 'staged');
const tag = (kind: ContractRecord['kind'], make: (r: ContractRecord) => ContractRecord) => (r: ContractRecord) => (r.kind === kind ? make(r) : r);
const bare = (r: ContractRecord) => { const { digest: _d, schemaVersion: _s, ...rest } = r; return rest as object; };
/** The test and the review that names it, both moved together. */
const moved = (x: ReturnType<typeof lesson>, run: object, outcome: object) => {
  const test = receipt({ ...bare(x.records[1]!), ...run } as never);
  return rebuilt(x, (r) => (r.kind === 'OperationReceipt' ? test : r.kind === 'Review' ? review({ ...bare(r), checks: [{ name: 'relay test', status: 'passed', receipt: linkTo('receipt', test) }], ...outcome } as never) : r));
};

test('a source, a test and a review count only for the base or the change that the lesson names', () => {
  const x = lesson();
  accepted(rebuilt(x, (r) => r));
  for (const locator of [REPO, `github:${REPO}`]) {
    refused('EVIDENCE_OF_OTHER_COMMIT', rebuilt(x, tag('SourceRef', (r) => sourceRef({ ...bare(r), locator, revision: ELSEWHERE } as never))));
    accepted(rebuilt(x, tag('SourceRef', (r) => sourceRef({ ...bare(r), locator, revision: FIX } as never))));
  }
  accepted(rebuilt(x, tag('SourceRef', (r) => sourceRef({ ...bare(r), locator: 'github:AxalNetwork/other', revision: ELSEWHERE } as never))));
  accepted(moved(x, { sourceSha: FIX }, { sourceSha: FIX }));
  refused('EVIDENCE_OF_OTHER_COMMIT', moved(x, { sourceSha: ELSEWHERE }, {}));
  refused('EVIDENCE_OF_OTHER_COMMIT', moved(x, {}, { sourceSha: ELSEWHERE }));
});

test('the review of a change must have seen the very test that the lesson names, after that test ended', () => {
  const x = lesson(), other = receipt({ id: deriveId('rcp', 'another run') });
  refused('EVIDENCE_NOT_REVIEWED', moved(x, {}, { checks: [{ name: 'relay test', status: 'passed', receipt: linkTo('receipt', other) }] }));
  refused('EVIDENCE_NOT_REVIEWED', moved(x, {}, { checks: [{ name: 'relay test', status: 'passed', receipt: { ...linkTo('receipt', x.records[1]!), digest: digestOf('an older receipt') } }] }));
  refused('EVIDENCE_NOT_REVIEWED', moved(x, { finishedAt: '2026-12-24T13:30:00.000Z' }, {}));
  accepted(rejected());
  const y = rejected();
  refused('EVIDENCE_NOT_REVIEWED', rebuilt(y, tag('Review', (r) => review({ ...bare(r), checks: [{ name: 'lint', status: 'failed', receipt: null }] } as never))));
});

test('a disputed claim, or evidence against the lesson itself, stops it until a person has settled that', () => {
  const x = lesson(), src = x.records[0]!;
  const withClaim = (over: object, rel: 'supports' | 'contradicts' = 'supports', spec: Partial<LessonDraft> = {}) => {
    const c = claim({ id: deriveId('clm', JSON.stringify(over)), links: [linkTo('supports', src)], ...over } as never);
    return { records: [...x.records, c], lesson: lesson({ evidence: [...x.lesson.evidence, linkTo(rel, c)], ...spec }).lesson };
  };
  accepted(withClaim({}));
  refused('EVIDENCE_DISPUTED', withClaim({}, 'contradicts'));
  for (const evidenceState of ['conflicting', 'stale', 'revoked', 'unavailable']) refused('EVIDENCE_DISPUTED', withClaim({ evidenceState, uncertainty: 'Not settled.', links: [linkTo('supports', src), linkTo('contradicts', src)] }));
  // High confidence is earned by evidence. It is not something a writer may just say.
  accepted(withClaim({}, 'supports', { confidence: 'high' }));
  accepted(withClaim({ basis: 'model_inference', evidenceState: 'inferred', uncertainty: 'Not checked.' }));
  for (const over of [{ basis: 'model_inference', evidenceState: 'inferred', uncertainty: 'Not checked.' }, { evidenceState: 'reported', uncertainty: 'x' }]) refused('CONFIDENCE_UNSUPPORTED', withClaim(over, 'supports', { confidence: 'high' }));
  const untested: Partial<LessonDraft> = { kind: 'failed_approach', confidence: 'high', tests: [], applicability: { dependencies: [], decisions: [], bounds: 'Only inside the request.' } };
  refused('CONFIDENCE_UNSUPPORTED', { records: x.records, lesson: lesson(untested).lesson });
});

test('a lesson already admitted is judged by the same rules at each read', () => {
  const { s } = store(), x = lesson();
  admit(s, x);
  assert.deepEqual(find(s), [x.lesson.id]);
  assert.deepEqual(find(s, {}, [], [`${FILE}x`]), []);
  assert.deepEqual(find(s, { repository: 'AxalNetwork/other' }), []);
});
