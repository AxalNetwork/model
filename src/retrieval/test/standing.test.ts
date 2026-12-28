import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, checkAnswer, write, type Claim, type Writer } from '../index.ts';
import { standingOf } from '../standing.ts';
import { build, corpus, decide, PURPOSE, toSource } from './corpus.ts';

test('only a notice about the document itself counts', () => {
  for (const t of ['Status: superseded by Travel policy 2026', '**Status:** Obsolete', '> Superseded by the May memo', '# Old plan\n\nArchived - see the new plan', '| Status | Archived |', 'This memo has been replaced by the June version.', 'Document status: deprecated since 2025', 'Replaced by: Pricing 2026', '*Status: no longer valid*'])
    assert.equal(standingOf(t), 'outdated', t);
  for (const t of ['Status: draft, not approved', '**DRAFT** - for discussion', 'Status: Draft', 'Status: working draft', 'Status: not yet approved', '# Budget\n\nStatus: for discussion only'])
    assert.equal(standingOf(t), 'draft', t);
  for (const t of ['Status: approved', 'Archived messages are kept for 14 days.', 'Replaced parts are sent back.', 'Draft resolutions need two signatures.', 'The status of a deal is draft, open or closed.', 'Superseded terms stay in the data room.', 'Status: replacement hired', 'Status: built 2026-12-05. It replaced the old form.', 'Retired founders keep their shares.', `${'Plain text. '.repeat(80)}\nStatus: obsolete`])
    assert.equal(standingOf(t), 'current', t);
});

test('a document can also say it by a verb, in a second sentence or in its title', async () => {
  for (const t of ['NO LONGER APPLIES. Kept for reference.', 'Owner: Ada Venn. Please note: these terms no longer apply.', 'This policy is no longer in use.', 'These rules are no longer binding.']) assert.equal(standingOf(t), 'outdated', t);
  for (const t of ['Draft for comment', 'Status: not in force', 'DRAFT: rules for agents']) assert.equal(standingOf(t), 'draft', t);
  for (const t of ['A discount no longer applies after ten days.', 'Staff who no longer apply for leave lose it.', 'Drafts for clients are reviewed.']) assert.equal(standingOf(t), 'current', t);
  const titled = { ...doc('sabbatical', 'After five years a harbour colleague may take a sabbatical of 60 days.\n'), title: 'DRAFT: sabbatical rules' };
  assert.equal((await ask('How long is the sabbatical of a harbour colleague after five years?', build(':memory:', [titled]).options)).reason, 'unapproved_evidence');
});

const doc = (id: string, text: string) => ({ id, lane: 'research' as const, title: id, text });
const OLD = doc('travel-2025', '# Travel policy 2025\n\nStatus: superseded by Travel policy 2026\n\n## Hotels\n\nThe nightly hotel ceiling for the harbour office is 140 crowns.\n'), NEW = doc('travel-2026', '# Travel policy 2026\n\n## Hotels\n\nThe nightly hotel ceiling for the harbour office is 165 crowns.\n');
const DRAFT = doc('desk-draft', '# Desk budget\n\nStatus: draft, not approved\n\nThe desk budget for each harbour colleague is 420 crowns.\n');
const Q = 'What is the nightly hotel ceiling for the harbour office?', D = 'What is the desk budget for each harbour colleague?';

test('the current document answers and the replaced one neither answers nor makes a conflict', async () => {
  const a = await ask(Q, build(':memory:', [OLD, NEW, DRAFT]).options);
  assert.deepEqual([a.status, a.claims.map((c) => c.citations[0]!.sourceId), a.conflicts, a.notes.includes('outdated_document_ignored')], ['answered', ['travel-2026'], [], true]);
  assert.match(a.answer, /165/);
});

test('a replaced document or a draft alone is refused by name, with the place to look', async () => {
  const b = build(':memory:', [OLD, DRAFT]), old = await ask(Q, b.options), draft = await ask(D, b.options);
  assert.deepEqual([old.reason, old.claims, old.leads[0]!.sourceId], ['outdated_evidence', [], 'travel-2025']);
  assert.deepEqual([draft.reason, draft.claims, draft.leads[0]!.sourceId], ['unapproved_evidence', [], 'desk-draft']);
});

test('a model is not given such a document, and cannot cite one either', async () => {
  const b = build(':memory:', [OLD, DRAFT]), seen: string[] = [], writer: Writer = { local: true, model: 'scripted/1', write: async (r) => { seen.push(...r.evidence.map((e) => e.block)); return { claims: [] }; } };
  for (const q of [Q, D]) assert.equal((await write(q, { ...b.options, writer })).status, 'abstained');
  assert.deepEqual(seen, []);
  const cite = (id: string, text: string): Claim => { const h = b.store.search(text, { reader: b.options.reader, now: b.state.now, ledger: b.state.ledger }, 5).hits.find((x) => x.sourceId === id)!; return { text, citations: [{ chunkId: h.chunkId, sourceId: id, lane: h.lane, revision: h.revision, locator: h.locator, quote: h.text.split('\n').find((l) => l.includes(text))!, chunkDigest: h.digest, rightsKey: h.rightsKey, fileDigest: h.fileDigest }] }; };
  assert.equal((await checkAnswer(Q, [cite('travel-2025', 'The nightly hotel ceiling for the harbour office is 140 crowns')], b.options)).reason, 'source_is_outdated');
  assert.equal((await checkAnswer(D, [cite('desk-draft', 'The desk budget for each harbour colleague is 420 crowns')], b.options)).reason, 'source_is_a_draft');
});

test('a notice that is added later counts at once, though the passage itself is the same', async () => {
  const body = '## Hotels\n\nThe nightly hotel ceiling for the harbour office is 140 crowns.\n', b = build(':memory:', [doc('travel', `# Travel\n\n${body}`)]);
  assert.equal((await ask(Q, b.options)).status, 'answered');
  b.store.putDecisions(decide('src_travel', 'r2'));
  b.store.putSource(toSource({ ...doc('travel', `# Travel\n\nStatus: superseded by the new policy\n\n${body}`), revision: 'r2' }), { purpose: PURPOSE, now: b.state.now, ledger: [] });
  assert.equal((await ask(Q, b.options)).reason, 'outdated_evidence');
});

test('in the repository a replaced document is out, and a draft describes what the code ships', () => {
  const md = (id: string, status: string) => ({ id, lane: 'code' as const, title: id, text: `# Relay\n\n${status}\n\nThe relay queue retries 5 times.\n`, revision: corpus.commit });
  const b = build(':memory:', [md('docs/old.md', 'Status: obsolete'), md('docs/new.md', 'status: draft')]);
  const of = (id: string) => b.store.standing(b.store.search('relay queue retries', { reader: b.options.reader, now: b.state.now, ledger: [], commit: corpus.commit }, 9).hits.find((h) => h.sourceId === id)!);
  assert.deepEqual([of('docs/old.md'), of('docs/new.md')], ['outdated', 'current']);
});
