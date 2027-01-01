/** The same answers as before the memory was bounded (#218), for 1,000 to 50,000 invented readings. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '../../contracts.ts';
import { eachReading, manyReadings, SHAPES, shuffled } from '../../testing/many-readings.ts';
import { examineReadings, examineStream } from '../index.ts';

/** Digests of what the version before #218 (commit bc0f139) answered for the same readings. They are never made again from the new code. */
const FROZEN: Record<string, string> = {
  'one-window 1000': '23474837f503029dcaaf054a52f480beb0b4fbde32e2b77ffb4982df7d497fcc', 'one-window 10000': '5cc7865eed11671a311e02d5aec13fdbae685ee046ebc25bc306e51bb17ef16d', 'one-window 50000': '4934fb2c9ff6e5fa5bfa7229ef01b8a214445b722fe58322fc554f042814fe49',
  'copies 1000': 'f7a8a3b89baa7fe14c67921211f093c16930f1c2dbb72aa64f76ef558703d60b', 'copies 10000': '0521e0548166791daf0e3119a82aef2efbbe7c4805e6c4fffc20dda3c317a505', 'copies 50000': 'f43ebb1607429c43eb405a590340120a56fdbb59930653eed511d175ee91e9ad',
  'many-windows 1000': '39feaa41ad6038ed5c69384804111fb1c9a03f51b2c33d821b178935affb6d00', 'many-windows 10000': '39feaa41ad6038ed5c69384804111fb1c9a03f51b2c33d821b178935affb6d00', 'many-windows 50000': '39feaa41ad6038ed5c69384804111fb1c9a03f51b2c33d821b178935affb6d00',
  'unknowns 1000': 'bdf356aec88e00b5327b4c99e41961f8da8cc91ba021d22e39a2b615ce71d828', 'unknowns 10000': '3e9e91365d1576eb02e837fe56f159366216be17afc5a8ed012ab3d99500e244', 'unknowns 50000': '07435f531bd5011411013852eaf5d14df17a3722f74555eff4c2217efbd944f2',
  'everything 1000': '553c45f80fd862e4faa8871574622845dfa8bc180139686f637a3a2698715c10', 'everything 10000': '0a760936835c665f82201c67f808dbd7cb6b464db97fcc276c9175aff865ad8f', 'everything 50000': 'f5474fbf8cde4a067ae79eb38b32671dfe2f228812f11fb9b9d529eea4798783',
};
for (const shape of SHAPES) test(`the answer for ${shape} is the frozen one: in order, shuffled and as a stream`, () => {
  for (const size of [1_000, 10_000, 50_000]) {
    const list = manyReadings(shape, size, 'environment'); const expected = `sha256:${FROZEN[`${shape} ${size}`]}`; assert.equal(digestOf(examineReadings(list)), expected); assert.equal(digestOf(examineReadings(shuffled(list, size + 1))), expected);
    const found = examineStream(() => eachReading(shape, size, 'environment')); assert.ok(found.state === 'complete' && found.readings === size); const { state, readings, ...rest } = found; assert.equal(digestOf(rest), expected);
  }
});
test('the frozen readings contain every kind of contradiction', () => {
  const found = examineReadings(manyReadings('everything', 1_000)); assert.deepEqual([...new Set(found.conflicts.map((c) => c.code))], ['LOWER_BOUND_ABOVE_VALUE', 'ONLY_LOGS_SHOW_TRAFFIC', 'PARTS_ABOVE_TOTAL', 'READS_DIFFER', 'SAME_ID_DIFFERENT_CONTENT']); assert.ok(found.copies > 0 && found.setAside.length > 0);
});
