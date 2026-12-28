/**
 * Replays known changes against an order of tests and counts what it got wrong.
 *
 * A label says which tests a change broke, and where that is known from. A case
 * without labels is counted as unlabelled and never as passing.
 */
import { AxalError } from '#shared';

export const REPLAY_SCHEMA = 'axal.test-replay/1' as const;
/**
 * `complete-run`: every test was run on the changed code, and these failed. `co-change`: the author of the change also
 * edited these tests. That is a weaker label: an edited test need not have failed, and a test that failed may be missing.
 */
export type LabelKind = 'complete-run' | 'co-change';
export interface ReplayCase { id: string; label: { kind: LabelKind; failing: string[] } | null; /** Every test, in the order that is scored. */ order: string[]; /** How many of them some evidence reached. */ reached: number; /** Milliseconds of each test, when they were measured. */ durations?: Record<string, number> }
export interface CaseScore { id: string; failing: number; /** 1 for the first test of the order. */ firstFailing: number; at5: number; at10: number; /** Failing tests that no evidence reached. */ missed: string[]; /** Tests that some evidence reached and that did not fail. */ extra: number; suite: number; msToFirst: number | null; msAll: number | null }
export interface ReplayScore {
  schemaVersion: typeof REPLAY_SCHEMA;
  label: LabelKind | 'none';
  cases: number; unlabelled: number;
  /** Labelled cases in which nothing failed. They have no rank and are left out of every average. */
  nothingFailed: number;
  failing: number;
  /** Share of the failing tests among the first five and ten, over all cases together. */
  recallAt5: number | null; recallAt10: number | null;
  firstInTop5: number; firstInTop10: number;
  medianFirst: number | null; meanReciprocalFirst: number | null;
  missed: number; extra: number;
  /** Of the tests that some evidence reached, the share that failed. */
  precision: number | null;
  msToFirst: number | null; msAll: number | null;
  perCase: CaseScore[];
}

export function scoreCase(item: ReplayCase): CaseScore | null {
  if (!item.label) return null;
  const at = new Map(item.order.map((path, index) => [path, index]));
  if (at.size !== item.order.length) throw new AxalError('REPLAY_ORDER_INVALID', `${item.id}: a test is listed twice`);
  const failing = [...new Set(item.label.failing)];
  // A failing test that the order does not hold at all would be a test that disappeared.
  for (const path of failing) if (!at.has(path)) throw new AxalError('REPLAY_TEST_LOST', `${item.id}: ${path} is not in the order`);
  const places = failing.map((path) => at.get(path)!).sort((a, b) => a - b);
  const first = places[0] ?? -1;
  const ms = (count: number): number | null => { if (!item.durations) return null; let sum = 0; for (const path of item.order.slice(0, count)) { const one = item.durations[path]; if (one === undefined) return null; sum += one; } return sum; };
  return {
    id: item.id, failing: failing.length, firstFailing: first + 1, at5: places.filter((place) => place < 5).length, at10: places.filter((place) => place < 10).length,
    missed: failing.filter((path) => at.get(path)! >= item.reached).sort(), extra: item.reached - places.filter((place) => place < item.reached).length, suite: item.order.length,
    msToFirst: first < 0 ? null : ms(first + 1), msAll: ms(item.order.length),
  };
}

const share = (part: number, whole: number): number | null => (whole ? Math.round((part / whole) * 1000) / 1000 : null);

export function scoreReplay(cases: readonly ReplayCase[]): ReplayScore {
  const kinds = new Set(cases.flatMap((item) => (item.label ? [item.label.kind] : [])));
  if (kinds.size > 1) throw new AxalError('REPLAY_LABELS_MIXED', 'complete runs and co-changes are scored apart');
  const scored = cases.map(scoreCase).filter((item) => item !== null);
  const rows = scored.filter((item) => item.failing > 0);
  const sum = (of: (item: CaseScore) => number): number => rows.reduce((total, item) => total + of(item), 0);
  const failing = sum((item) => item.failing);
  const ranks = rows.map((item) => item.firstFailing).sort((a, b) => a - b);
  const middle = ranks.length >> 1;
  const missed = sum((item) => item.missed.length);
  const extra = sum((item) => item.extra);
  const total = (of: (item: CaseScore) => number | null): number | null => { let all = 0; for (const item of rows) { const one = of(item); if (one === null) return null; all += one; } return rows.length ? all : null; };
  return {
    schemaVersion: REPLAY_SCHEMA, label: [...kinds][0] ?? 'none', cases: cases.length, unlabelled: cases.length - scored.length, nothingFailed: scored.length - rows.length, failing,
    recallAt5: share(sum((item) => item.at5), failing), recallAt10: share(sum((item) => item.at10), failing),
    firstInTop5: rows.filter((item) => item.firstFailing <= 5).length, firstInTop10: rows.filter((item) => item.firstFailing <= 10).length,
    medianFirst: ranks.length ? (ranks.length % 2 ? ranks[middle]! : (ranks[middle - 1]! + ranks[middle]!) / 2) : null,
    meanReciprocalFirst: ranks.length ? Math.round((ranks.reduce((all, rank) => all + 1 / rank, 0) / ranks.length) * 1000) / 1000 : null,
    missed, extra, precision: share(failing - missed, failing - missed + extra), msToFirst: total((item) => item.msToFirst), msAll: total((item) => item.msAll), perCase: scored,
  };
}
