import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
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

const OLD_ONES = ['REPLACED. This version was replaced on 2 March 2026 by version 3.', 'Note: replaced by "Stage gates, revised" of March 2026.', '**Replaced.** Kept for the auditors only.', '**Out of date. Replaced by version 2. Do not follow these steps.**', 'WITHDRAWN and replaced by version 2 from 1 April.', 'Owner: Ada Venn.\nHeads-up: outdated. The standard of August has replaced this page.', 'Owner: Ada Venn. Written in May 2024.\nReplaced: see the rules of October. Nothing below should be followed any more.', 'These prices expired on 31 December.', 'Dated 3 May. This price list has since been superseded.', 'The 2026 rules took its place in January.', 'Do not use this any more, ask Ada for the new one.', '[OBSOLETE] Travel rules', '\u26a0\ufe0f **Archived** \u2013 for the record', 'This page is kept for reference only.', 'The version below is no longer up to date.', 'Offer ended 15 August 2025', 'We have stopped using this procedure.', 'You are looking at an earlier edition.', 'EXPIRED COPY', 'Hi all, scrap this one.', 'Page history only!', 'Validity: 2022 to 2023 (lapsed)', 'What you read below does not count any more.', 'The standard of August has replaced this page.', 'Nothing below should be followed.', 'Ada wrote this in 2024. A newer version exists.'];
const DRAFTS = ['Draft by the sales team. Not approved by Pia, please do not quote to customers.', 'Draft by Ada Venn. Not approved, not final.', 'Remote work rules (draft)', 'Budget 2027 \u2013 first draft', 'Second draft, 4 May 2026', 'This is only a proposal.', 'This policy has not yet been approved.', 'Owner: Ada Venn. These rules are still a draft.', 'Status: awaiting approval by the board', 'Status: proposed', '**Not signed off.** Ada wants to change the second part.', 'Nobody has approved this yet.', 'This plan still needs a vote of the partners.', 'Work in progress, do not share', 'Preliminary version, open for feedback', 'I am still writing this, half of it is missing.', 'Approval date: pending', 'Gift rules v0.3', 'The board has yet to consider this text.', 'This is just my suggestion, folks.', 'Unsigned working copy', 'Sent to the board for approval on 18 December.', 'Placeholder page', 'Complaints procedure (preliminary)', 'Written by Ada Venn. Not approved, so ask first.', '[DRAFT] Travel rules', 'Written on a train. Very rough first pass.', 'These rules are still being discussed.', 'Sent round in May; decision outstanding.', 'Version for internal consultation', 'Comments welcome until Friday, then the partners decide.'];
const IN_FORCE = ['In force from 1 April. Version 1 is withdrawn.', 'Replaces version 2, which was archived in May.', 'This policy replaces the draft of March.', 'It takes over from the 2025 buying rules.', 'The 2023 policy was replaced by this one.', 'Draft contracts go to the lawyer before anybody signs.', 'Draft by draft, the team made the text shorter.', 'Broken sensors are replaced by the supplier within two days.', 'Replaced sensors are sent back.', 'Two investors have withdrawn. The round goes on.', 'The offer expired on 3 May, and we did not renew it.', 'Expired food is thrown away each evening.', 'A purchase over $5,000 is not approved until two partners sign.', 'The board has not approved the budget of Pella. Everybody else may spend.', 'Do not use this door after eight in the evening.', 'Minutes of 4 May. The draft budget was discussed and approved.', 'Never use the old form for new customers.', 'The contract with Pella was cancelled on 2 June.', 'We keep records for ten years.', 'This tool is out of date in three months if nobody updates it.', 'The pilot is over. Its proposal was rejected.', 'Approved on 3 June. An earlier draft had other figures.', 'This guide explains how a draft is approved.', 'These figures replace those of March.', 'The old scale took the place of a better one.', 'Notes are archived after a year.', 'Closed 14 May 2025. The round brought in 2 million.', 'Comments welcome until 26 June.', 'The offer from Pella ended the talks.', 'Ignore this machine when it beeps.', 'Everything below 50 euros does not need a receipt.', 'We no longer use this supplier.', 'A newer version of the software is available.', 'My idea of a good meeting is a short one.', 'Approval of a purchase is pending until two partners sign.', 'For comments, write to Ada.', '| Measure | October |\n|---|---|\n| Cancelled | 12.4% |', '| Expired | 12 |', '| Draft | 3 |', '| Not approved | 4 |', '| Withdrawn |'];
test('notices are recognized however they are worded, and only when they speak of the document itself', () => {
  for (const [is, list] of [['outdated', OLD_ONES], ['draft', DRAFTS], ['current', IN_FORCE]] as const) for (const t of list) { assert.equal(standingOf(t), is, t); assert.equal(standingOf(`# Some title\n\n${t}\n\nThe rest of it speaks of other things.`), is, `below a title: ${t}`); }
});
/** Recognized of all, and current documents taken for something else. Two spent lists: they show a regression and prove nothing. */
for (const [list, outdated, draft, wrong] of [['a', [34, 35], [27, 30], [0, 55]], ['b', [13, 40], [15, 35], [1, 65]]] as const) test(`the spent list ${list} of notices gives its recorded results`, () => {
  const { notices } = JSON.parse(readFileSync(new URL(`../../../fixtures/intake/notices-${list}.json`, import.meta.url), 'utf8')) as { notices: { title: string; text: string; is: string }[] };
  const count = (is: string, ok: (s: string) => boolean) => { const of = notices.filter((n) => n.is === is); return [of.filter((n) => ok(standingOf(`${n.title}\n${n.text}`))).length, of.length]; };
  assert.deepEqual([count('outdated', (s) => s === 'outdated'), count('draft', (s) => s === 'draft'), count('current', (s) => s !== 'current')], [outdated, draft, wrong]);
});
test('a document that is long or strange does not make the reading slow', () => {
  const start = process.cpuUsage(); for (const t of ['this '.repeat(200), 'not yet '.repeat(100), 'draft-'.repeat(120), 'final draft '.repeat(60), `${'a'.repeat(90)}(`.repeat(8), 'replaced by '.repeat(60), 'this price '.repeat(70), ' '.repeat(700), '**|#'.repeat(180)]) standingOf(t);
  assert.ok(process.cpuUsage(start).user < 1_000_000);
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
