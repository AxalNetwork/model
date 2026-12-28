/**
 * Turns two commits of the mirror into a change that can be ranked, and replays past changes.
 *
 * The graph of a replay is of an earlier commit than every change it ranks, so nothing of the change is known to it.
 * The tests that the author edited are the label, and they are never part of the input.
 */
import { AxalError } from '#shared';
import type { CommitSha, Manifest, ReadOnlyGit } from '../mirror/index.ts';
import { changedSymbols } from './changed.ts';
import type { GraphQueries } from './contract.ts';
import { rankTests, suiteOrder, type RankedChange } from './rank.ts';
import { recommendTests, TEST_NAME, type Change } from './recommend.ts';
import type { ReplayCase } from './replay.ts';
import { directoryScans } from './scans.ts';

export type HistorySource = Pick<ReadOnlyGit, 'changes' | 'readBlobs'>;

/** The changed paths between two commits, with the symbols that changed in each. */
export async function changesBetween(git: HistorySource, from: CommitSha, to: CommitSha): Promise<RankedChange[]> {
  const changed = git.changes(from, to);
  const texts = new Map<string, string>();
  await git.readBlobs([...new Set(changed.flatMap((item) => [item.oldBlob, item.newBlob]).filter((id) => id !== null))], (id, content) => texts.set(id, content.toString('utf8')));
  return changed.map((item) => {
    const symbols = changedSymbols(item.path, item.oldBlob === null ? null : texts.get(item.oldBlob) ?? null, item.newBlob === null ? null : texts.get(item.newBlob) ?? null);
    return { path: item.path, change: item.kind === 'type-changed' ? 'modified' : item.kind, ...(item.from ? { previousPath: item.from } : {}), ...(symbols ? { symbols: symbols.names, outside: symbols.outside } : {}) };
  });
}

export interface HistoryPin { pin: CommitSha; set: 'development' | 'held-out'; changes: { from: CommitSha; to: CommitSha }[] }
export interface HistoryReplay { pin: CommitSha; set: HistoryPin['set']; /** Changes that edit no test the pin holds, or no source. They say nothing about an order. */ skipped: number; cases: { byPath: ReplayCase[]; current: ReplayCase[]; ranked: ReplayCase[] } }

const SOURCE = /\/src\//;
const NOT_INPUT = /(?:^|\/)tests?\/|\.md$/;

export async function replayHistory(graph: GraphQueries, manifest: Manifest, git: HistorySource, history: HistoryPin): Promise<HistoryReplay> {
  if (graph.info().commit !== history.pin || manifest.commit !== history.pin) throw new AxalError('GRAPH_COMMIT_MISMATCH', `this replay needs the graph of ${history.pin}`);
  const all = graph.testFiles().results.filter((path) => TEST_NAME.test(path));
  const tests = new Set(all);
  const paths = new Set(manifest.entries.map((entry) => entry.path));
  const scans = await directoryScans(manifest, git);
  const out: HistoryReplay = { pin: history.pin, set: history.set, skipped: 0, cases: { byPath: [], current: [], ranked: [] } };
  for (const { from, to } of history.changes) {
    const every = await changesBetween(git, from, to);
    const failing = every.filter((change) => change.change === 'modified' && tests.has(change.path)).map((change) => change.path);
    // A file that the pin does not hold was added after it, so the graph can say nothing about it.
    const input = every.filter((change) => !TEST_NAME.test(change.path) && !NOT_INPUT.test(change.path) && (change.change === 'added' || paths.has(change.previousPath ?? change.path)));
    if (!failing.length || !input.some((change) => SOURCE.test(change.path))) { out.skipped += 1; continue; }
    const id = to.slice(0, 12);
    const label = { kind: 'co-change' as const, failing };
    const before = { before: graph };
    const current = [...new Set(recommendTests(graph, input.map(({ symbols: _s, outside: _o, ...change }): Change => change), before).run.map((test) => test.path).filter((path) => tests.has(path)))];
    const reached = new Set(current);
    const ranking = rankTests(graph, input, { ...before, scans });
    out.cases.byPath.push({ id, label, order: all, reached: 0 });
    out.cases.current.push({ id, label, order: [...current, ...all.filter((path) => !reached.has(path))], reached: current.length });
    out.cases.ranked.push({ id, label, order: suiteOrder(ranking), reached: ranking.first.length });
  }
  return out;
}
