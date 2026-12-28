import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONTROLS } from '../posture/index.ts';
import { emptyResponse, gradeResponse, makeResponseSet, practiceSet, responsePackets, sealKey, SKILLS, type ResponseSet, type ResponseSheet, type Skill } from './response-packets.ts';

const refuses = (code: string) => (e: unknown): boolean => (e as { code?: string }).code === code;
/** Test data. No person took part, and the choices follow a pattern and no judgement. */
const filled = (set: ResponseSet, person: string, pick: (n: number, choices: readonly string[]) => number = () => 0): ResponseSheet => ({ ...emptyResponse(set), person, isAPerson: true, wroteConnectorOrPackets: false, sawOtherAnswers: false, answers: set.packets.map((p, n) => ({ packet: p.id, answer: p.choices[pick(n, p.choices)]!, why: null })) });
test('the practice set covers every part of the rehearsal, and holds no answer', () => {
  const set = practiceSet(); assert.deepEqual(new Set(set.packets.map((p) => p.skill)), new Set(Object.keys(SKILLS))); for (const skill of Object.keys(SKILLS) as Skill[]) assert.ok(set.packets.filter((p) => p.skill === skill).length >= 3, skill);
  assert.equal(practiceSet().digest, set.digest); assert.deepEqual(Object.keys(set.packets[0]!), ['id', 'skill', 'shown', 'question', 'choices']); assert.ok(emptyResponse(set).answers.every((a) => a.answer === null));
  // A receipt shows its own status, and that can be `unknown`.
  for (const p of set.packets.filter((x) => x.skill !== 'receipt')) assert.ok(!p.choices.some((c) => p.shown.join('\n').includes(c)), `${p.id} names a choice`);
  const known = new Set(CONTROLS.map((c) => c.id)); for (const p of set.packets) for (const [, id] of p.shown.join('\n').matchAll(/finding: `([a-z_.]+)`/g)) assert.ok(known.has(id!), id);
});
test('a grade compares two people, names each difference, and says which wrong answer is dangerous', () => {
  const set = practiceSet(); const key = filled(set, 'reviewer 1'); const sealed = sealKey(key); const same = gradeResponse(set, filled(set, 'operator A'), key, sealed); assert.deepEqual([same.right, same.asked, same.answered, same.wrong], [set.packets.length, set.packets.length, set.packets.length, []]); assert.equal(same.perSkill.reduce((n, s) => n + s.right, 0), same.right);
  const other = gradeResponse(set, filled(set, 'operator A', (_n, c) => c.length - 1), key, sealed); assert.equal(other.right, 0); for (const w of other.wrong) assert.equal(w.harmful, (SKILLS[w.skill].harmful as readonly string[]).includes(w.answer!)); assert.ok(other.wrong.some((w) => w.harmful) && other.wrong.some((w) => !w.harmful));
  const open = filled(set, 'operator A'); open.answers[0]!.answer = null; const g = gradeResponse(set, open, key, sealed); assert.deepEqual([g.answered, g.wrong.length, g.wrong[0]!.harmful], [set.packets.length - 1, 1, false]); assert.deepEqual(gradeResponse(set, open, key, sealed), g);
});
test('a grade never counts by itself, and every reason is named', () => {
  const facts = practiceSet().packets.map((p) => [p.skill, p.shown] as const); const real = makeResponseSet('real', 'reviewer 2', facts); const key = filled(real, 'reviewer 1'); const sheet = filled(real, 'operator A'); const why = (s: object = {}, k: object = {}, seal?: string | null) => { const kk = { ...key, ...k }; return gradeResponse(real, { ...sheet, ...s }, kk, seal === undefined ? sealKey(kk) : seal).notCountedBecause; };
  assert.deepEqual(why(), ['THE_OWNER_DECIDES']);
  for (const [got, code] of [[why({ isAPerson: null }), 'OPERATOR_NOT_CONFIRMED_AS_A_PERSON'], [why({ person: null }), 'OPERATOR_NOT_CONFIRMED_AS_A_PERSON'], [why({ wroteConnectorOrPackets: null }), 'OPERATOR_NOT_INDEPENDENT_OR_UNKNOWN'], [why({ sawOtherAnswers: true }), 'OPERATOR_SAW_ANSWERS_OR_UNKNOWN'], [why({}, { wroteConnectorOrPackets: true }), 'KEY_NOT_INDEPENDENT_OR_UNKNOWN'], [why({}, { isAPerson: false }), 'KEY_NOT_CONFIRMED_AS_A_PERSON'], [why({}, { sawOtherAnswers: null }), 'KEY_SAW_ANSWERS_OR_UNKNOWN'], [why({}, {}, null), 'KEY_NOT_SEALED_BEFORE'], [why({}, {}, sealKey(sheet)), 'KEY_NOT_SEALED_BEFORE'], [why({ person: 'reviewer 1' }), 'OPERATOR_WROTE_THE_KEY']] as const) assert.deepEqual(got, [code, 'THE_OWNER_DECIDES'], code);
  const authored = practiceSet(); assert.deepEqual(gradeResponse(authored, filled(authored, 'a'), filled(authored, 'b'), null).notCountedBecause, ['AUTHORED_SYNTHETIC', 'NOT_REAL_EVIDENCE', 'KEY_NOT_SEALED_BEFORE', 'THE_OWNER_DECIDES']); assert.ok(gradeResponse(makeResponseSet('independent-synthetic', 'x', facts), filled(makeResponseSet('independent-synthetic', 'x', facts), 'a'), filled(makeResponseSet('independent-synthetic', 'x', facts), 'b'), null).notCountedBecause.includes('NOT_REAL_EVIDENCE'));
});
test('a changed set, a key with holes and an answer that is no choice are refused', () => {
  const set = practiceSet(); const key = filled(set, 'r'); const sheet = filled(set, 'a'); const run = (s = set, a = sheet, k = key) => () => gradeResponse(s, a, k, null); const edit = (x: ResponseSheet, act: (y: ResponseSheet) => void): ResponseSheet => { const y = structuredClone(x); act(y); return y; };
  const changed = structuredClone(set); changed.packets[0]!.shown.push('x'); assert.throws(run(changed), refuses('PACKETS_INVALID')); assert.throws(run(set, { ...sheet, set: 'x' }), refuses('OTHER_SET')); assert.throws(run(set, sheet, { ...key, set: 'x' }), refuses('OTHER_SET'));
  assert.throws(run(set, sheet, edit(key, (k) => { k.answers.pop(); })), refuses('KEY_INCOMPLETE')); assert.throws(run(set, sheet, edit(key, (k) => { k.answers[0]!.answer = null; })), refuses('KEY_INCOMPLETE'));
  for (const act of [(y: ResponseSheet) => { y.answers[0]!.answer = 'perhaps'; }, (y: ResponseSheet) => { y.answers.push(y.answers[0]!); }, (y: ResponseSheet) => { y.answers[0]!.packet = 'case-x'; }]) assert.throws(run(set, edit(sheet, act)), refuses('ANSWERS_INVALID'));
  assert.throws(() => makeResponseSet('real', 'x', []), refuses('PACKETS_INVALID')); assert.throws(() => makeResponseSet('real', 'x', [['receipt', ['a']], ['receipt', ['a']]]), refuses('PACKETS_INVALID')); assert.throws(() => makeResponseSet('real', 'x', [['toString' as Skill, ['a']]]), refuses('PACKETS_INVALID'));
});
test('the whole way at the terminal', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'response-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const file = (name: string, v: unknown): string => { const p = join(dir, name); writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); return p; };
  const packets = file('packets.json', responsePackets(['export']).text); const set = practiceSet(); assert.deepEqual(JSON.parse(responsePackets(['sheet', packets]).text), JSON.parse(JSON.stringify(emptyResponse(set))));
  const key = file('key.json', filled(set, 'r')); const sealed = responsePackets(['seal', key]).text; assert.equal(responsePackets(['grade', packets, file('a.json', filled(set, 'a')), key, sealed]).code, 0); assert.equal(responsePackets(['grade', packets, file('b.json', emptyResponse(set)), key, sealed]).code, 1);
  assert.match(responsePackets(['grade', packets, key, file('c.json', emptyResponse(set))]).text, /^KEY_INCOMPLETE/); assert.equal(responsePackets(['grade', packets]).code, 2); assert.equal(responsePackets([]).code, 2);
});
