/**
 * Replays known changes against an order of tests and counts what it got wrong.
 *
 * A label says which tests a change broke, and where that is known from. A case
 * without labels is counted as unlabelled and never as passing. Rows come from
 * files, so each one is checked here at run time. One bad row refuses the whole score.
 */
import { AxalError, digestOf, type Sha256Digest } from '#shared';

export const REPLAY_SCHEMA = 'axal.test-replay/2' as const;
export const REPLAY_PAIR_SCHEMA = 'axal.test-replay-pair/1' as const;
export const REPLAY_LIMITS = Object.freeze({ cases: 10_000, tests: 100_000, rows: 5_000_000, text: 1_000 });
export const LABEL_KINDS = ['complete-run', 'co-change'] as const;
/**
 * `complete-run`: every test was run on the changed code, and these failed. `co-change`: the author of the change also
 * edited these tests. That is a weaker label: an edited test need not have failed, and a test that failed may be missing.
 */
export type LabelKind = (typeof LABEL_KINDS)[number];
export interface ReplayLabel { kind: LabelKind; failing: string[]; /** Tests that failed and passed on the same code. They are neither a failure nor a pass. */ flaky?: string[] }
export interface ReplayCase {
  id: string; label: ReplayLabel | null;
  /** Every test, in the order that is scored. */
  order: string[];
  /** How many of them some evidence reached. They come first. */
  reached: number;
  /** Milliseconds of each test, when they were measured. A test without an entry has an unknown time, not zero. */
  durations?: Record<string, number>;
  /** Milliseconds that the whole run took on its parallel machines, as observed. */
  elapsedMs?: number;
}
export interface CaseScore { id: string; failing: number; flaky: number; /** 1 for the first test of the order, 0 when nothing failed. */ firstFailing: number; at5: number; at10: number; /** Failing tests that no evidence reached. */ missed: string[]; /** Tests that some evidence reached and that passed. */ extra: number; suite: number; timed: number; msToFirst: number | null; msAll: number | null }
/** Test time added up as if one machine ran one test after the other. */
export interface SerialCost { cases: number; tests: number; timedTests: number; /** Share of the tests that have a time. */ coverage: number | null; timedCases: number; /** Sum of the known times. A lower bound when coverage is under 1. */ msKnown: number; /** Null as soon as one time is unknown. */ msSerial: number | null }
export interface ReplayScore {
  schemaVersion: typeof REPLAY_SCHEMA;
  label: LabelKind | 'none';
  cases: number; unlabelled: number;
  /** Labelled cases in which every test passed. They have no rank and are left out of every average. */
  nothingFailed: number;
  /** Labelled cases in which tests only failed and passed again. They are not clean, and they have no rank. */
  flakyOnly: number;
  /** Cases without a rank: `unlabelled`, `nothingFailed` and `flakyOnly` together. */
  unranked: number;
  failing: number; flaky: number;
  /** Share of the failing tests among the first five and ten, over all cases together. */
  recallAt5: number | null; recallAt10: number | null;
  firstInTop5: number; firstInTop10: number;
  medianFirst: number | null; meanReciprocalFirst: number | null;
  missed: number; extra: number;
  /** Of the tests that some evidence reached, the share that failed. */
  precision: number | null;
  /** Serial time of the cases with a failure only, until the first failure and to the end. It is not the cost of the suite. */
  msToFirst: number | null; msAll: number | null;
  /** `labelled` holds clean cases too, so it is the cost of all the labelled work. */
  workload: { labelled: SerialCost; failing: SerialCost };
  /** What the runs took on parallel machines. It is not comparable with any sum of test times. */
  observedElapsed: { cases: number; ms: number | null };
  perCase: CaseScore[];
}

const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length <= REPLAY_LIMITS.text && value !== '' && value.trim() === value;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const only = (value: Record<string, unknown>, fields: readonly string[]): boolean => Object.keys(value).every((key) => fields.includes(key));
/** Adds times, and refuses a total that a number cannot hold exactly. */
function add(values: Iterable<number>, what: string): number {
  let sum = 0;
  for (const value of values) { sum += value; if (sum > Number.MAX_SAFE_INTEGER) refuse('REPLAY_TOTAL_UNSAFE', `${what}: the times add up to more than can be counted`); }
  return sum;
}
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Checks rows of unknown origin. It throws with a stable code and never repairs a row. */
export function validateCases(value: unknown): ReplayCase[] {
  if (!Array.isArray(value)) return refuse('REPLAY_ROWS_INVALID', 'the rows are not a list');
  if (value.length > REPLAY_LIMITS.cases) return refuse('REPLAY_ROWS_INVALID', `more than ${REPLAY_LIMITS.cases} cases`);
  const ids = new Set<string>();
  const kinds = new Set<LabelKind>();
  let rows = 0;
  // Array.from also visits the holes of a sparse list.
  return Array.from(value, (row: unknown, index): ReplayCase => {
    if (!isObject(row) || !only(row, ['id', 'label', 'order', 'reached', 'durations', 'elapsedMs'])) return refuse('REPLAY_ROW_INVALID', `row ${index}: not a case, or it has an unknown field`);
    const { id, label, order, reached, durations, elapsedMs } = row;
    if (!isText(id)) return refuse('REPLAY_CASE_ID_INVALID', `row ${index}: the id is blank, padded, too long or no text`);
    if (ids.has(id)) return refuse('REPLAY_CASE_DUPLICATE', `${id}: two cases have this id`);
    ids.add(id);
    if (!Array.isArray(order) || !order.length || order.length > REPLAY_LIMITS.tests || !Array.from(order).every(isText)) return refuse('REPLAY_ORDER_INVALID', `${id}: the order is empty, too long or holds something that is not a test`);
    rows += order.length;
    if (rows > REPLAY_LIMITS.rows) return refuse('REPLAY_ROWS_INVALID', `more than ${REPLAY_LIMITS.rows} tests in all`);
    const held = new Set<string>(order);
    if (held.size !== order.length) return refuse('REPLAY_ORDER_INVALID', `${id}: a test is listed twice`);
    if (typeof reached !== 'number' || !Number.isSafeInteger(reached) || reached < 0 || reached > order.length) return refuse('REPLAY_REACHED_INVALID', `${id}: reached is not a whole number between 0 and ${order.length}`);
    if (label !== null) {
      if (!isObject(label) || !only(label, ['kind', 'failing', 'flaky']) || !LABEL_KINDS.includes(label['kind'] as LabelKind)) return refuse('REPLAY_LABEL_INVALID', `${id}: the label has no known origin`);
      kinds.add(label['kind'] as LabelKind);
      const seen = new Set<string>();
      for (const list of [label['failing'], label['flaky'] ?? []]) {
        if (!Array.isArray(list) || list.length > REPLAY_LIMITS.tests || !Array.from(list).every(isText)) return refuse('REPLAY_LABEL_INVALID', `${id}: the label is not a list of tests`);
        for (const path of list as string[]) {
          if (seen.has(path)) return refuse('REPLAY_FAILING_DUPLICATE', `${id}: ${path} is labelled twice`);
          seen.add(path);
          // A failing test that the order does not hold at all would be a test that disappeared.
          if (!held.has(path)) return refuse('REPLAY_TEST_LOST', `${id}: ${path} is not in the order`);
        }
      }
    }
    if (kinds.size > 1) return refuse('REPLAY_LABELS_MIXED', 'complete runs and co-changes are scored apart');
    if (durations !== undefined) {
      if (!isObject(durations)) return refuse('REPLAY_DURATION_INVALID', `${id}: the times are not given by test`);
      for (const [path, ms] of Object.entries(durations)) {
        if (!held.has(path)) return refuse('REPLAY_DURATION_UNKNOWN_TEST', `${id}: a time is given for ${path.slice(0, 200)}, which is not in the order`);
        if (!isTime(ms)) return refuse('REPLAY_DURATION_INVALID', `${id}: the time of ${path} is not a finite number of at least 0`);
      }
    }
    if (elapsedMs !== undefined && !isTime(elapsedMs)) return refuse('REPLAY_DURATION_INVALID', `${id}: the observed time is not a finite number of at least 0`);
    return row as unknown as ReplayCase;
  });
}

const timeOf = (item: ReplayCase, path: string): number | null => (item.durations && Object.hasOwn(item.durations, path) ? item.durations[path]! : null);
const known = (item: ReplayCase): number[] => Object.keys(item.durations ?? {}).sort(compare).map((path) => item.durations![path]!);

function scoreCase(item: ReplayCase): CaseScore | null {
  if (!item.label) return null;
  const at = new Map(item.order.map((path, index) => [path, index]));
  const { failing, flaky = [] } = item.label;
  const places = failing.map((path) => at.get(path)!).sort((a, b) => a - b);
  const first = places[0] ?? -1;
  const until = item.order.slice(0, first + 1).map((path) => timeOf(item, path));
  const times = known(item);
  return {
    id: item.id, failing: failing.length, flaky: flaky.length, firstFailing: first + 1, at5: places.filter((place) => place < 5).length, at10: places.filter((place) => place < 10).length,
    missed: failing.filter((path) => at.get(path)! >= item.reached).sort(compare), extra: item.reached - [...failing, ...flaky].filter((path) => at.get(path)! < item.reached).length, suite: item.order.length, timed: times.length,
    msToFirst: first < 0 || until.includes(null) ? null : add(until as number[], item.id),
    // Added in the order of the names, so that two orders of the same tests have the same total to the last bit.
    msAll: times.length < item.order.length ? null : add(times, item.id),
  };
}

/** Three decimals. Only a whole share is 1 and only nothing is 0, or a missing time or failure could not be seen. */
const share = (part: number, whole: number): number | null => (!whole ? null : part === whole || part === 0 ? part / whole : Math.min(0.999, Math.max(0.001, Math.round((part / whole) * 1000) / 1000)));
const total = (values: (number | null)[], what: string): number | null => (!values.length || values.includes(null) ? null : add(values as number[], what));

function costOf(cases: readonly ReplayCase[], scores: readonly CaseScore[]): SerialCost {
  const tests = scores.reduce((sum, item) => sum + item.suite, 0);
  const timedTests = scores.reduce((sum, item) => sum + item.timed, 0);
  return { cases: scores.length, tests, timedTests, coverage: share(timedTests, tests), timedCases: scores.filter((item) => item.msAll !== null).length, msKnown: add(cases.map((item) => add(known(item), item.id)), 'all cases'), msSerial: total(scores.map((item) => item.msAll), 'all cases') };
}

export function scoreReplay(rows: readonly ReplayCase[]): ReplayScore {
  const cases = validateCases(rows);
  const labelled = cases.filter((item) => item.label);
  const scored = labelled.map((item) => scoreCase(item)!);
  const ranked = scored.filter((item) => item.failing > 0);
  const failingCases = labelled.filter((item) => item.label!.failing.length > 0);
  const flakyOnly = scored.filter((item) => !item.failing && item.flaky).length;
  const sum = (of: (item: CaseScore) => number): number => ranked.reduce((all, item) => all + of(item), 0);
  const failing = sum((item) => item.failing);
  const ranks = ranked.map((item) => item.firstFailing).sort((a, b) => a - b);
  const middle = ranks.length >> 1;
  const missed = sum((item) => item.missed.length);
  const extra = sum((item) => item.extra);
  const workload = { labelled: costOf(labelled, scored), failing: costOf(failingCases, ranked) };
  const elapsed = labelled.map((item) => item.elapsedMs ?? null);
  return {
    schemaVersion: REPLAY_SCHEMA, label: labelled[0]?.label?.kind ?? 'none', cases: cases.length, unlabelled: cases.length - labelled.length, nothingFailed: scored.length - ranked.length - flakyOnly, flakyOnly, unranked: cases.length - ranked.length,
    failing, flaky: scored.reduce((all, item) => all + item.flaky, 0),
    recallAt5: share(sum((item) => item.at5), failing), recallAt10: share(sum((item) => item.at10), failing),
    firstInTop5: ranked.filter((item) => item.firstFailing <= 5).length, firstInTop10: ranked.filter((item) => item.firstFailing <= 10).length,
    medianFirst: ranks.length ? (ranks.length % 2 ? ranks[middle]! : (ranks[middle - 1]! + ranks[middle]!) / 2) : null,
    meanReciprocalFirst: share(ranks.reduce((all, rank) => all + 1 / rank, 0), ranks.length),
    missed, extra, precision: share(failing - missed, failing - missed + extra), msToFirst: total(ranked.map((item) => item.msToFirst), 'all cases'), msAll: workload.failing.msSerial,
    workload, observedElapsed: { cases: elapsed.filter((ms) => ms !== null).length, ms: total(elapsed, 'all cases') }, perCase: scored,
  };
}

export interface ReplayPair {
  schemaVersion: typeof REPLAY_PAIR_SCHEMA;
  label: ReplayScore['label'];
  /** Over the sorted tests of every case. Every arm has this one. */
  inventoryDigest: Sha256Digest;
  /** Required tests over all cases, in every arm. Without a list, every test of the inventory is required. */
  mandatory: { tests: number; stated: number; digest: Sha256Digest };
  /** True only for complete runs. An edited test is no failure, so a co-change says nothing about time saved. */
  failuresObserved: boolean;
  /** No arm runs fewer tests than another, so the order changes when a failure is seen and never the work. */
  workSaved: 0;
  arms: Record<string, ReplayScore>;
}

/** Scores several orders of the same tests. Anything but the order and `reached` that differs refuses the comparison. */
export function compareArms(arms: Readonly<Record<string, readonly ReplayCase[]>>, required: Readonly<Record<string, readonly string[]>> = {}): ReplayPair {
  const names = Object.keys(arms);
  if (names.length < 2 || !names.every(isText)) return refuse('REPLAY_PAIR_INVALID', 'a comparison needs two arms with names');
  const checked = names.map((name) => validateCases(arms[name]));
  const facts = checked.map((cases) => cases.map((item) => ({
    id: item.id, tests: [...item.order].sort(compare), elapsed: item.elapsedMs ?? null, durations: item.durations ?? null,
    label: item.label && { kind: item.label.kind, failing: [...item.label.failing].sort(compare), flaky: [...(item.label.flaky ?? [])].sort(compare) },
  })));
  const same = (code: string, message: string, of: (fact: (typeof facts)[number][number]) => unknown): void => {
    const digests = facts.map((arm) => digestOf(arm.map(of)));
    if (new Set(digests).size > 1) refuse(code, message);
  };
  same('REPLAY_PAIR_CASES', 'the arms hold other cases, or in another order', (fact) => fact.id);
  same('REPLAY_PAIR_INVENTORY', 'the arms hold other tests', (fact) => fact.tests);
  same('REPLAY_PAIR_LABELS', 'the arms have other labels', (fact) => fact.label);
  same('REPLAY_PAIR_TIMES', 'the arms have other times', (fact) => [fact.elapsed, fact.durations]);
  const ids = new Set(facts[0]!.map((fact) => fact.id));
  if (!isObject(required)) return refuse('REPLAY_PAIR_MANDATORY', 'the required tests are not given by case');
  for (const id of Object.keys(required)) if (!ids.has(id)) refuse('REPLAY_PAIR_MANDATORY', `${id.slice(0, 200)}: required tests are given for a case that is not there`);
  const mandatory = facts[0]!.map((fact) => {
    const stated = Object.hasOwn(required, fact.id) ? required[fact.id] ?? [] : null;
    // An empty list could be read as "no test is required". Leaving the case out says that all are.
    if (stated && (!Array.isArray(stated) || !stated.length || new Set(stated).size !== stated.length)) return refuse('REPLAY_PAIR_MANDATORY', `${fact.id}: the required tests are not a list of different tests`);
    const tests = new Set(fact.tests);
    for (const path of stated ?? []) if (!tests.has(path)) refuse('REPLAY_PAIR_MANDATORY', `${fact.id}: the required test ${path} is in no arm`);
    return { id: fact.id, stated: stated !== null, tests: stated ? [...stated].sort(compare) : fact.tests };
  });
  const scores = checked.map((cases) => scoreReplay(cases));
  return {
    schemaVersion: REPLAY_PAIR_SCHEMA, label: scores[0]!.label, inventoryDigest: digestOf(facts[0]!.map((fact) => [fact.id, fact.tests])),
    mandatory: { tests: mandatory.reduce((sum, item) => sum + item.tests.length, 0), stated: mandatory.filter((item) => item.stated).length, digest: digestOf(mandatory.map((item) => [item.id, item.tests])) },
    failuresObserved: scores[0]!.label === 'complete-run', workSaved: 0, arms: Object.fromEntries(names.map((name, index) => [name, scores[index]!])),
  };
}
