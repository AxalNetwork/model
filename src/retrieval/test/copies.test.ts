import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutCopies } from '../copies.ts';
import { filterOf } from '../ask.ts';
import { DEFAULT_STRATEGY, find, STRATEGIES } from '../find.ts';
import type { Hit } from '../store.ts';
import { withdraw } from './corpus.ts';
import { archive } from './venture.ts';

const hit = (chunkId: string, text: string) => ({ chunkId, text }) as unknown as Hit, ids = (l: Hit[]) => l.map((h) => h.chunkId);
const REPORT = (name: string, n: number) => `${name} monthly report. The runway of the company was ${n} months at the end of the period, and the runway is reviewed by the board.`;
test('reports from one template keep their best few, in order, and everything else stays', () => {
  const list = [hit('a', REPORT('Osprane', 7)), hit('x', 'The board looks at the runway before it agrees to any new hire in the team.'), hit('b', REPORT('Tarvo', 19)), hit('c', REPORT('ÉLAN2', 1200)), hit('d', REPORT('Quillmark', 4)), hit('y', 'Runway: 12.'), hit('z', 'Runway: 14.'), hit('w', 'Runway: 15.'), hit('v', 'Runway: 16.')];
  assert.deepEqual(ids(withoutCopies(list, 99, 2)), ['a', 'x', 'b', 'y', 'z', 'w', 'v']);
  assert.deepEqual(ids(withoutCopies(list, 3, 2)), ['a', 'x', 'b']); assert.deepEqual(ids(withoutCopies(list, 99, 9)), ids(list)); assert.deepEqual(withoutCopies([], 5, 1), []);
});
test('one other word makes another form, and a day of the month does not', () => {
  assert.equal(withoutCopies(['1st', '22nd', '4th'].map((d) => hit(d, `The report is due on the ${d} of the month, and the board reads it a week later.`)), 9, 1).length, 1);
  assert.equal(withoutCopies([hit('a', REPORT('Osprane', 7)), hit('b', REPORT('Osprane', 7).replace('is reviewed', 'is not reviewed'))], 9, 1).length, 2);
});

const doc = (id: string, title: string, text: string) => ({ id, title, text, scope: 'venture' });
const NAMES = ['Arv', 'Bel', 'Cor', 'Dun', 'Elm', 'Fos', 'Gil', 'Hax', 'Ivo', 'Jun'].flatMap((a) => ['ane', 'eck', 'ibo', 'oth', 'ure', 'yst', 'and', 'ert', 'isk', 'ond', 'ulm', 'arc', 'esh', 'int', 'opt', 'usk', 'alt', 'erd'].map((b) => a + b));
const DOCS = [doc('rule', 'Reserve policy', 'If the money runs short, the partners meet within a week, before anybody writes to the investors or changes the budget of the venture, and one of them keeps the notes.\n'), ...NAMES.map((n, i) => doc(`rep-${i}`, `${n} report`, `${REPORT(n, i + 3)} What the partners do when a company has little runway left is in the policy.\n`)),
  // So that the words of the reports are not in every document, which would make them worthless.
  ...Array.from({ length: 200 }, (_, i) => doc(`shelf-${i}`, `Shelf ${i}`, `Shelf ${i} holds ${i + 2} crates of plums.\n`))];
test('the one document that differs is found behind 180 reports, and a report that is named stays first', async () => {
  const a = archive(DOCS), f = filterOf(a.options), of = async (q: string, s: keyof typeof STRATEGIES) => (await find(q, f, { store: a.store, strategy: STRATEGIES[s] })).candidates.map((c) => c.hit.sourceId);
  const q = 'What do the partners do when a company has little runway left?';
  // Not even among the 150 passages that are ranked.
  assert.ok(!(await find(q, f, { store: a.store, strategy: STRATEGIES.stated }, 999)).candidates.some((c) => c.hit.sourceId === 'rule'));
  assert.ok(!(await of(q, 'stated')).includes('rule')); assert.ok((await of(q, 'spread')).slice(0, 5).includes('rule'));
  assert.equal((await of('What was the runway of Gilopt?', 'spread'))[0], `rep-${NAMES.indexOf('Gilopt')}`);
  // A source that was withdrawn takes no place and is not named.
  const gone = withdraw(a.state.ledger, 'src_rule'), after = await find(q, { ...f, ledger: gone }, { store: a.store, strategy: STRATEGIES.spread });
  assert.ok(after.candidates.length > 0 && !after.candidates.some((c) => c.hit.sourceId === 'rule')); a.store.close();
});
test('it is off unless it is asked for', () => { assert.equal(DEFAULT_STRATEGY.copies, undefined); });
