import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import type { Citation } from '../../retrieval/index.ts';
import { evidenceNovelty, independentSources, type Rests } from '../independence.ts';

const FACT = 'The invented relay stops after five deliveries and parks the message for a person to read.';
const rest = (id: string, quote: string, passage = quote, over: Partial<Citation> = {}): Rests => ({ passage, citation: { chunkId: `c-${id}`, sourceId: `s-${id}`, lane: 'research', revision: 'r1', locator: { kind: 'lines', start: 1, end: 1 }, quote, chunkDigest: digestOf(passage), rightsKey: 'k', fileDigest: digestOf(['file', id]), ...over } });
const count = (...r: Rests[]) => { const n = independentSources(r); assert.equal(independentSources([...r].reverse()), n, 'the order does not matter'); return n; };

test('one text counts once, however it was cut, named or wrapped', () => {
  const a = rest('a', FACT, `Limits. ${FACT} Nobody has changed this since.`);
  assert.equal(count(), 0);
  assert.equal(count(a), 1);
  assert.equal(count(a, rest('b', FACT)), 1, 'the same words');
  assert.equal(count(a, rest('b', 'stops after five deliveries and parks the message for a person', `A digest of other notes: ${FACT}`)), 1, 'cut in another place');
  assert.equal(count(a, rest('b', `In short: ${FACT.toUpperCase().replace(' after', ',\n after')}`)), 1, 'other case, signs and line ends');
  assert.equal(count(a, rest('a', 'Another sentence from the same document, about something else.', undefined, { fileDigest: digestOf('a later version') })), 1, 'the same document');
  assert.equal(count(rest('a', 'five deliveries', 'The first text says five deliveries.'), rest('b', 'Five deliveries', 'We saw five deliveries and no more.')), 1, 'the same few words prove one thing once');
  const before = 'One team wrote about invoices, holidays and the colour of the door for many lines.', after = 'Another team wrote about parking, lunch and the noise of the fans for many lines.';
  assert.equal(count(rest('a', FACT, `${before} ${FACT}`), rest('b', 'parks the message for a person to read', `${FACT.slice(0, -1)}, and ${after}`)), 1, 'a copied sentence between other text');
  assert.equal(count(rest('a', FACT, `${before} ${FACT}`), rest('b', after, `${FACT} ${after}`)), 1, 'the copy is there, though the second reader quoted another line');
  assert.equal(count(a, rest('b', 'Another sentence from the same bytes, about something else entirely.', undefined, { fileDigest: a.citation.fileDigest })), 1, 'the same bytes');
  // The quoted words differ, but both stand in one copied paragraph.
  const paragraph = `${FACT} Before that change it tried for a whole day and filled the queue with old work.`;
  assert.equal(count(rest('a', 'stops after five deliveries', paragraph), rest('b', 'filled the queue with old work', paragraph)), 1);
  // A copy of a copy: the first and the last share nothing, the middle one joins them.
  const one = 'Alpha pays the fee in March of each year without any reminder.', two = 'Beta receives a written notice thirty days before the term ends.';
  assert.equal(count(rest('a', one), rest('b', `${one} ${two}`), rest('c', two)), 1);
  assert.equal(count(rest('a', one), rest('c', two), rest('b', `${one} ${two}`)), 1);
});

test('texts written apart stay apart, also when they agree or share a few words', () => {
  assert.equal(count(rest('a', FACT), rest('b', 'After the fifth attempt a message is put aside, so that somebody can look at it.')), 2);
  assert.equal(count(rest('a', 'Limit: five deliveries.'), rest('b', 'five deliveries', 'We counted five deliveries before the relay gave up on the message.')), 2);
  assert.equal(count(rest('a', 'The relay stops after five deliveries, and an operator reads the log on the next morning.'), rest('b', 'The relay stops after five deliveries because the provider charges for each of them.')), 2, 'one shared phrase is no copy');
  assert.equal(count(rest('a', FACT), rest('b', FACT), rest('c', 'After the fifth attempt a message is put aside, so that somebody can look at it.')), 2);
});

test('paired novelty reports copied passages as shared and keeps unique evidence on either arm', () => {
  const basis = rest('first', FACT), copy = rest('copy', 'stops after five deliveries and parks the message', `Overview. ${FACT}`);
  const onlyOne = rest('only-one', 'The upstream sender opens a new connection every minute until the end of the observation.');
  const onlySeveral = rest('only-several', 'Regional switches retain delivery receipts in separate encrypted storage for thirty days.');
  assert.deepEqual(evidenceNovelty([basis, onlyOne], [copy, onlySeveral, basis]), {
    shared: 1, onlyOne: 1, onlySeveral: 1, copiedOrRepeated: { one: 0, several: 1 },
  });
});
