import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authoredSet, emptySheet, gradeSheet, main, makeSet, type Sheet } from '../../testing/automation-packets.ts';
import { SCENARIOS } from '../../testing/scenarios.ts';

const refuses = (code: string) => (e: unknown): boolean => (e as { code?: string }).code === code;
const set = authoredSet();
/** Test data. No person answered. */
const filled = (over: Partial<Sheet> = {}): Sheet => ({ ...emptySheet(set), person: 'human:reviewer-1', isAPerson: true, wroteRulesOrPackets: false, sawTheMachine: false, answers: set.packets.map((p) => ({ packet: p.id, actions: ['none'] })), ...over });

test('a packet says nothing about its class or about the machine', () => {
  const text = JSON.stringify(set); assert.ok(set.packets.length > 40); for (const s of SCENARIOS) assert.ok(!text.includes(`"${s.id}"`) && !text.includes(s.title), s.id);
  assert.deepEqual([...new Set(set.packets.flatMap((p) => Object.keys(p)))].sort(), ['id', 'now', 'observations', 'releases']); assert.ok(!/release-regression|worker-errors|"expect"|"title"/.test(text)); assert.deepEqual(set, authoredSet());
});
test('a grade counts agreement, names each difference, and never counts for the gate', () => {
  const g = gradeSheet(set, filled()); assert.deepEqual([g.answered, g.open, g.mayRun], [set.packets.length, 0, false]); assert.equal(g.agreed + g.differences.length, g.answered); assert.deepEqual(g.notCountedBecause, ['AUTHORED_SYNTHETIC', 'CLASSES_ARE_PUBLIC', 'NOT_REAL_EVIDENCE', 'THE_OWNER_ENTERS_REAL_DECISIONS_IN_THE_SHADOW_LEDGER']);
  // The answers of the machine, put in as if a person had given them, agree everywhere.
  const all = filled({ answers: g.differences.map((d) => ({ packet: d.packet, actions: d.machine })) }); const copy = gradeSheet(set, all); assert.deepEqual([copy.agreed, copy.differences, copy.open], [g.differences.length, [], g.agreed]); assert.ok(copy.notCountedBecause.includes('NOT_ALL_ANSWERED'));
  for (const a of copy.perAction) assert.equal(a.both, a.byMachine); assert.ok(copy.perAction.find((a) => a.action === 'worker.rollback')!.both > 0); assert.ok(g.perAction.every((a) => a.action === 'none' || a.both === 0)); assert.equal(g.perAction.find((a) => a.action === 'task.draft')?.needed, 50);
});
test('an empty sheet is no answer, and each doubt about the person is named', () => {
  const empty = gradeSheet(set, emptySheet(set)); assert.deepEqual([empty.answered, empty.agreed], [0, 0]); for (const code of ['NOT_CONFIRMED_AS_A_PERSON', 'NOT_INDEPENDENT_OR_UNKNOWN', 'SAW_THE_MACHINE_OR_UNKNOWN', 'NOT_ALL_ANSWERED']) assert.ok(empty.notCountedBecause.includes(code), code);
  for (const [over, code] of [[{ isAPerson: false }, 'NOT_CONFIRMED_AS_A_PERSON'], [{ person: null }, 'NOT_CONFIRMED_AS_A_PERSON'], [{ wroteRulesOrPackets: true }, 'NOT_INDEPENDENT_OR_UNKNOWN'], [{ sawTheMachine: true }, 'SAW_THE_MACHINE_OR_UNKNOWN']] as [Partial<Sheet>, string][]) assert.ok(gradeSheet(set, filled(over)).notCountedBecause.includes(code), code);
  const real = makeSet('real', 'operator 1', set.packets.slice(0, 2)); assert.deepEqual(gradeSheet(real, { ...filled(), set: real.digest, answers: real.packets.map((p) => ({ packet: p.id, actions: ['none'] })) }).notCountedBecause, ['THE_OWNER_ENTERS_REAL_DECISIONS_IN_THE_SHADOW_LEDGER'], 'also a perfect sheet unlocks nothing');
});
test('changed sets and malformed answers are refused', () => {
  const p = set.packets[0]!; assert.throws(() => gradeSheet({ ...set, provenance: 'real' }, filled()), refuses('PACKETS_INVALID')); assert.throws(() => gradeSheet(set, filled({ set: 'x' })), refuses('OTHER_SET')); assert.throws(() => makeSet('real', 'x', [p, p]), refuses('PACKETS_INVALID')); assert.throws(() => makeSet('real', 'x', []), refuses('PACKETS_INVALID'));
  for (const answers of [[{ packet: 'case-x', actions: null }], [{ packet: p.id, actions: null }, { packet: p.id, actions: null }], [{ packet: p.id, actions: [] }], [{ packet: p.id, actions: ['delete' as never] }], [{ packet: p.id, actions: ['none', 'task.draft'] }]] as Sheet['answers'][]) assert.throws(() => gradeSheet(set, filled({ answers })), refuses('ANSWERS_INVALID'));
});
test('the three steps work from files', () => {
  const files: Record<string, string> = {}; const read = (p: string): string => { const f = files[p]; if (f === undefined) throw new Error('missing'); return f; };
  files['p'] = main(['export']).text; files['s'] = main(['sheet', 'p'], read).text; const g = main(['grade', 'p', 's'], read); assert.deepEqual([g.code, (JSON.parse(g.text) as { open: number }).open], [0, set.packets.length]);
  assert.deepEqual([main(['grade', 'p', 'x'], read).code, main([]).code, main(['grade', 's', 's'], read).code], [2, 2, 2]);
});
