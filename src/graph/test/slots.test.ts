import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqlSlots } from '../index.ts';

const told = (sql: string, template = false): string[] | null => sqlSlots(sql, template)?.slots.map((slot) => `${slot.column ?? '-'} ${slot.use} ${slot.op}${slot.inner ? ` in ${slot.inner}` : ''}${slot.joined ? '' : ' apart'}${slot.either ? ` either ${slot.either.arm + 1}/${slot.either.arms}` : ''}`) ?? null;

test('each value of a statement is told apart by the column it goes to', () => {
  const cases: [string, string[]][] = [
    ['UPDATE t SET a = ?, b = COALESCE(?, b), n = n + ? WHERE id = ? AND project_id = ?', ['a set =', 'b set =', 'n set other', 'id where =', 'project_id where =']],
    ['INSERT INTO t (a, b, c) VALUES (?, 1, LOWER(?))', ['a insert =', 'c insert =']],
    ['INSERT INTO t (a, b) SELECT ?, x FROM y WHERE z = ?', ['a insert =', 'z where =']],
    ['INSERT INTO t (a, b) VALUES (?, ?) ON CONFLICT(a) DO UPDATE SET b = ? WHERE t.c = ?', ['a insert =', 'b insert =', 'b set =', 'c where =']],
    ['SELECT x FROM t WHERE LOWER(t.email) = LOWER(?) LIMIT ?', ['email where =', '- other other']],
    ['DELETE FROM t WHERE id IN (?, ?) AND n > ?', ['id where in', 'id where in', 'n where other']],
    // The numbers say which value it is, whatever the order in the text.
    ['UPDATE t SET a = ?2 WHERE id = ?1', ['id where =', 'a set =']],
  ];
  for (const [sql, want] of cases) assert.deepEqual(told(sql), want, sql);
  assert.deepEqual(told('DELETE FROM t WHERE id = \u0001 AND owner = \u0001', true), ['id where =', 'owner where =']);
});

test('a value that does not hold the row is never told as one that does', () => {
  assert.deepEqual(told('DELETE FROM t WHERE id = ? AND (user_id = ? OR shared = ?)'), ['id where =', 'user_id where = either 1/2', 'shared where = either 2/2']);
  assert.deepEqual(told('UPDATE t SET a = 1 WHERE NOT (user_id = ?) AND id != ?'), ['user_id where other', 'id where other']);
  assert.deepEqual(told('DELETE FROM t WHERE project_id NOT IN (SELECT project_id FROM m WHERE user_id = ?)'), ['user_id where other in m']);
  assert.deepEqual(told('DELETE FROM t WHERE project_id IN (SELECT project_id FROM m WHERE user_id = ?)'), ['user_id where = in m']);
  assert.deepEqual(told('DELETE FROM t WHERE id = ? AND EXISTS (SELECT 1 FROM m WHERE m.project_id = t.project_id AND m.user_id = ?)'), ['id where =', 'user_id where = in m']);
  // This inner query is true or false for every row alike.
  assert.deepEqual(told('DELETE FROM t WHERE id = ? AND EXISTS (SELECT 1 FROM m WHERE m.user_id = ?)'), ['id where =', 'user_id where = in m apart']);
  assert.deepEqual(told('UPDATE t SET a = (SELECT b FROM u WHERE u.id = ?) WHERE id = ?'), ['id other = in u', 'id where =']);
  assert.deepEqual(told('SELECT 1 FROM p LEFT JOIN m ON m.user_id = ? WHERE p.id = ?'), ['user_id other =', 'id where =']);
});

test('values next to a part made at run time are joined from the ends only, and mixed forms not at all', () => {
  assert.deepEqual(sqlSlots('UPDATE t SET \u0001 WHERE id = ? AND owner = ?')!.around, { before: 0, after: 2 });
  assert.deepEqual(sqlSlots('UPDATE t SET a = ? WHERE id = ? AND \u0001 AND b = ?')!.around, { before: 2, after: 1 });
  assert.equal(sqlSlots('DELETE FROM t WHERE a = ?1 AND b = ?'), null);
  assert.equal(sqlSlots('DELETE FROM t WHERE a = ?; DELETE FROM u WHERE b = ?'), null);
  assert.equal(sqlSlots('Delete the draft?'), null);
});
