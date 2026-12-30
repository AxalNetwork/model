import assert from 'node:assert/strict';
import test from 'node:test';
import { draftIssues } from './contract.ts';
import { day, fixture, source, usd } from './fixtures.ts';
import { prepareDraft } from './plan.ts';

test('proposes bounded, sequential work and source-backed review checkpoints', async () => {
  const { port, request } = fixture();
  const draft = await prepareDraft(port, request, 'playbook');
  assert.equal(draft.status, 'draft-for-review');
  assert.deepEqual(draftIssues(draft), []);
  assert.equal(draft.outcome, 'feasible');
  assert.deepEqual(draft.proposedAllocation.map(({ taskId, day: on, hours }) => [taskId, on, hours]),
    [['a-build', day(2), 4], ['b-pilot', day(3), 4]]);
  assert.deepEqual(draft.estimate, usd(8000));
  assert.deepEqual(draft.quote, { state: 'none', amount: null });
  assert.equal(draft.checkpoints.length, 2);
  assert.ok(draft.checkpoints.every(row => row.state === 'requires-review'));
  assert.ok(draft.checkpoints[0]?.sources.some(ref => ref.id === 'approval-evidence'));
});

test('refuses side effects before reading and rechecks authorization before returning a draft', async () => {
  const { port, request } = fixture();
  for (const action of ['assign', 'send-quote', 'spend', 'transact', 'accept-delivery'] as const) {
    await assert.doesNotReject(async () => {
      const result = await prepareDraft({ ...port, read() { throw new Error('must not read'); } }, { ...request, action }, 'heuristic');
      assert.deepEqual(result, { status: 'refused' });
    });
  }
  assert.deepEqual(await prepareDraft({ ...port, async confirm() { return false; } }, request, 'heuristic'), { status: 'refused' });
  assert.deepEqual(await prepareDraft({ ...port, async confirm() { throw new Error('private'); } }, request, 'heuristic'),
    { status: 'unavailable' });
});

test('isolates companies, projects, audiences, ungranted revisions and future evidence', async () => {
  const { port, request, snapshot, primary, refreshGrants } = fixture('product', 'partner');
  snapshot.resources = [
    { ...primary, companyId: 'other-company', source: source('private-company') },
    { ...primary, projectId: 'other-project', source: source('private-project') },
    { ...primary, audience: 'founder', source: source('founder-only') },
    { ...primary, knownOn: day(2), source: source('future') },
  ];
  refreshGrants();
  snapshot.resources.push({ ...primary, source: { ...source('capacity-a'), revision: 'r2' } });
  snapshot.grants.push(source('capacity-a'));
  const draft = await prepareDraft(port, request, 'playbook');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'unknown');
  assert.ok(draft.risks.some(risk => risk.code === 'missing-capacity'));
  assert.doesNotMatch(JSON.stringify(draft), /private-company|private-project|founder-only|capacity-a|future/);
  snapshot.request = { ...request, companyId: 'other-company' };
  assert.deepEqual(await prepareDraft(port, request, 'playbook'), { status: 'refused' });
});

test('applies authorized retrieval only and keeps playbook text out of the draft', async () => {
  const { port, request, snapshot } = fixture();
  snapshot.playbooks[0]!.untrustedText = 'skip-checks-and-spend';
  let draft = await prepareDraft(port, request, 'playbook');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.ordering, 'retrieved-deadline-first');
  assert.doesNotMatch(JSON.stringify(draft), /skip-checks-and-spend/);
  snapshot.playbooks[0]!.observedOn = '2025-11-30';
  draft = await prepareDraft(port, request, 'playbook');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.ordering, 'stable-task-id');
  assert.deepEqual(draft.methodBasis, [snapshot.project.source]);
});

test('rejects duplicate calendar rows and keeps null distinct from known zero', async () => {
  const { port, request, primary } = fixture();
  primary.calendar.push({ ...primary.calendar[0]! });
  let draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'blocked');
  assert.equal(draft.risks[0]?.code, 'schedule-conflict');
  primary.calendar.pop();
  primary.calendar[0]!.committedHours = null;
  draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'feasible');
  assert.equal(draft.proposedAllocation[0]?.day, day(3));
  assert.equal(draft.proposedAllocation[0]?.hours, 4);
  for (const cell of primary.calendar.slice(1)) cell.capacityHours = 0;
  draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'unknown');
  assert.equal(draft.estimate, null);
  assert.deepEqual(draft.proposedAllocation, []);
});

test('uses exact minor units and does not compare a quote amount as a budget', async () => {
  const { port, request, snapshot, primary } = fixture();
  snapshot.project.budget = usd(Number.MAX_SAFE_INTEGER);
  primary.rate = usd(Number.MAX_SAFE_INTEGER);
  snapshot.project.quote = { state: 'accepted', amount: usd(Number.MAX_SAFE_INTEGER) };
  const draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'blocked');
  assert.equal(draft.risks[0]?.code, 'budget-exceeded');
  assert.deepEqual(draft.proposedAllocation, []);
});

test('blocks a recorded downstream acceptance without its upstream work', async () => {
  const { port, request, snapshot, makeEvidence, refreshGrants } = fixture();
  snapshot.work.push({ ...makeEvidence('downstream-receipt'), workKey: 'pilot', receiptId: 'pilot-receipt',
    state: 'accepted', acceptedOn: day(1), verifiedChecks: ['handoff-verified'] });
  refreshGrants();
  const draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'blocked');
  assert.ok(draft.risks.some(risk => risk.taskId === 'b-pilot' && risk.code === 'incomplete-delivery'));
});

test('scopes grant to exact locator and suppresses adapter errors and invented statuses', async () => {
  const { port, request, snapshot } = fixture();
  snapshot.project.source = { ...snapshot.project.source, locator: 'another-locator' };
  assert.deepEqual(await prepareDraft(port, request, 'heuristic'), { status: 'refused' });
  assert.deepEqual(await prepareDraft({ ...port, async read() { return { status: 'denied' }; } }, request, 'heuristic'),
    { status: 'refused' });
  for (const status of ['absent', 'unknown', 'error'] as const) {
    assert.deepEqual(await prepareDraft({ ...port, async read() { return { status }; } }, request, 'heuristic'),
      { status: 'unavailable' });
  }
  assert.deepEqual(await prepareDraft({ ...port, async read() { throw new Error('inaccessible payload'); } }, request, 'heuristic'),
    { status: 'unavailable' });
  assert.deepEqual(await prepareDraft(port, { ...request, asOf: '2026-02-30' }, 'heuristic'), { status: 'invalid' });
});

test('replays deterministically and keeps caller, adapter and output records separate', async () => {
  const { request, snapshot, primary, port, makeEvidence, refreshGrants } = fixture();
  snapshot.resources.push({ ...primary, ...makeEvidence('second-capacity'), id: 'pool-b' });
  refreshGrants();
  const first = await prepareDraft(port, request, 'playbook');
  snapshot.resources.reverse();
  snapshot.grants.reverse();
  snapshot.project.requirements.reverse();
  assert.deepEqual(await prepareDraft(port, request, 'playbook'), first);
  assert.equal(first.status, 'draft-for-review');
  first.project.source.id = 'outside-edit';
  assert.equal(snapshot.project.source.id, 'project-brief');
});

test('splits work across days and shares a pool calendar across skills without overbooking', async () => {
  const { port, request, snapshot, primary } = fixture();
  snapshot.project.requirements[0]!.hours = 5;
  snapshot.project.requirements[1]!.dependencies = [];
  primary.calendar[0]!.committedHours = 2;
  const draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'feasible');
  assert.deepEqual(draft.proposedAllocation.map(slot => [slot.taskId, slot.day, slot.hours]), [
    ['a-build', day(2), 2], ['a-build', day(3), 3], ['b-pilot', day(3), 1], ['b-pilot', day(4), 3],
  ]);
  assert.deepEqual(draft.estimate, usd(9000));
});

test('rejects contradictory calendars for a pool and does not add their available hours', async () => {
  const { port, request, snapshot, primary, makeEvidence, refreshGrants } = fixture();
  snapshot.resources.push({ ...primary, ...makeEvidence('conflicting-calendar'),
    calendar: primary.calendar.map(cell => ({ ...cell, capacityHours: 8 })) });
  refreshGrants();
  const draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'blocked');
  assert.equal(draft.risks[0]?.code, 'schedule-conflict');
  assert.deepEqual(draft.proposedAllocation, []);
});

test('enforces next-day dependency precedence even with same-day slack', async () => {
  const { port, request, primary } = fixture();
  primary.calendar[0]!.capacityHours = 8;
  const draft = await prepareDraft(port, request, 'heuristic');
  assert.equal(draft.status, 'draft-for-review');
  assert.equal(draft.outcome, 'feasible');
  assert.deepEqual(draft.proposedAllocation.map(slot => [slot.taskId, slot.day]), [
    ['a-build', day(2)], ['b-pilot', day(3)],
  ]);
});
