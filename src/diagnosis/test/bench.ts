/** Runs a small app before and after a commit with the real compiler and test runner, and makes a record of what failed. */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedSymbols, type RankedChange } from '../../graph/index.ts';
import { manifestOf, Workbench, type Tree } from '../../graph/test/helpers.ts';
import { gitBlobId } from '../../mirror/index.ts';
import { COMMITS, expand } from '../cases.ts';
import { readSignatures, recordDiagnosis, type DiagnosisRecord, type FailureSignature, type RecordQuestion } from '../index.ts';

export type Tool = 'typecheck' | 'test' | 'typecheck-and-test';
export interface Plant { id: string; title: string; tool: Tool; base: Tree; change: Record<string, string | null>; faultPaths: string[]; bystanders: string[]; older: boolean; why: string }
const TSC = fileURLToPath(new URL('bin/tsc', import.meta.resolve('typescript/package.json')));

export const applied = (base: Tree, change: Record<string, string | null>): Tree => Object.fromEntries(Object.entries({ ...base, ...change }).filter((entry): entry is [string, string] => entry[1] !== null));

/** As Git shows it: a file that is gone and a new one with half of its lines are a rename. */
export function changesOf(base: Tree, head: Tree): RankedChange[] {
  const lines = (text: string): string[] => text.split('\n').filter((line) => line.trim());
  const like = (a: string, b: string): number => { const have = new Set(lines(a)); return lines(b).filter((line) => have.has(line)).length / Math.max(lines(a).length, lines(b).length, 1); };
  const removed = new Set(Object.keys(base).filter((path) => !(path in head)));
  const symbols = (path: string, before: string | null, after: string | null) => { const found = changedSymbols(path, before, after); return found ? { symbols: found.names, outside: found.outside } : {}; };
  const out: RankedChange[] = [];
  for (const path of Object.keys(head).sort()) {
    if (path in base) { if (base[path] !== head[path]) out.push({ path, change: 'modified', ...symbols(path, base[path]!, head[path]!) }); continue; }
    const from = [...removed].map((old) => ({ old, score: like(base[old]!, head[path]!) })).sort((a, b) => b.score - a.score)[0];
    if (from && from.score >= 0.5) { removed.delete(from.old); out.push({ path, change: 'renamed', previousPath: from.old, ...symbols(path, base[from.old]!, head[path]!) }); } else out.push({ path, change: 'added', ...symbols(path, null, head[path]!) });
  }
  for (const path of removed) out.push({ path, change: 'deleted', ...symbols(path, base[path]!, null) });
  return out;
}

const run = (args: string[], cwd: string): Promise<string> => new Promise((done, fail) => {
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const child = spawn(process.execPath, args, { cwd, env });
  let text = '';
  child.stdout.on('data', (part: Buffer) => { text += part.toString(); });
  child.stderr.on('data', (part: Buffer) => { text += part.toString(); });
  child.on('error', fail);
  child.on('close', () => done(text));
});
export async function runTools(tree: Tree, tool: Tool): Promise<FailureSignature[]> {
  const root = mkdtempSync(join(tmpdir(), 'axal-plant-'));
  try {
    for (const [path, text] of Object.entries(tree)) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), text); }
    const out = await Promise.all([
      tool === 'test' ? null : run([TSC, '--noEmit', '-p', '.', '--pretty', 'false'], root).then((text) => readSignatures(text, { jobId: 1, step: 'Typecheck', root })),
      tool === 'typecheck' ? null : run(['--no-warnings', '--test', '--test-concurrency=2', '--test-reporter=tap', 'test/*.test.ts'], root).then((text) => readSignatures(text, { jobId: 2, step: 'Tests', root })),
    ]);
    return out.flatMap((part) => part ?? []);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function recordOf(bench: Workbench, base: Tree, head: Tree, signatures: FailureSignature[], before: FailureSignature[] | null, more: Partial<RecordQuestion> = {}): Promise<DiagnosisRecord> {
  const [was, now] = [manifestOf(base), manifestOf(head)];
  const jobs = (list: FailureSignature[]) => [[1, 'Typecheck'], [2, 'Tests']].map(([id, step]) => { const failed = list.some((one) => one.jobId === id); return { id: id as number, run: 1, attempt: 1, commit: 'head' as const, name: String(step), status: 'completed', conclusion: failed ? 'failure' : 'success', created: 0, started: 1, completed: 3, runner: true, steps: [{ name: String(step), conclusion: failed ? 'failure' : 'success' }] }; });
  const run1 = (list: FailureSignature[]) => ({ id: 1, attempt: 1, workflow: 'ci', event: 'pull_request', commit: 'head' as const, branch: 'x', status: 'completed', conclusion: list.length ? 'failure' : 'success', created: 0, started: 1, updated: 3 });
  const other = <T extends { commit: string }>(items: T[]): (T & { commit: 'base' })[] => items.map((item) => ({ ...item, commit: 'base' as const }));
  const raw = expand({ id: 'plant', title: '', subject: 'pull-request', asOf: 5, hasBase: true, runs: [run1(signatures)], jobs: jobs(signatures), signatures: signatures as never, required: [], baseline: before === null ? null : { runs: other([run1(before)]), jobs: other(jobs(before)), signatures: before as never, gaps: [] } } as never);
  const input = JSON.parse(JSON.stringify({ ...raw, signatures, baseline: raw.baseline && { ...raw.baseline, signatures: before } }).replaceAll(COMMITS.head, now.commit).replaceAll(COMMITS.base, was.commit)) as RecordQuestion['input'];
  const texts = new Map([...Object.values(base), ...Object.values(head)].map((text) => [gitBlobId(Buffer.from(text)), Buffer.from(text)]));
  const source: RecordQuestion['head']['source'] = { readBlobs: async (ids, onBlob) => { for (const id of ids) onBlob(id, texts.get(id)!); } };
  const first = await bench.build(base, { cache: 'plants' });
  const second = await bench.build(head, { cache: 'plants' });
  return recordDiagnosis({ input, head: { graph: second.graph, manifest: now, source }, base: { graph: first.graph, manifest: was, source }, changes: changesOf(base, head), ...more });
}

export interface PlantResult { id: string; symptoms: number; /** The first cause names a faulty path. */ first: boolean; /** Every faulty path is named by some cause. */ all: boolean; supported: string[]; /** Supported causes that rest on an innocent file. */ wrong: string[]; /** Faulty paths that were ruled out for every symptom. */ lost: string[]; record: DiagnosisRecord }
export function grade(plant: Plant, record: DiagnosisRecord): PlantResult {
  const faulty = new Set(plant.faultPaths);
  const supported = record.causes.filter((one) => one.status === 'supported');
  const named = new Set(record.causes.flatMap((one) => one.paths));
  const top = record.causes[0];
  return {
    id: plant.id, symptoms: record.symptoms.length, record,
    first: plant.older ? top?.mechanism === 'fails-on-base' && record.causes.every((one) => !one.paths.length) : top?.paths.some((path) => faulty.has(path)) ?? false,
    all: plant.faultPaths.every((path) => named.has(path)), supported: supported.flatMap((one) => one.paths),
    wrong: supported.flatMap((one) => one.paths).filter((path) => !faulty.has(path)),
    lost: plant.faultPaths.filter((path) => !named.has(path) && record.ruledOut.some((one) => one.path === path)),
  };
}
