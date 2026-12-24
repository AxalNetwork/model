import assert from 'node:assert/strict';
import test from 'node:test';
import { agreement, adjudicate, commitment, families, loadGates, packIssues, publishManifest, quotaIssues, splitIssues, type Grader, type LabelSheet, type PrivatePack } from '../index.ts';
import { digestOf } from '#shared';
import { CALIBRATION } from '../calibration/cases.ts';

const SALT = 'ab'.repeat(16);
const meta = { revision: 1, frozenAt: '2026-12-24T12:00:00.000Z', studioosPin: '3623f3b15ad60125d276023c5792a72af5f82527', gatesDigest: digestOf(loadGates()), outstanding: ['Independent review.'] };
const pack = (split: PrivatePack['split'], picks: number[]): PrivatePack => ({
  schemaVersion: 'axal.eval-pack/1', split, packSalt: SALT, timeBoundary: '2026-11-20T00:00:00.000Z',
  cases: picks.map((i) => {
    const c = structuredClone(CALIBRATION[i]!);
    const caseId = `${split === 'development' ? 'dev' : 'qual'}-sample-${i}`;
    return { salt: SALT, prompt: { ...c.prompt, caseId, split }, gold: { ...c.gold, caseId, family: `family-${i}` } };
  }),
});
const codes = (issues: { code: string }[]) => [...new Set(issues.map((i) => i.code))].sort();

test('the manifest binds prompt and gold, and shows neither', () => {
  const p = pack('development', [0, 1, 2]);
  const m = publishManifest(p, meta);
  assert.deepEqual(packIssues(m, p), []);
  assert.equal(m.status, 'candidate');
  const text = JSON.stringify(m);
  for (const secret of ['calibration-jobs', 'Which queue', SALT, 'family-']) assert.ok(!text.includes(secret), secret);
  const edited = structuredClone(p);
  edited.cases[0]!.gold.facts[1]!.accept = ['4'];
  assert.deepEqual(codes(packIssues(m, edited)), ['COMMITMENT_MISMATCH']);
  const short = structuredClone(p);
  short.cases.pop();
  assert.deepEqual(codes(packIssues(m, short)), ['COMMITMENT_MISMATCH', 'MISSING_CASE']);
  assert.deepEqual(codes(packIssues({ ...m, revision: 2 }, p)), ['DIGEST_MISMATCH']);
});

test('a commitment depends on its salt, and weak salts are refused', () => {
  assert.notEqual(commitment('yes', SALT), commitment('yes', 'cd'.repeat(16)));
  assert.throws(() => commitment('yes', 'abcd'));
});

test('the quota names every stratum that is short', () => {
  assert.equal(quotaIssues(publishManifest(pack('development', [0]), meta)).length, 6);
});

test('fixes that share a key are one family, transitively and in any order', () => {
  const records = [{ id: 'c', keys: ['#3'] }, { id: 'a', keys: ['#1', '#2'] }, { id: 'b', keys: ['#2', '#3'] }, { id: 'd', keys: ['#9'] }];
  const f = families(records);
  assert.deepEqual([f.get('a'), f.get('b'), f.get('c'), f.get('d')], ['family-a', 'family-a', 'family-a', 'family-d']);
  assert.deepEqual([...families(records.toReversed())].sort(), [...f].sort());
});

test('splits do not share families, oracles, prompts or time', () => {
  const [dev, qual] = [pack('development', [0, 3]), pack('qualification', [1, 2])];
  assert.deepEqual(splitIssues([dev, qual]), []);
  assert.deepEqual(codes(splitIssues([dev, pack('qualification', [3])])), ['FAMILY_OVERLAP', 'NEAR_DUPLICATE', 'SOLUTION_OVERLAP']);
  const late = structuredClone(dev);
  late.cases[0]!.gold.fixedAt = '2026-12-01T00:00:00.000Z';
  assert.deepEqual(codes(splitIssues([late, qual])), ['TIME_SPLIT_OVERLAP']);
  const leak = structuredClone(dev);
  leak.cases[1]!.prompt.task += ' See calibration-fix-7f3a.';
  const found = splitIssues([leak, qual]);
  assert.deepEqual(codes(found), ['PROMPT_LEAK']);
  assert.ok(!JSON.stringify(found).includes('7f3a'));
});

test('two graders on ten overlapping cases, with a third for disagreements', () => {
  const items = Array.from({ length: 10 }, (_, i) => `item-${i}`);
  const who = (id: string, principal = id, session = id): Grader => ({ id: `agent:${id}`, principal, session, kind: 'agent' });
  const sheet = (grader: Grader, flip: number[]): LabelSheet => ({ grader, itemsDigest: digestOf(items), labels: Object.fromEntries(items.map((x, i) => [x, (i < 6) !== flip.includes(i) ? 'supported' : 'unsupported'])) });
  const [a, b] = [sheet(who('g1'), []), sheet(who('g2'), [5, 9])];
  const r = agreement(items, a, b);
  // By hand: observed 8/10, chance 0.6*0.6 + 0.4*0.4 = 0.52, kappa = 0.28 / 0.48.
  assert.deepEqual([r.agreed, r.kappa!.toFixed(4), r.independence], [8, '0.5833', 'different_principals']);
  const rulings = { 'item-5': { label: 'supported', reason: 'The span states it.' }, 'item-9': { label: 'unsupported', reason: 'The span is about another table.' } };
  assert.equal(adjudicate(items, a, b, who('g3'), rulings).final['item-9'], 'unsupported');
  assert.throws(() => adjudicate(items, a, b, a.grader, rulings), { code: 'SELF_REVIEW' });
  assert.throws(() => adjudicate(items, a, b, who('g3'), { 'item-5': rulings['item-5'] }), { code: 'INCOMPLETE_LABELS' });
  assert.throws(() => adjudicate(items, a, b, who('g3'), { ...rulings, 'item-1': { label: 'x', reason: 'y' } }), { code: 'OUT_OF_SCOPE' });
  assert.throws(() => agreement(items, a, sheet(who('g1'), [1])), { code: 'SELF_REVIEW' });
  assert.throws(() => agreement(items, a, b, ['g2']), { code: 'SELF_REVIEW' });
  assert.equal(agreement(items, a, sheet(who('g2', 'g1', 'other'), [])).independence, 'different_sessions');
});
