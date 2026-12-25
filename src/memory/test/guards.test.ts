import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, linkTo, ManualClock, openDatabase, type ContractRecord, type Decision, type Review } from '#shared';
import { actor, PROJECT, sourceRef } from '#test-support/records';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACTIVATE, ADMIT, buildGeneration, ExperienceStore, GenerationStore, HoldoutGuard, holdoutFile, lessonSubject, sealLesson, type Bundle, type LessonDraft } from '../index.ts';
import { TaskCache } from '../stores.ts';
import { admit, code, decisionOn, FILE, find, guard, KEY, lesson, NOW, OTHER, reviewOf, store, throwsCode, trust, withdraw } from './support.ts';

const withSource = (over: Parameters<typeof sourceRef>[0], key = KEY) => {
  const x = lesson(), source = sourceRef({ id: deriveId('src', 'special'), path: FILE, ...over }), { id: _i, digest: _d, format: _f, ...draft } = x.lesson;
  const records: ContractRecord[] = [source, ...x.records.slice(1)];
  return { records, lesson: sealLesson({ ...(draft as LessonDraft), evidence: [linkTo('supports', source), ...x.lesson.evidence.slice(1)], sourceKeys: [{ source: source.id, key, file: digestOf('file') }] }) };
};

test('evidence must be permitted, unrestricted, observed and named by its own rights key', () => {
  const { s } = store(), drive = { sourceType: 'drive_revision' as const, locator: `${KEY} page 2`, path: null, startLine: null, endLine: null, sensitivity: 'internal' as const };
  for (const x of [withSource({ rights: 'unknown', evidenceState: 'unavailable', contentDigest: null }), withSource({ rights: 'revoked', evidenceState: 'revoked', contentDigest: null }), withSource({ sensitivity: 'restricted' }), withSource({ evidenceState: 'reported' }), withSource(drive, 'src_other')])
    assert.throws(() => s.stage(x.lesson, x.records, []), throwsCode('EVIDENCE_NOT_PERMITTED'));
  const ok = withSource(drive);
  assert.equal(s.stage(ok.lesson, ok.records, []).state, 'staged');
});

test('the review and the decision are each checked for who made them and for the exact text', () => {
  const x = lesson(), l = x.lesson;
  for (const fake of ['Review', 'Decision']) {
    const { s } = store({ trust: trust({ isAuthentic: (r: Review | Decision) => r.kind !== fake }) });
    s.stage(l, x.records, []);
    assert.throws(() => s.admit(l.id, reviewOf(l), decisionOn(l), []), throwsCode('NOT_AUTHENTIC'), fake);
  }
  const { s } = store();
  s.stage(l, x.records, []);
  assert.throws(() => s.admit(l.id, reviewOf(l, { subject: { ...lessonSubject(l), digest: digestOf('other text') } }), decisionOn(l), []), throwsCode('REVIEW_NOT_ACCEPTED'));
  // A person who wrote the lesson cannot also admit it.
  const h = lesson({ author: 'human:approver-1' });
  s.stage(h.lesson, h.records, []);
  assert.throws(() => s.admit(h.lesson.id, reviewOf(h.lesson), decisionOn(h.lesson), []), throwsCode('SELF_PROMOTION'));
  // Nor can they reject it by claiming that somebody else wrote it.
  assert.throws(() => s.decline(l.id, reviewOf(l, { verdict: 'rejected', authorId: 'agent:someone-else', actor: actor('agent', 'diagnoser-1') } as never)), throwsCode('REVIEW_NOT_ACCEPTED'));
  s.decline(l.id, reviewOf(l, { verdict: 'rejected' }));
  assert.equal(s.state(l.id), 'declined');
});

test('what changed between staging and admission is checked again', () => {
  const x = lesson(), { s } = store();
  s.stage(x.lesson, x.records, []);
  assert.throws(() => s.admit(x.lesson.id, reviewOf(x.lesson), decisionOn(x.lesson), withdraw()), throwsCode('SOURCE_WITHDRAWN'));
  // A sealed case was added after staging.
  const clock = new ManualClock(NOW), db = openDatabase(':memory:', { clock }), o = { clock, trust: trust() };
  new ExperienceStore(db, { ...o, guard: guard() }).stage(x.lesson, x.records, []);
  const later = new ExperienceStore(db, { ...o, guard: new HoldoutGuard(holdoutFile([{ id: 'case-2', keys: [x.lesson.change!], texts: [] }], 'salt')) });
  assert.throws(() => later.admit(x.lesson.id, reviewOf(x.lesson), decisionOn(x.lesson), []), throwsCode('HOLDOUT_OVERLAP'));
});

test('an admission remembers the withdrawals it saw, and a ledger that shrinks during a search is refused', () => {
  const { s } = store(), ledger = withdraw('src_unrelated');
  admit(s, lesson(), ledger);
  assert.throws(() => find(s, {}, []), throwsCode('REVOCATIONS_BEHIND'));
  let reads = 0;
  const more = withdraw('src_unrelated_2', ledger);
  assert.throws(() => s.lookup({ paths: [FILE], code: code(), ledger: () => (reads++ ? ledger : more) }), throwsCode('REVOCATIONS_BEHIND'));
});

test('a lesson replaces only a reviewed lesson on its own topic', () => {
  const { s } = store(), staged = lesson(), elsewhere = lesson({ tag: 'two', topic: 'relay/other', change: OTHER });
  s.stage(staged.lesson, staged.records, []);
  admit(s, elsewhere);
  for (const old of [staged.lesson.id, elsewhere.lesson.id, `art_${'0'.repeat(32)}`]) {
    const x = lesson({ tag: 'new', change: 'e'.repeat(40), supersedes: [old] });
    s.stage(x.lesson, x.records, []);
    assert.throws(() => s.admit(x.lesson.id, reviewOf(x.lesson), decisionOn(x.lesson, ADMIT), []), throwsCode('SUPERSEDES_UNKNOWN'));
    assert.equal(s.state(x.lesson.id), 'staged');
  }
  assert.equal(s.state(elsewhere.lesson.id), 'verified');
});

test('a generation cannot hide a source or be approved by its maker, and an edited cache row counts as absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'axal-guards-'));
  try {
    const x = lesson(), b: Bundle = { lesson: x.lesson, records: x.records, review: reviewOf(x.lesson), decision: decisionOn(x.lesson) };
    const s = new GenerationStore({ root, clock: new ManualClock(NOW), trust: trust(), allowedSources: [] });
    const honest = buildGeneration([b], { project: PROJECT, sequence: 1, createdBy: 'human:maker-1', createdAt: '2026-12-24T14:30:00.000Z', activateAt: NOW, ledger: [] });
    // The sender leaves the source out of the list, so the local allowlist has nothing to object to.
    const { id: _i, digest: _d, ...body } = honest.manifest, hidden = { ...body, sources: [] }, id = deriveId('art', hidden);
    const g = { payload: honest.payload, manifest: { ...hidden, id, digest: digestOf({ ...hidden, id }) } };
    assert.throws(() => s.activate(g, decisionOn(g.manifest, ACTIVATE), () => []), throwsCode('GENERATION_SOURCE_NOT_ALLOWED'));
    const open = new GenerationStore({ root, clock: new ManualClock(NOW), trust: trust(), allowedSources: [KEY] });
    assert.throws(() => open.activate(honest, decisionOn(honest.manifest, ACTIVATE, { actor: actor('human', 'maker-1') }), () => []), throwsCode('ADMISSION_REFUSED'));
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clock = new ManualClock(NOW), db = openDatabase(':memory:', { clock }), c = new TaskCache(db, clock, 'task_aaaaaaaa');
  c.put('k', 'true value', { sources: [KEY], lessons: [] }, 1000);
  db.run("UPDATE cache SET sources='[]'");
  assert.equal(c.get('k', () => withdraw(), () => true), null);
});
