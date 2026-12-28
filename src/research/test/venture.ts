import { fileURLToPath } from 'node:url';
import { deriveId } from '#shared';
import { POLICY } from '#test-support/records';
import { needsOf } from '../../retrieval/index.ts';
import { PURPOSE } from '../../retrieval/test/corpus.ts';
import { questions, studio } from '../../retrieval/test/venture.ts';
import { benchmark, quotingReader, type BenchResult, type BenchTask, type ReaderFn } from '../index.ts';
import { GATE, MODEL } from './simulate.ts';
import { allowRead, researchTask, START } from './support.ts';
import { VirtualTimer } from './virtual.ts';

/**
 * One reader against two on the open questions about two invented venture studios. Four questions make a task, two for each specialist.
 * The questions, documents, search, checks and merging are the ones the other tests use. The prices and speeds are invented.
 *
 *   node src/research/test/venture.ts
 */
export const PER_TASK = 4;
/** `spread`: the questions of a task come from all over the set. `near`: they are about one part of the studio, where two readers may do the same work. */
export type Mix = 'spread' | 'near';
export function ventureTasks(set: 'a' | 'b', mix: Mix = 'spread'): BenchTask[] {
  const cases = questions(set).cases, all = mix === 'near' ? [...cases].sort((x, y) => (x.domain < y.domain ? -1 : x.domain > y.domain ? 1 : 0)) : cases, n = Math.floor(all.length / PER_TASK);
  return Array.from({ length: n }, (_, i) => {
    const id = deriveId('task', 'venture', set, mix, i), task = researchTask({ taskId: id });
    return { id, task, decision: allowRead(task), questions: Array.from({ length: PER_TASK }, (_, k) => all[mix === 'near' ? i * PER_TASK + k : i + k * n]!).map((c, k) => ({ id: c.id, facet: k % 2 ? 'architecture' as const : 'evidence' as const, text: c.question, highRisk: false, needs: needsOf(c), ...(c.kind === 'conflict' ? { disputed: true as const } : {}) })) };
  });
}
/** Quotes what the search found, and is charged like a chat model that sends everything again with every step. Nothing fails at random. */
export const charged = (timer: VirtualTimer): ReaderFn => async (x) => {
  let carried = MODEL.setup;
  const report = await quotingReader({ ...x, meter: { hold: () => () => {} } as never });
  for (const q of x.assignment.questions) {
    const read = Math.ceil((q.text.length + report.findings.filter((f) => f.question === q.id).reduce((n, f) => n + f.statement.length, 0)) / 3);
    const use = { inputTokens: carried + read, outputTokens: MODEL.answer, costMicros: (carried + read) * MODEL.inPrice + MODEL.answer * MODEL.outPrice }, settle = x.meter.hold(use);
    await timer.sleep(Math.round(use.inputTokens * MODEL.inMs + use.outputTokens * MODEL.outMs), x.signal);
    settle(use); carried += read + MODEL.answer;
  }
  return report;
};
export async function measure(set: 'a' | 'b', tasks = ventureTasks(set), reader?: ReaderFn): Promise<BenchResult> {
  const b = studio(set), timer = new VirtualTimer(START);
  try {
    return await timer.run(benchmark(tasks, { store: b.store, timer, reader: reader ?? charged(timer), readerKind: 'quoting', grant: { principal: 'reader-1', purpose: PURPOSE, scopes: ['venture'] }, ledger: () => b.state.ledger,
      currentCommit: () => tasks[0]!.task.sourceSha, policyVersion: POLICY, isAuthentic: () => true, gate: GATE, reviewMs: { finding: MODEL.reviewMsPerFinding, conflict: MODEL.reviewMsPerConflict } }));
  } finally { b.store.close(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log('| Set | Tasks | Readers | Right answers | Tasks all right | Contradictions shown | Wrongly called one | Evidence | Repeated | Cost | Slowest 5% |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const set of ['a', 'b'] as const) for (const mix of ['spread', 'near'] as const) {
    const r = await measure(set, ventureTasks(set, mix));
    for (const [n, s] of [['one', r.one], ['two', r.several]] as const) console.log(`| ${set.toUpperCase()} ${mix} | ${r.tasks}, ${r.downgraded} left out | ${n} | ${s.supported} | ${s.complete} | ${s.disputes} | ${s.disputesWrong} | ${s.distinctEvidence} | ${s.repeatedEvidence} | ${s.costMicros} | ${Math.round(s.p95WallMs / 1000)} s |`);
    console.log(`Only one side right: ${r.questions.onlyOne} and ${r.questions.onlySeveral}. ${r.decision}: ${r.blockers.join(', ')}`);
  }
}
