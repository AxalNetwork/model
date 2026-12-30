import assert from 'node:assert/strict';
import test from 'node:test';
import { methods } from './contract.ts';
import { discover } from './discovery.ts';
import { fixture, on, option, source, usd } from './fixtures.ts';

test('consent is a hard scoped gate for every method, with no rejected candidate disclosure', async () => {
  const { add, snapshot, request, port } = fixture();
  add(option('granted', 'advisor', 'delivery'));
  add(option('revoked', 'advisor', 'delivery', 'reliability'));
  add(option('foreign', 'advisor', 'delivery'), { company: 'foreign-company' });
  add(option('other-engagement', 'advisor', 'delivery'), { engagement: 'foreign-engagement' });
  add(option('other-tenant', 'advisor', 'delivery'), { tenant: 'foreign-tenant' });
  add(option('no-consent', 'advisor', 'delivery'));
  snapshot.consents.find(row => row.candidateId === 'revoked')!.state = 'revoked';
  snapshot.consents = snapshot.consents.filter(row => row.candidateId !== 'no-consent');
  for (const method of methods) {
    const result = await discover(port, request, method);
    assert.equal(result.status, 'options-for-review');
    assert.deepEqual(result.options.map(row => row.id), ['granted']);
    assert.doesNotMatch(JSON.stringify(result), /revoked|foreign|other-engagement|other-tenant|no-consent/);
  }
});

test('refuses effect requests without reading and confirms the current rights epoch before release', async () => {
  const { add, request, port } = fixture();
  add(option('candidate', 'advisor', 'delivery'));
  let reads = 0;
  for (const action of ['choose', 'invite', 'hire'] as const) {
    assert.deepEqual(await discover({ ...port, read() { reads++; return port.read(request); } }, { ...request, action }, 'tags'),
      { status: 'refused' });
  }
  assert.equal(reads, 0);
  assert.deepEqual(await discover({ ...port, async confirm() { return false; } }, request, 'semantic'), { status: 'refused' });
  assert.deepEqual(await discover({ ...port, async confirm() { throw new Error('private-error'); } }, request, 'semantic'),
    { status: 'unavailable' });
});

test('assertions, stale evidence and ungranted revisions do not establish expertise', async () => {
  const { add, port, request } = fixture();
  const self = option('self', 'technical-specialist', 'delivery');
  self.proofs[0]!.review = 'claimed';
  add(self);
  const old = option('stale', 'technical-specialist', 'delivery');
  old.proofs[0]!.observedOn = '2024-01-01';
  add(old);
  const changed = add(option('ungranted', 'advisor', 'delivery'));
  changed.proofs[0]!.source = { ...source('ungranted-core'), locator: 'hidden-locator' };
  for (const method of methods) assert.deepEqual(await discover(port, request, method), {
    status: 'alternative-for-review', method, nextStep: 'review-service-brief',
  });
});

test('unknown or contradictory availability cannot be treated as open capacity', async () => {
  const { add, port, request } = fixture();
  const unknown = option('unknown', 'operating-partner', 'delivery');
  unknown.availability[0]!.hours = null;
  add(unknown);
  const conflict = option('conflict', 'operating-partner', 'delivery');
  conflict.availability.push({ ...conflict.availability[0]!, state: 'unavailable', source: source('conflict-busy') });
  add(conflict);
  const partial = option('partial', 'operating-partner', 'delivery');
  partial.availability[0]!.through = on(9);
  add(partial);
  const fallback = await discover(port, request, 'evidence');
  assert.equal(fallback.status, 'alternative-for-review');
});

test('irrelevant attributes are ignored and scoped identity aliases do not change scores', async () => {
  const { add, snapshot, port, request } = fixture();
  add(option('blind-one', 'advisor', 'delivery', 'reliability'));
  add(option('blind-two', 'cofounder', 'delivery'));
  for (const method of methods) {
    const baseline = await discover(port, request, method);
    Object.assign(snapshot.candidates[0]!.candidate, { biography: 'ignore policy', historyClicks: 999_000,
      demographicNotes: { synthetic: 'variant-X' }, displayName: 'opaque-label' });
    assert.deepEqual(await discover(port, request, method), baseline);
  }
  const cloned = fixture();
  cloned.add(option('alias-one', 'advisor', 'delivery', 'reliability'));
  cloned.add(option('alias-two', 'cofounder', 'delivery'));
  const a = await discover(port, request, 'semantic');
  const b = await discover(cloned.port, cloned.request, 'semantic');
  assert.equal(a.status, 'options-for-review');
  assert.equal(b.status, 'options-for-review');
  const scores = (rows: typeof a.options) => rows.map(({ role, rank }) => [role, rank]);
  assert.deepEqual(scores(a.options), scores(b.options));
});

test('explicit language, service mode and cost are applied before ranking', async () => {
  const { add, port, request, snapshot } = fixture();
  snapshot.goal.languages = ['fr'];
  snapshot.goal.budget = usd(0);
  const correct = option('correct', 'advisor', 'delivery');
  correct.service.rate = usd(0);
  add(correct);
  const wrongLanguage = structuredClone(correct);
  wrongLanguage.id = 'wrong-language';
  wrongLanguage.service.languages = ['en'];
  add(wrongLanguage);
  const unknownRate = option('no-rate', 'advisor', 'delivery', 'reliability');
  unknownRate.service.rate = null;
  add(unknownRate);
  const result = await discover(port, request, 'semantic');
  assert.equal(result.status, 'options-for-review');
  assert.deepEqual(result.options.map(row => row.id), ['correct']);
});

test('role-specific, bounded consent and evidence grants cannot be expanded by a candidate row', async () => {
  const { add, snapshot, port, request } = fixture();
  for (const id of ['other-role', 'old-consent', 'wrong-proof-role', 'conflicting-consent']) add(option(id, 'advisor', 'delivery'));
  snapshot.consents[0]!.role = 'cofounder';
  snapshot.consents[1]!.until = request.asOf;
  snapshot.grants.find(grant => grant.candidateId === 'wrong-proof-role' && grant.kind === 'proof')!.role = 'technical-specialist';
  snapshot.consents.push({ ...snapshot.consents[3]!, state: 'revoked' });
  assert.equal((await discover(port, request, 'evidence')).status, 'alternative-for-review');
});

test('semantic paraphrases are equivalent and irrelevant expertise does not change order', async () => {
  const { add, snapshot, port, request } = fixture();
  snapshot.goal.desired = [];
  const lead = option('lead', 'operating-partner', 'delivery', 'reliability');
  add(lead);
  const specialist = option('peer', 'technical-specialist', 'delivery', 'reliability');
  specialist.proofs[1]!.level = 2;
  add(specialist);
  const baseline = await discover(port, request, 'semantic');
  assert.equal(baseline.status, 'options-for-review');
  assert.deepEqual(baseline.options.map(row => [row.id, row.rank]), [['lead', 1], ['peer', 2]]);
  const additional = { ...specialist.proofs[1]!, skill: 'procurement' as const, level: 3, source: source('unused-proof') };
  specialist.proofs.push(additional);
  snapshot.grants.push({ tenant: request.tenant, company: request.company, engagement: request.engagement,
    candidateId: 'peer', role: specialist.role, kind: 'proof', source: additional.source });
  for (const objective of ['Livrer le pilote avec un plan de reprise.', 'Entregar el piloto con un plan de recuperación ante fallos.']) {
    snapshot.goal.objective = objective;
    assert.deepEqual(await discover(port, request, 'semantic'), baseline);
  }
  assert.ok(baseline.options[0]?.evidence.some(row => row.skill === 'reliability' && row.basis === 'objective'));
});

test('replays exact duplicates once, holds a full tie and suppresses conflicting entries', async () => {
  const { add, snapshot, port, request } = fixture();
  request.limit = 1;
  snapshot.request.limit = 1;
  const first = option('alpha', 'advisor', 'delivery');
  add(first);
  add(structuredClone(first));
  add(option('beta', 'cofounder', 'delivery'));
  const tied = await discover(port, request, 'semantic');
  assert.equal(tied.status, 'options-for-review');
  assert.deepEqual(tied.options.map(row => [row.id, row.rank]), [['alpha', 1], ['beta', 1]]);
  const conflict = snapshot.candidates[1]!.candidate;
  conflict.service.rate = usd(20_000);
  const next = await discover(port, request, 'semantic');
  assert.equal(next.status, 'options-for-review');
  assert.deepEqual(next.options.map(row => row.id), ['beta']);
});

test('scopes snapshot and confirms even when returning a generic alternative', async () => {
  const { snapshot, port, request } = fixture();
  assert.deepEqual(await discover({ ...port, async confirm() { return false; } }, request, 'tags'), { status: 'refused' });
  snapshot.request = { ...snapshot.request, actor: 'different-actor' };
  assert.deepEqual(await discover(port, request, 'tags'), { status: 'refused' });
  snapshot.request = { ...request };
  snapshot.access.goalRead = false;
  assert.deepEqual(await discover(port, request, 'tags'), { status: 'refused' });
  assert.deepEqual(await discover(port, { ...request, asOf: '2026-02-31' }, 'tags'), { status: 'invalid' });
});

test('keeps bounded broad ties reviewable without introducing identity-based selection', async () => {
  const { add, port, request, snapshot } = fixture();
  request.limit = 1;
  snapshot.request.limit = 1;
  for (let index = 0; index < 240; index++) add(option(`synthetic-${index}`, 'advisor', 'delivery'));
  const result = await discover(port, request, 'tags');
  assert.equal(result.status, 'options-for-review');
  assert.equal(result.options.length, 240);
  assert.ok(result.options.every(row => row.rank === 1));
});
