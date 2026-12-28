/** Conflicts between readings (#138): copies, order, scope, sampling and size. All numbers are invented. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { manyReadings, SHAPES, shuffled } from '../../testing/many-readings.ts';
import { NOW, point } from '../../testing/scenarios.ts';
import { conflictsOf, examineReadings, examineStream, seal, toEvidence, unknown, type Observation } from '../index.ts';
import { toUtc } from '../../contracts.ts';

type Over = Partial<Parameters<typeof point>[0]>;
const metric = (name: string, value: number | Observation['value'], over: Over = {}): Observation => point({ signal: 'worker.invocations', metric: name, resource: 'site-dev', value, ...over });
const part = (status: string, n: number, over: Over = {}): Observation => metric('requests', n, { labels: { status }, ...over });
const log = (name: string, value: number, over: Over = {}): Observation => point({ signal: 'worker.log_errors', metric: name, resource: 'site-dev', value, unit: 'events', ...over });
/** The same question, asked again later. */
const reread = (o: Observation, minutes: number, value: Observation['value'] = o.value): Observation => { const { schemaVersion, id, ...draft } = o; return seal({ ...draft, value, freshness: { ...o.freshness, readAt: toUtc(NOW + minutes * 60_000) } }); };
const copy = (o: Observation): Observation => structuredClone(o);
const codes = (list: Observation[]): string[] => conflictsOf(list).map((c) => c.code);

test('a part that arrives twice is counted once', () => {
  const read = [metric('requests', 1_000), part('success', 900), part('scriptThrewException', 100)];
  assert.deepEqual(codes([...read, copy(read[1]!)]), []);
  assert.deepEqual(codes([...read, copy(read[2]!), copy(read[2]!), copy(read[0]!)]), []);
  assert.deepEqual(codes([...read, { ...copy(read[1]!), id: 'obs_renamed' }]), [], 'a copy under another name is still one measurement');
  assert.deepEqual(codes([metric('requests', 1_000), part('success', 900), part('scriptThrewException', 200)]), ['PARTS_ABOVE_TOTAL'], 'a real excess is still found');
  assert.equal(examineReadings([...read, copy(read[1]!)]).copies, 1);
});
test('the first match does not decide: zero and nonzero reads beside a log', () => {
  const zero = metric('requests', 0); const later = reread(zero, 5, { state: 'observed', value: 7 }); const events = log('log_events', 40);
  const expected = conflictsOf([zero, later, events]);
  assert.deepEqual(expected.map((c) => [c.code, c.observations]), [['ONLY_LOGS_SHOW_TRAFFIC', [events.id, zero.id].sort()], ['READS_DIFFER', [later.id, zero.id].sort()]]);
  for (const list of [[later, zero, events], [events, later, zero], [zero, events, later]]) assert.deepEqual(conflictsOf(list), expected);
  const none = reread(events, 5, { state: 'observed', value: 0 }); for (const list of [[zero, none, events], [events, none, zero]]) assert.ok(codes(list).includes('ONLY_LOGS_SHOW_TRAFFIC'), 'an empty log read does not hide the full one');
});
test('two totals in one read: only an excess over both is an excess', () => {
  const totals = [metric('requests', 100), { ...metric('requests', 1_000), id: 'obs_other_total' }]; const parts = [part('success', 90), part('scriptThrewException', 90)];
  for (const list of [[...totals, ...parts], [...parts, ...totals.toReversed()]]) assert.deepEqual(codes(list), ['READS_DIFFER'], 'the totals differ, and that is what is known');
  assert.deepEqual(codes([...totals, ...parts, part('canceled', 900)]), ['PARTS_ABOVE_TOTAL', 'READS_DIFFER']);
});
test('one identifier with two contents is a conflict of its own', () => {
  const a = metric('errors', 3); const b = { ...copy(a), value: { state: 'observed' as const, value: 300 } };
  const [found, ...rest] = conflictsOf([a, b]); assert.deepEqual([found?.code, found?.certainty, found?.observations, rest.length], ['SAME_ID_DIFFERENT_CONTENT', 'contradiction', [a.id], 0]);
  assert.deepEqual(conflictsOf([b, a, copy(a)]), conflictsOf([a, b]));
  assert.deepEqual(codes([a, { ...copy(a), resource: { ...a.resource, environment: 'production' } }]), ['SAME_ID_DIFFERENT_CONTENT'], 'also when only the environment differs');
  assert.deepEqual(codes([a, { ...copy(a), value: unknown('gaps', 9) }]), ['SAME_ID_DIFFERENT_CONTENT'], 'a number and a gap');
  assert.deepEqual(codes([a, b, reread(a, 5, { state: 'observed', value: 4 })]), ['READS_DIFFER', 'SAME_ID_DIFFERENT_CONTENT'], 'another read is still compared');
  const { schemaVersion, id, ...rest2 } = copy(a); assert.deepEqual(codes([a, { ...rest2, id, schemaVersion }]), [], 'the order of the fields is no content');
});
test('two places are never compared, however similar their names are', () => {
  const zero = metric('requests', 0);
  for (const over of [{ resource: 'site-dev-2' }, { resource: 'site' }, { account: 'dev-account-2' }, { environment: 'staging' as const }, { hoursAgo: 2 }]) {
    assert.deepEqual(codes([zero, metric('requests', 9, over), log('log_events', 40, over), log('error_events', 4, over)]), [], JSON.stringify(over));
    assert.deepEqual(codes([metric('requests', 100), part('success', 90), part('success', 90, over), part('canceled', 90, over)]), [], JSON.stringify(over));
  }
  const queue = { ...metric('requests', 9), id: 'obs_kind', resource: { ...zero.resource, kind: 'queue' as const } }; assert.deepEqual(codes([zero, queue]), [], 'another kind with the same alias');
});
test('estimates may differ, and prove less than a count', () => {
  const sampling = { state: 'sampled' as const, interval: 10 }; const few = metric('requests', 900, { sampling });
  assert.deepEqual(codes([few, reread(few, 5, { state: 'observed', value: 1_000 }), reread(metric('requests', 950), 9)]), [], 'one count beside two estimates');
  assert.deepEqual(codes([metric('requests', 100), part('success', 90), part('canceled', 90, { sampling })]), [], 'an estimate is no part of a count');
  assert.deepEqual(conflictsOf([metric('requests', 0, { sampling }), log('log_events', 40)]).map((c) => [c.code, c.certainty]), [['ONLY_LOGS_SHOW_TRAFFIC', 'hint']], 'a sample can miss everything');
});
test('unknown is not zero, and its lower bound counts only upwards', () => {
  assert.deepEqual(codes([metric('requests', unknown('no_rows')), log('log_events', 40)]), []); assert.deepEqual(codes([metric('requests', unknown('gaps', 0)), log('log_events', 40)]), []);
  assert.deepEqual(codes([metric('requests', 0), { ...log('log_events', 0), value: unknown('gaps', 3) }]), ['ONLY_LOGS_SHOW_TRAFFIC']); assert.deepEqual(codes([metric('requests', 0), { ...log('log_events', 0), value: unknown('gaps') }]), []);
  const value = metric('errors', 5); assert.deepEqual(codes([value, reread(value, 5, unknown('gaps', 9))]), ['LOWER_BOUND_ABOVE_VALUE']); assert.deepEqual(codes([value, reread(value, 5, unknown('gaps', 5)), reread(value, 6, unknown('gaps'))]), []);
  assert.deepEqual(codes([metric('requests', 100), part('success', 90), { ...part('canceled', 0), value: unknown('gaps', 90) }]), [], 'a missing part is not added');
});
test('a late event changes the number, and the older read stays visible', () => {
  const first = metric('requests', 1_000); const late = reread(first, 90, { state: 'observed', value: 1_003 }); const [found] = conflictsOf([late, first]);
  assert.deepEqual([found?.code, found?.observations], ['READS_DIFFER', [first.id, late.id].sort()]);
});
test('other units and broken records are set aside with a reason, and compared with nothing', () => {
  const ms = metric('requests', 1_000); const other = { ...reread(ms, 5, { state: 'observed', value: 1 }), unit: 'events' as const };
  assert.deepEqual([examineReadings([ms, other]).conflicts, examineReadings([other, ms]).setAside], [[], [{ reason: 'UNITS_MIXED', observations: [ms.id, other.id].sort() }]]);
  const broken = [{ ...copy(ms), id: 'obs_a', value: { state: 'observed' as const, value: Number.NaN } }, { ...copy(ms), id: 'obs_b', window: { from: ms.window.to, to: ms.window.from } }, { ...copy(ms), id: 'obs_c', sampling: { state: 'sampled' as const, interval: 0 } }, { ...copy(ms), id: 'obs_d', window: { from: 'soon', to: ms.window.to } }];
  assert.deepEqual(examineReadings([ms, ...broken]), { conflicts: [], copies: 0, setAside: [{ reason: 'SAMPLING_INVALID', observations: ['obs_c'] }, { reason: 'VALUE_INVALID', observations: ['obs_a'] }, { reason: 'WINDOW_INVALID', observations: ['obs_b', 'obs_d'] }] });
});
test('adding fractions does not invent an excess', () => {
  const list = [metric('requests', 0.3), part('a', 0.1), part('b', 0.2)]; assert.deepEqual(codes(list), []); assert.deepEqual(codes(list.toReversed()), []);
});
test('copies and order change nothing, for 200 arrangements of a contradictory hour', () => {
  const requests = metric('requests', 0); const errors = metric('errors', 5);
  const list = [requests, reread(requests, 5, { state: 'observed', value: 9 }), reread(requests, 9, unknown('gaps', 12)), part('success', 4), part('canceled', 3), errors, { ...copy(errors), value: { state: 'observed' as const, value: 6 } }, log('log_events', 40), log('error_events', 3), metric('errors', 0, { resource: 'other' }), log('error_events', 2, { resource: 'other' })];
  const expected = examineReadings(list); assert.deepEqual(new Set(expected.conflicts.map((c) => c.code)), new Set(['READS_DIFFER', 'LOWER_BOUND_ABOVE_VALUE', 'PARTS_ABOVE_TOTAL', 'ONLY_LOGS_SHOW_TRAFFIC', 'ONLY_LOGS_SHOW_ERRORS', 'SAME_ID_DIFFERENT_CONTENT']));
  for (let seed = 1; seed <= 200; seed += 1) {
    const extra = shuffled(list, seed).slice(0, seed % list.length).map(copy); const got = examineReadings(shuffled([...list, ...extra], seed + 7));
    assert.deepEqual(got.conflicts, expected.conflicts, `seed ${seed}`); assert.equal(got.copies, extra.length);
  }
});
test('a conflict points to evidence that a reader can find', () => {
  const list = [metric('requests', 0), log('log_events', 40)]; const known = new Set(list.map((o) => o.id)); assert.ok(list.every((o) => toEvidence(o)));
  for (const c of conflictsOf(list)) for (const id of c.observations) assert.ok(known.has(id));
});
test('only a whole count of one label is a part, and only a sum has parts', () => {
  const total = metric('requests', 100); const both = metric('requests', 90, { labels: { status: 'canceled', colo: 'x' } });
  assert.deepEqual(codes([total, part('success', 90), both]), [], 'a finer split is not added to the parts');
  const peak = (o: Observation): Observation => ({ ...o, aggregate: 'max_of_buckets' }); assert.deepEqual(codes([peak(total), peak(part('success', 90)), peak(part('canceled', 90))]), [], 'percentiles cannot be added');
  const turned = { ...reread(both, 5, { state: 'observed', value: 80 }), labels: { colo: 'x', status: 'canceled' } }; assert.deepEqual(codes([both, turned]), ['READS_DIFFER'], 'the order of labels does not matter');
  assert.deepEqual(codes([part('canceled', 0), log('log_events', 40)]), [], 'no canceled request is not the same as no request');
});
test('an exact zero is not weakened by a sampled one, and half an hour is not the hour', () => {
  const zero = metric('requests', 0); const weak = { ...reread(zero, 5), sampling: { state: 'sampled' as const, interval: 10 } };
  for (const list of [[zero, weak, log('log_events', 4)], [weak, zero, log('log_events', 4)]]) assert.deepEqual(conflictsOf(list).map((c) => [c.code, c.certainty]), [['ONLY_LOGS_SHOW_TRAFFIC', 'contradiction']]);
  const half = { ...log('log_events', 40), window: { from: toUtc(Date.parse(zero.window.from) + 1_800_000), to: zero.window.to } }; assert.deepEqual(codes([zero, half]), []);
  const elsewhere = { ...copy(zero), resource: { ...zero.resource, alias: 'other' } }; assert.deepEqual(conflictsOf([zero, elsewhere]), conflictsOf([elsewhere, zero]));
});
test('ten times the readings is about ten times the work', () => {
  // Counts how often a reading is opened, so the machine does not matter.
  const work = (shape: (typeof SHAPES)[number], size: number): number => { let n = 0; const list = manyReadings(shape, size).map((o) => new Proxy(o, { get: (t, k) => { n += 1; return Reflect.get(t, k) as unknown; } })); conflictsOf(list); return n / size; };
  for (const shape of SHAPES) { const [small, large] = [work(shape, 400), work(shape, 4_000)]; assert.ok(large < small * 1.5, `${shape}: ${small} and ${large} for each reading`); }
});
test('one identifier in two places is one conflict, wherever the second one is', () => {
  const [a, b, c] = [metric('requests', 1), metric('requests', 2, { hoursAgo: 9 }), metric('requests', 3, { hoursAgo: 9 })] as [Observation, Observation, Observation]; const list = [a, { ...b, id: a.id }, { ...c, id: a.id }];
  const expected = examineReadings(list); assert.deepEqual([expected.conflicts.map((x) => [x.code, x.observations]), expected.copies], [[['SAME_ID_DIFFERENT_CONTENT', [a.id]]], 0]);
  for (const order of [list, [...list].reverse()]) assert.deepEqual(examineStream(() => order), { state: 'complete', readings: 3, ...expected });
  assert.deepEqual(examineStream(() => []), { state: 'complete', readings: 0, conflicts: [], copies: 0, setAside: [] });
});
test('windows that only start together are not compared, and a tie between two environments has one order', () => {
  const hour = metric('requests', 5); const day = seal({ ...hour, value: { state: 'observed', value: 90 }, window: { from: hour.window.from, to: toUtc(Date.parse(hour.window.to) + 82_800_000) } }); assert.deepEqual(conflictsOf([hour, day]), []);
  const pair = (environment: 'development' | 'staging', sampling: Observation['sampling']) => [{ ...metric('requests', 0, { environment, sampling }), id: 'obs_a' }, { ...log('log_events', 4, { environment }), id: 'obs_b' }];
  const [sure, weak] = [pair('development', { state: 'unsampled' }), pair('staging', { state: 'sampled', interval: 10 })]; const found = conflictsOf([...sure, ...weak]);
  assert.deepEqual(found.filter((c) => c.code === 'ONLY_LOGS_SHOW_TRAFFIC').map((c) => c.certainty), ['contradiction', 'hint']); assert.deepEqual(conflictsOf([...weak, ...sure]), found);
});
test('a stream that cannot be compared completely says so and never looks quiet', () => {
  const [a, b, c] = [metric('requests', 1), metric('requests', 1, { hoursAgo: 9 }), metric('errors', 1)] as [Observation, Observation, Observation]; const late = reread(a, 5, { state: 'observed', value: 2 }); const limits = { maxHeld: 10, maxIndexed: 10 };
  const stop = (list: readonly Observation[], over: Partial<typeof limits> = {}) => { const r = examineStream(() => list, { ...limits, ...over }); return r.state === 'partial' ? [r.reason, r.readings, r.conflicts.map((x) => x.code)] : r.state; };
  assert.deepEqual(stop([a, late, b, c]), ['NOT_GROUPED', 3, ['READS_DIFFER']], 'what was found stays true'); assert.equal(stop([a, late, c, b]), 'complete');
  assert.deepEqual(stop([a, late, c, b], { maxHeld: 2 }), ['TOO_MANY_HELD', 2, []]); assert.equal(stop([a, late, c, b], { maxHeld: 3 }), 'complete');
  assert.deepEqual(stop([a, late, b], { maxIndexed: 4 }), ['TOO_MANY_INDEXED', 2, ['READS_DIFFER']]); assert.equal(stop([a, late, b], { maxIndexed: 5 }), 'complete');
  const other = { ...b, id: a.id }; assert.deepEqual(stop([a, other], { maxHeld: 1 })[0], 'TOO_MANY_HELD', 'two contents have to be compared'); assert.equal(stop([a, other], { maxHeld: 2 }), 'complete');
  for (const second of [[a], [a, b], [a, other, metric('requests', 1, { hoursAgo: 20 })]]) { let n = 0; const r = examineStream(() => (n++ === 0 ? [a, other] : second), limits); assert.equal(r.state === 'partial' && r.reason, 'SOURCE_CHANGED'); }
  for (const bad of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => examineStream(() => [], { maxHeld: bad, maxIndexed: 1 }), { code: 'LIMIT_INVALID' });
});
test('5,000 windows fit in a small heap as a stream, and a cap ends in a refusal instead of a crash', () => {
  const [conflicts, readings] = ['../conflicts.ts', '../../testing/many-readings.ts'].map((f) => new URL(f, import.meta.url).href);
  const run = (limits: string): string => { const r = spawnSync(process.execPath, ['--max-old-space-size=24', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `const { examineStream } = await import('${conflicts}'); const { eachReading } = await import('${readings}'); const r = examineStream(() => eachReading('everything', 60_000), ${limits}); console.log(r.state, r.reason ?? r.readings, r.conflicts.length > 0);`], { encoding: 'utf8', timeout: 60_000 }); assert.equal(r.status, 0, r.stderr.slice(-300)); return r.stdout.trim(); };
  assert.equal(run('{ maxHeld: 100, maxIndexed: 100_000 }'), 'complete 60000 true'); assert.equal(run('{ maxHeld: 100, maxIndexed: 10_000 }'), 'partial TOO_MANY_INDEXED true');
});
