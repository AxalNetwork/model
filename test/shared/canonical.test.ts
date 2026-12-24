import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalize, deriveId, digestOf, isUtc, ManualClock, nowUtc, sha256 } from '#shared';

test('canonical JSON matches the RFC 8785 rules', () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, 'é\n'], '\u20ac': 1, '\r': 2 }), '{"\\r":2,"a":[true,null,"é\\n"],"b":1,"€":1}');
  assert.equal(canonicalize([1e21, 1e-7, -0, 0.1, 333333333.33333329]), '[1e+21,1e-7,0,0.1,333333333.3333333]');
  assert.equal(sha256(''), 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('values without an exact JSON form are refused, not dropped', () => {
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  for (const value of [undefined, { a: undefined }, [undefined], new Array(1), NaN, Infinity, 1n, () => 1, Symbol('x'), new Date(0), new Map(), '\ud800', { '\ud800': 1 }, cycle]) assert.throws(() => canonicalize(value), { code: 'NOT_CANONICAL' });
  const shared = { x: 1 };
  assert.equal(canonicalize([shared, shared]), '[{"x":1},{"x":1}]');
});

test('derived ids separate their parts', () => {
  assert.notEqual(deriveId('task', 'ab', 'c'), deriveId('task', 'a', 'bc'));
  assert.match(deriveId('task', 'a'), /^task_[0-9a-f]{32}$/);
  assert.equal(digestOf({ a: 1, b: 2 }), digestOf({ b: 2, a: 1 }));
});

test('time is UTC, real and injected', () => {
  assert.ok(isUtc('2028-02-29T00:00:00.000Z'));
  for (const bad of ['2027-02-29T00:00:00.000Z', '2026-12-24T24:00:00.000Z', '2026-12-24T00:00:00Z', '2026-12-24T00:00:00.000+01:00', 'x']) assert.equal(isUtc(bad), false, bad);
  const clock = new ManualClock('2026-12-24T00:00:00.000Z');
  clock.advance(1500);
  assert.equal(nowUtc(clock), '2026-12-24T00:00:01.500Z');
  assert.throws(() => clock.advance(-1));
});
