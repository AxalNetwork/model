import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkBlocks, sha256, type Block } from '../../intake/index.ts';
import { ask, EvidenceStore, type Answer } from '../index.ts';
import { bestRow, columnsOf, sameTable } from '../quote.ts';
import { build, corpus, decide, PURPOSE, reader } from './corpus.ts';
import { studio } from './venture.ts';

const NAMES = ['Alder', 'Birch', 'Cedar', 'Elm', 'Fir', 'Hazel', 'Juniper', 'Larch', 'Maple', 'Oak', 'Pine', 'Rowan', 'Spruce', 'Willow', 'Yew', 'Aspen', 'Beech', 'Linden', 'Poplar', 'Sorrel'], NOTE = 'closed to new investors, with a side letter for early backers';
/** An invented table of 60 rows, long enough to be cut into several passages. */
const ROWS = NAMES.flatMap((n, i) => ['North', 'South', 'West'].map((s, j) => [`${n} ${s}`, `${1 + (i % 3)}.${j + 1}%`, `${15 + (i % 5)}%`, `${2019 + j + (i % 4)}`, NOTE]));
const TEXT = ['# Funds', '', '| Fund | Management fee | Carried interest | Vintage | Notes |', '|---|---|---|---|---|', ...ROWS.map((r) => `| ${r.join(' | ')} |`), '', '## Meetings', '', 'Early backers meet the committee in March.'].join('\n');
const { options } = build(':memory:', [{ id: 'funds', lane: 'research', title: 'Funds', text: TEXT }]);
const quotes = (a: Answer) => a.claims.flatMap((c) => c.citations.map((x) => x.quote)).join('\n');

test('each row of a long table answers for itself, also where the table was cut', async () => {
  // A shorter table keeps its header row in the quote, where the column names could outweigh the row.
  const few = ROWS.slice(0, 36).map((r) => [r[0]!, r[1]!, r[2]!, NOTE]), short = ['# Funds', '', '| Fund | Management fee | Carried interest | Notes |', '|---|---|---|---|', ...few.map((r) => `| ${r.join(' | ')} |`)].join('\n');
  for (const [rows, o] of [[ROWS, options], [few, build(':memory:', [{ id: 'funds', lane: 'research', title: 'Funds', text: short }]).options]] as const) for (const column of ['management fee', 'carried interest']) for (const r of rows) {
    const a = await ask(`What is the ${column} of ${r[0]}?`, o);
    assert.equal(a.status, 'answered', `${column} of ${r[0]}`);
    assert.ok(quotes(a).includes(`| ${r[0]} | ${r[1]} | ${r[2]} |`), `${column} of ${r[0]}`);
  }
});

test('a row or a column that the table does not have is not made up, and prose beside it still answers', async () => {
  for (const q of ['What is the management fee of Walnut North?', 'What is the hurdle rate of Elm South?']) assert.equal((await ask(q, options)).status, 'abstained', q);
  // Rows of the table hold some of these words too. A passage without a table is not measured by them.
  assert.match(quotes(await ask('When do early backers meet the committee?', options)), /in March/);
});

test('a better row in another document does not silence this one', async () => {
  // The same columns, and a row with more words of the question. Two documents disagree, and a reader has to see both.
  const terms = '# Terms\n\n| Fund | Management fee | Carried interest | Vintage | Notes |\n|---|---|---|---|---|\n| Rowan South | 9.9% | 18% | 2021 | management fee under review |';
  const a = await ask('What is the management fee of Rowan South?', build(':memory:', [{ id: 'funds', lane: 'research', title: 'Funds', text: TEXT }, { id: 'terms', lane: 'research', title: 'Terms', text: terms }]).options);
  assert.deepEqual([a.reason, a.conflicts.map((c) => [c.a.sourceId, c.b.sourceId].sort())], ['conflicting_evidence', [['funds', 'terms']]]);
});

test('another table of the same document does not silence this one', async () => {
  // In studio a, the table of Workers holds more words of this question in one row than the table of queues, which has the figure and contradicts the guide.
  const { options: o } = studio('a'), a = await ask('How often is an intake-events message retried before it goes to the dead letter queue?', o);
  assert.deepEqual([a.status, a.reason, a.conflicts.map((c) => [c.a.sourceId, c.b.sourceId])], ['abstained', 'conflicting_evidence', [['v-queue-runbook', 'v-worker-inventory']]]);
});

test('each row of a sheet or a Word table answers for itself, also where it was cut', async () => {
  // A reader of sheets puts the column names beside every value, so all rows share the words of the question.
  const names = ['Fund', 'Quarter', 'Monthly burn', 'Reserve'], rows = NAMES.slice(0, 15).flatMap((n, i) => ['first', 'second', 'third', 'fourth'].map((q, j) => [n, `${q} quarter`, `${120 + i * 7 + j * 3},000`, `${6 + ((i * 5 + j) % 19)} months`])), heading = ['Reports'];
  const blocks: Block[] = rows.map((r, i) => ({ text: r.map((v, c) => `${names[c]}: ${v}`).join(' | '), heading, locator: { kind: 'range', tab: 'Reports', range: `A${i + 2}:D${i + 2}` } }));
  // In a Word file nothing but the later passages tells that the first line holds the column names.
  const line = (r: string[]) => r.join(' | '), at = (i: number) => ({ kind: 'section' as const, heading: '', start: i, end: i });
  const word: Block[] = [{ text: 'This table lists what each fund reported. Figures are in euros.', heading, locator: at(1) }, { text: line(names), heading, locator: at(2) }, ...rows.map((r, i): Block => ({ text: line(r), heading, locator: at(i + 3), columns: line(names) }))];
  for (const [kind, all, first] of [['sheet', blocks, 0], ['word', word, 2]] as const) {
    const store = new EvidenceStore(':memory:'); store.putDecisions(decide('src_costs', 'r1'));
    store.putSource({ rightsKey: 'src_costs', sourceId: 'costs', lane: 'research', scope: 'engineering', revision: 'r1', contentDigest: sha256('costs'), title: 'Fund reports', reliability: 60, observedAt: '2026-01-15T11:58:00Z', chunks: chunkBlocks([...all], { sourceKey: 'costs', revision: 'r1' }) }, { purpose: PURPOSE, now: '2026-01-15T00:00:00Z', ledger: [] });
    const wrong: string[] = [];
    for (const [i, r] of rows.entries()) {
      const a = await ask(`What was the monthly burn of ${r[0]} in the ${r[1]}?`, { store, reader, now: () => corpus.now, ledger: () => [] });
      if (a.status !== 'answered' || !quotes(a).includes(all[i + first]!.text)) wrong.push(`${r[0]} ${r[1]}: ${a.reason}`);
    }
    assert.deepEqual(wrong, [], kind);
  }
});

test('a quote that starts at a table takes its column names in', async () => {
  assert.match(quotes(await ask('What percentage of salary does the company pay into the pension?', studio('b').options)), /^(?!\| ?---)[\s\S]*\| Benefit \| What you get \| From when \|\n/);
});

test('pieces of one table are known by their column names, and a header row is no answer', () => {
  const first = { heading: ['Funds'], text: '| Fund | Fee |\n|---|---|\n| Alder | 1% |' }, next = { heading: ['Funds', '| Fund | Fee |'], text: '| Birch | 2% |' }, other = { heading: ['Funds', '| Fund | Owner |'], text: '| Alder | Ada |' }, prose = { heading: ['Funds'], text: 'Fund Alder is closed.' };
  assert.deepEqual([[first, next], [next, first], [next, next], [first, other], [other, next], [first, prose], [next, prose], [prose, prose]].map(([a, b]) => sameTable(a!, b!)), [true, true, true, false, false, false, false, false]);
  const at = (tab: string) => ({ heading: [tab], text: 'Fund: Alder | Fee: 1%', locator: { kind: 'range' as const, tab, range: 'A2:B2' } });
  assert.deepEqual([sameTable(at('Fees'), at('Fees')), sameTable(at('Fees'), at('Costs')), sameTable(at('Fees'), first)], [true, false, false]);
  const weights = new Map([['fund', 1], ['fee', 1], ['alder', 3]]);
  assert.deepEqual([bestRow('fee fund', first.text, weights), bestRow('alder fee', first.text, weights), bestRow('alder', prose.text, weights)], [0, 3, 0]);
  // Without a rule under it, the header is known from the passages that carry it.
  const top = { heading: ['Funds'], text: 'Fund | Fee\n\nAlder | 1%' }, later = { heading: ['Funds', 'Fund | Fee'], text: 'Birch | 2%' };
  assert.deepEqual([columnsOf(top, [prose, later]), columnsOf(later, [later]), columnsOf(prose, [later]), columnsOf(top, [prose]), columnsOf({ ...later, text: 'Fund | Fee\n\nBirch | 2%' }, [later])], ['Fund | Fee', null, null, null, null]);
});
