/** What closes an incident after a change that did not help, or that was taken back (#36, #40). All synthetic. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toUtc } from '#shared';
import type { Verdict } from '../index.ts';
import { approved, desk, regression } from '../../testing/drills.ts';

const HOUR = 3_600_000;

test('after a change that did not help, a good hour still has to be about the live deployment', async () => {
  const d = desk(); const { s, e } = await approved(d); await s.execute(e.episode); d.clock.advance(3 * HOUR);
  const bad = d.later(900); const failed = s.verify(e.episode, bad.verdicts, bad.releases); assert.deepEqual([failed.state, failed.reason], ['blocked', 'NOT_REPAIRED']);
  // The hour that was seen to be bad does not become good because somebody reads it once more.
  const again = d.later(5); assert.deepEqual(s.recovery(e.episode, again.verdicts, again.releases).alarms.map((a) => a.reason), ['NO_LATER_WINDOW']); assert.equal(s.verify(e.episode, again.verdicts, again.releases).state, 'blocked');
  d.clock.advance(HOUR); const next = d.later(5); const without = s.recovery(e.episode, next.verdicts, {});
  assert.deepEqual([without.state, without.release], ['unproven', { state: 'unbound', reason: 'history_unknown' }], 'something was changed, so it is not "not needed"'); assert.equal(s.verify(e.episode, next.verdicts, {}).state, 'blocked');
  assert.equal(s.recovery(e.episode, next.verdicts, next.releases).release.state, 'bound'); assert.equal(s.verify(e.episode, next.verdicts, next.releases).state, 'closed');
});

test('a change that was taken back is a change as well', async () => {
  const d = desk(); d.platform.unhealthy.add(d.good); const { s, e } = await approved(d); d.clock.advance(1_000); d.platform.beforeRead.set(d.platform.reads + 3, () => { d.clock.advance(20_000); }); const start = d.clock.nowMs();
  for (let i = 0; i < 6 && s.get(e.episode).state !== 'blocked'; i += 1) { await s.execute(e.episode); if (s.get(e.episode).state !== 'blocked') d.clock.advance(130_000); }
  const end = s.get(e.episode); assert.equal(end.state, 'blocked'); assert.equal(d.engine().result(end.plan!.id).state, 'recovered'); assert.ok(Date.parse(end.executedAt!) >= start + 20_000, 'the time of the end counts, not that of the start');
  d.clock.advance(3 * HOUR); const good = d.later(5); assert.deepEqual(s.recovery(e.episode, good.verdicts, {}).release, { state: 'unbound', reason: 'history_unknown' }); assert.equal(s.verify(e.episode, good.verdicts, {}).state, 'blocked');
  assert.equal(s.verify(e.episode, good.verdicts, good.releases).state, 'closed');
});

test('a change that was refused before it was sent changed nothing, so no deployment is asked for', async () => {
  const d = desk(); const { s, e } = await approved(d); d.platform.state.routes = ['elsewhere.example.test/*']; await s.execute(e.episode); const end = s.get(e.episode);
  assert.deepEqual([end.state, end.reason, d.engine().result(end.plan!.id).state, d.platform.applied.length], ['blocked', 'STALE_STATE', 'refused', 0]);
  d.clock.advance(3 * HOUR); const good = d.later(5); assert.deepEqual(s.recovery(e.episode, good.verdicts, {}).release, { state: 'not_needed' }); assert.equal(s.verify(e.episode, good.verdicts, {}).state, 'closed');
});

test('an open incident remembers the last bad hour that it was shown', () => {
  const d = desk(); const s = d.open(); const [e] = s.take(regression()); d.clock.advance(3 * HOUR); const bad = d.later(900); const hour = bad.verdicts[0]!.window;
  const seen = s.verify(e!.episode, bad.verdicts); assert.equal(seen.state, 'open'); assert.deepEqual(seen.incident.alarms.map((a) => a.until), [hour.to]);
  assert.equal(s.verify(e!.episode, d.later(5).verdicts).state, 'open'); d.clock.advance(HOUR); assert.equal(s.verify(e!.episode, d.later(5).verdicts).state, 'closed');
});

test('an alarm that another process reports while one looks is not lost', () => {
  for (const errors of [5, 900]) {
    const d = desk(); const [s, other] = [d.open(), d.open()]; const [i] = regression(); const [e] = s.take([i!]); d.clock.advance(3 * HOUR); const { verdicts } = d.later(errors); const cpu = { ...i!.alarms[0]!, rule: 'worker.cpu' }; const later = { ...i!.alarms[0]!, until: toUtc(d.clock.nowMs() + HOUR) };
    // The other process speaks at the moment in which this one judges the evidence.
    let spoken = false; const slow = new Proxy(verdicts, { get: (list, key, self) => { if (!spoken) { spoken = true; other.take([{ ...i!, alarms: [cpu, later] }]); } return Reflect.get(list, key, self) as unknown; } }) as readonly Verdict[];
    const end = s.verify(e!.episode, slow); assert.equal(end.state, 'open'); assert.deepEqual(end.incident.alarms.map((a) => [a.rule, a.until]), [['worker.cpu', cpu.until], ['worker.error_share', later.until]]); assert.equal(end.repeats, 1);
  }
});

test('normal observations cannot close an operation that needs a person to reconcile its effects', async () => {
  const d = desk(); const { s, e } = await approved(d);
  // The write lands and a different writer changes the target before the read-back.
  const apply = d.platform.apply.bind(d.platform);
  d.platform.apply = async (...args) => {
    const result = await apply(...args);
    d.platform.state.routes = ['other.example.test/*'];
    return result;
  };
  await s.execute(e.episode);
  const end = s.get(e.episode);
  assert.equal(d.engine().result(end.plan!.id).state, 'needs_person');
  d.clock.advance(3 * HOUR);
  const later = d.later(5);
  const recovery = s.recovery(e.episode, later.verdicts, later.releases);
  assert.equal(recovery.state, 'unproven');
  assert.ok(recovery.reasons.includes('operation: NEEDS_PERSON'));
  assert.equal(s.verify(e.episode, later.verdicts, later.releases).state, 'blocked');
});
