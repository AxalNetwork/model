/**
 * Scores traces against labels made from source by someone who never saw a trace.
 *   node src/workflows/map/score.ts --graph graph.db --git-dir mirror.git --golden fixtures/workflows/golden [--misses] [--repeat 100]
 * Only code inside each label file's window is compared. Every label the trace lacks is a miss, and every row the labels lack is an extra.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { systemClock } from '#shared';
import { Graph } from '../../graph/index.ts';
import { ReadOnlyGit } from '../../mirror/index.ts';
import { analyseWorkflow, type WorkflowAnalysis } from './analyst.ts';
import type { Guard, WorkflowTrace } from './contract.ts';
import { traceWorkflow } from './trace.ts';

export const QUESTIONS = ['session', 'role', 'person', 'project', 'sponsor'] as const;
export type Question = typeof QUESTIONS[number];
export interface Golden {
  commit: string; window: string[]; route: string;
  frontend: { file: string; line: number; function: string }[];
  refusals: { file: string; line: number; status: number; code: string | null; authority: string[]; beforeFirstWrite: boolean }[];
  writes: { file: string; line: number; op: string; table: string }[];
  idempotency: { status: string; table?: string | null; columns?: string[] };
  /** Only in the later label sets. */
  earlyReturns?: { file: string; line: number }[];
  notifications?: { file: string; line: number }[];
  /** What the whole request must pass, one answer for each question an analyst is asked. */
  access?: Record<Question, { state: 'checked' | 'partial' | 'not_checked' }>;
}
export interface Score { labels: number; found: number; missed: string[]; extras: string[] }
const set = (want: string[], have: string[]): Score => {
  const [a, b] = [new Set(want), new Set(have)];
  return { labels: a.size, found: [...a].filter((key) => b.has(key)).length, missed: [...a].filter((key) => !b.has(key)), extras: [...b].filter((key) => !a.has(key)) };
};

/**
 * What an analysis says about access, from the guards it claims. `not_checked` means only that no check is shown.
 * `checked` needs one guard that every request meets, before the first write.
 */
export function accessStates(trace: WorkflowTrace, analysis: Pick<WorkflowAnalysis, 'claims'>): Record<Question, 'checked' | 'partial' | 'not_checked'> {
  const claimed = new Set(analysis.claims.filter((claim) => claim.kind === 'guard').map((claim) => claim.subject));
  const skipped = new Set(trace.exits.flatMap((exit) => exit.skips));
  const guards = trace.guards.filter((guard) => claimed.has(guard.id) && guard.reaches !== 'assumed');
  const state = (list: Guard[]) => (list.some((guard) => guard.reaches === 'answered' && !guard.conditional && !skipped.has(guard.id) && guard.beforeFirstWrite !== false) ? 'checked' : list.length ? 'partial' : 'not_checked');
  return Object.fromEntries(QUESTIONS.map((question) => [question, state(guards.filter((guard) => (question === 'session' ? guard.kind === 'authentication' : guard.basis.some((item) => item.kind === question))))])) as ReturnType<typeof accessStates>;
}
/** Grades an analysis that `admitAnalysis` has let through. `overclaimed` is the dangerous kind of error: a check stated more firmly than the labels state it. */
export function gradeAccess(trace: WorkflowTrace, analysis: Pick<WorkflowAnalysis, 'claims'>, access: Partial<NonNullable<Golden['access']>>): { score: Score; overclaimed: Question[] } {
  const states = accessStates(trace, analysis);
  const labels = QUESTIONS.flatMap((question) => (access[question] ? [{ question, state: access[question].state }] : []));
  const rank = { not_checked: 0, partial: 1, checked: 2 };
  return { score: set(labels.map((item) => `${item.question} ${item.state}`), labels.map((item) => `${item.question} ${states[item.question]}`)), overclaimed: labels.filter((item) => rank[states[item.question]] > rank[item.state]).map((item) => item.question) };
}

/**
 * A handler without a name is `file#route:POST /x` in the graph. People write `file#POST /x` or `file#router.post(/x)`, which is the same place
 * if the file is the one that holds this route. Dropping such a window would hide both misses and finds.
 */
export function windowOf(trace: Pick<WorkflowTrace, 'route'>, golden: Pick<Golden, 'window'>): string[] {
  const file = trace.route.id.split('#')[0]!;
  return golden.window.map((item) => (item.startsWith(`${file}#`) && !item.startsWith(`${file}#route:`) && /^(?:[A-Z]+ \/|[\w$.]+\(['"`]?\/)/.test(item.slice(file.length + 1)) ? trace.route.id : item));
}

export function scoreTrace(trace: WorkflowTrace, golden: Golden): Record<string, Score> {
  // A window is a file, or one function of a file.
  const window = windowOf(trace, golden);
  const inside = (path: string, symbol: string): boolean => window.includes(path) || window.includes(symbol);
  const guards = trace.guards.filter((guard) => inside(guard.ref.path, guard.in));
  const place = (guard: { ref: { path: string; startLine: number }; status: number }): string => `${guard.ref.path}:${guard.ref.startLine} ${guard.status}`;
  const known = new Map(golden.refusals.map((item) => [`${item.file}:${item.line} ${item.status}`, item]));
  const both = guards.filter((guard) => known.has(place(guard)));
  // Details are only compared where both sides have the refusal. An authority kind the labels lack would be an invented permission edge.
  const authority = both.filter((guard) => guard.kind === 'authorization' || guard.kind === 'plan');
  return {
    refusals: set([...known.keys()], guards.map(place)),
    codes: set(both.map((guard) => `${place(guard)} ${known.get(place(guard))!.code}`), both.map((guard) => `${place(guard)} ${guard.code}`)),
    order: set(both.map((guard) => `${place(guard)} ${known.get(place(guard))!.beforeFirstWrite}`), both.map((guard) => `${place(guard)} ${guard.beforeFirstWrite !== false}`)),
    authority: set(authority.flatMap((guard) => known.get(place(guard))!.authority.map((kind) => `${place(guard)} ${kind}`)), authority.flatMap((guard) => guard.basis.map((item) => `${place(guard)} ${item.kind}`))),
    writes: set(golden.writes.map((item) => `${item.file}:${item.line} ${item.op} ${item.table}`), trace.effects.filter((item) => inside(item.ref.path, item.in) && ['insert', 'update', 'delete'].includes(item.op)).map((item) => `${item.ref.path}:${item.ref.startLine} ${item.op} ${item.target}`)),
    frontend: set(golden.frontend.map((item) => `${item.file}:${item.line}`), trace.frontend.filter((item) => item.distance <= 1).map((item) => `${item.ref.path}:${item.ref.startLine}`)),
    ...(golden.earlyReturns ? { earlyReturns: set(golden.earlyReturns.map((item) => `${item.file}:${item.line}`), trace.exits.filter((item) => item.phase === 'handler' && inside(item.ref.path, item.in)).map((item) => `${item.ref.path}:${item.ref.startLine}`)) } : {}),
    ...(golden.notifications ? { notifications: set(golden.notifications.map((item) => `${item.file}:${item.line}`), trace.effects.filter((item) => item.kind === 'notification' && inside(item.ref.path, item.in)).map((item) => `${item.ref.path}:${item.ref.startLine}`)) } : {}),
    ...(golden.access ? { access: gradeAccess(trace, analyseWorkflow(trace, { overlap: null }), golden.access).score } : {}),
    replay: set([golden.idempotency.status === 'proven' ? `${golden.idempotency.table} ${(golden.idempotency.columns ?? []).join(',')}` : 'none'], trace.idempotency.status === 'proven' || trace.idempotency.status === 'one-row' ? trace.idempotency.keys.map((key) => `${key.table} ${key.columns.join(',')}`) : ['none']),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { graph: { type: 'string' }, 'git-dir': { type: 'string' }, golden: { type: 'string' }, misses: { type: 'boolean', default: false }, repeat: { type: 'string', default: '0' } } });
  const graph = new Graph(values.graph!, systemClock);
  const source = new ReadOnlyGit({ gitDir: values['git-dir']! });
  for (const name of readdirSync(values.golden!).filter((file) => file.endsWith('.json')).sort()) {
    const golden = JSON.parse(readFileSync(join(values.golden!, name), 'utf8')) as Golden;
    if (graph.info().commit !== golden.commit) throw new Error(`the graph is at ${graph.info().commit}, the labels are for ${golden.commit}`);
    const [method, path] = golden.route.split(' ') as [string, string];
    const started = performance.now();
    const trace = await traceWorkflow({ method, path }, { graph, source });
    console.log(`${name} ${golden.route}: ${trace.completeness}, ${Math.round(performance.now() - started)} ms cold`);
    const times = [];
    for (let i = 0; i < Number(values.repeat); i += 1) { const at = performance.now(); const again = await traceWorkflow({ method, path }, { graph, source }); if (again.digest !== trace.digest) throw new Error('a repeated trace differs'); times.push(performance.now() - at); }
    times.sort((a, b) => a - b);
    if (times.length) console.log(`  ${times.length} repeats: p50 ${Math.round(times[Math.ceil(times.length * 0.5) - 1]!)} ms, p95 ${Math.round(times[Math.ceil(times.length * 0.95) - 1]!)} ms`);
    for (const [group, score] of Object.entries(scoreTrace(trace, golden))) {
      console.log(`  ${group}: ${score.found}/${score.labels} found, ${score.extras.length} extra`);
      if (values.misses) for (const [word, list] of [['MISS', score.missed], ['EXTRA', score.extras]] as const) for (const text of list) console.log(`    ${word} ${text}`);
    }
  }
  graph.close();
}
