import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AS_OF, current, loadLevels, status } from '../dashboard.ts';
import { levelReport, LEVELS, NOT_PROOF, parseLevels, type EvidenceItem, type LevelFile } from '../index.ts';

const good: Omit<EvidenceItem, 'requirement' | 'kind'> = { summary: 's', source: 'x', revision: 'a'.repeat(40), result: 'passed', producedBy: 'agent:a', review: { by: 'human:b', controller: 'org-b', verdict: 'accepted' }, controller: 'org-a', expiresAt: null };
/** Perfect evidence for every requirement. */
const complete = (): LevelFile => { const f = loadLevels(); return { ...f, evidence: f.requirements.map((r) => ({ ...good, requirement: r.id, kind: r.needs })) }; };
const l0 = (change: Partial<EvidenceItem>, extra: EvidenceItem[] = []) => { const f = complete(); f.evidence = [...f.evidence.map((e, i) => (i === 0 ? { ...e, ...change } : e)), ...extra]; return levelReport(f, AS_OF); };

test('the published status matches its data', () => assert.equal(readFileSync(new URL('../../../docs/qualification/STATUS.md', import.meta.url), 'utf8'), current(), 'run node bench/qualification/dashboard.ts --write'));

test('today nothing is shown, no model is qualified and no level is conferred', () => {
  const s = status();
  assert.deepEqual([s.levels.levels.map((l) => l.shown), s.levels.conferred, s.specialties.flatMap((r) => r.qualified), s.readiness.results, s.readiness.context], [[0, 0, 0, 0, 0, 0], [], [], [], 'published']);
});

test('even perfect evidence only asks a person to decide', () => {
  const r = levelReport(complete(), AS_OF);
  assert.ok(r.levels.every((l) => l.readyForDecision));
  assert.deepEqual(r.conferred, []);
});

test('a test, an issue, a merge or a self-review never counts, however often it is listed', () => {
  const many = NOT_PROOF.flatMap((kind) => Array.from({ length: 100 }, () => ({ ...good, requirement: 'rights', kind })));
  const f = { ...complete(), evidence: many };
  assert.ok(levelReport(f, AS_OF).levels.every((l) => l.shown === 0 && !l.readyForDecision));
});

test('failed, unreviewed, self-reviewed, rejected and expired evidence does not count, and blocks all higher levels', () => {
  const review = good.review!;
  for (const change of [{ result: 'failed' as const }, { result: 'inconclusive' as const }, { review: null }, { review: { ...review, by: 'agent:a' } }, { review: { ...review, controller: 'org-a' } }, { review: { ...review, verdict: 'rejected' as const } }, { expiresAt: AS_OF }]) {
    const r = l0(change);
    assert.deepEqual([r.levels[0]!.shown, r.levels.map((l) => l.readyForDecision)], [1, LEVELS.map(() => false)], JSON.stringify(change));
  }
  // A later pass does not hide a failure that is still listed.
  const f = loadLevels().requirements[0]!;
  assert.equal(l0({ result: 'failed' }, [{ ...good, requirement: f.id, kind: f.needs }]).levels[0]!.shown, 1);
});

test('the file cannot confer a level or name an unknown requirement', () => {
  const f = complete();
  assert.throws(() => parseLevels({ ...f, conferred: ['L0'] }), { code: 'LEVELS_INVALID' });
  assert.throws(() => parseLevels({ ...f, evidence: [{ ...f.evidence[0], requirement: 'other' }] }), { code: 'LEVELS_INVALID' });
  assert.throws(() => parseLevels({ ...f, requirements: f.requirements.filter((r) => r.level !== 'L5'), evidence: [] }), { code: 'LEVELS_INVALID' });
});
