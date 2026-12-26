/**
 * Interrupts one synthetic class 40 times: 20 stops, which measure how long work goes on after a stop, and 20 killed
 * processes, which measure how long recovery takes. Half of each hit the build, and half hit the check after the switch.
 *   node drills/autonomy/interruptions.ts [--out <file>]
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, ManualClock, openDatabase } from '#shared';
import { contentDigest } from '../../src/autonomy/index.ts';
import { AutonomyHarness, indexOf, ok, taskClass } from '../../src/autonomy/testing.ts';
import { START } from '../../security/testing.ts';

export type Trial = { interruption: 'stop' | 'kill'; phase: 'build' | 'verify'; restored: boolean; ms: number };
export const PHASES = ['build', 'verify'] as const;
const APPROVED = contentDigest(indexOf({ a: 'red blue', b: 'blue' }));
const inFolder = async <T>(work: (root: string, dir: string) => Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-interrupt-'));
  try { return await work(mkdtempSync(join(dir, 'store-')), dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

/** Time from the stop until the last approved version is back and nothing runs. */
export const stopTrial = (phase: Trial['phase']): Promise<Trial> => inFolder(async (root) => {
  const { promise: begun, resolve } = Promise.withResolvers<void>();
  let hang = false;
  // It ignores the signal, which is the worst case.
  const forever = <T>(): Promise<T> => { resolve(); return new Promise<T>(() => {}); };
  const h: AutonomyHarness = new AutonomyHarness({ root, builder: { build: () => (hang && phase === 'build' ? forever() : Promise.resolve({ files: indexOf(h.now.documents), claimed: 'passed', costMicros: 1 })) }, checker: { verify: () => (hang && phase === 'verify' ? forever() : Promise.resolve([])) } });
  const digest = h.engine.register(taskClass());
  await h.evidence(digest);
  ok(h.activate(h.activation(digest)));
  await h.go(h.operation(digest));
  h.now.documents = { a: 'new' };
  hang = true;
  const running = h.go(h.operation(digest));
  await begun;
  const start = performance.now();
  await h.engine.stop('human:observer-1', 'drill');
  const ms = performance.now() - start;
  const end = await running;
  return { interruption: 'stop', phase, ms, restored: end.state === 'cancelled' && h.store.current('indexes/lab/main') === APPROVED && h.engine.status(digest).active === false };
});

/** Time from opening the register again until every target is back. */
export const killTrial = (phase: Trial['phase']): Promise<Trial> => inFolder(async (root, dir) => {
  const database = join(dir, 'register.sqlite');
  const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('./worker.ts', import.meta.url)), root, database, phase], { stdio: ['ignore', 'pipe', 'inherit'] });
  const gone = new Promise<void>((resolve) => { child.once('close', () => { resolve(); }); });
  const reached = await Promise.race([new Promise<boolean>((resolve) => { child.stdout.once('data', () => { resolve(true); }); }), gone.then(() => false)]);
  child.kill('SIGKILL');
  await gone;
  if (!reached) throw new AxalError('DRILL_INVALID', 'the worker ended before it reached the point of the interruption');
  const start = performance.now();
  const clock = new ManualClock(START);
  const db = openDatabase(database, { clock });
  const h = new AutonomyHarness({ root, clock, db });
  const runs = h.engine.recover();
  const ms = performance.now() - start;
  const [run] = runs;
  const restored = runs.length === 1 && run?.state === 'rolled_back' && run.code === 'INTERRUPTED' && h.store.current('indexes/lab/main') === APPROVED && h.engine.status(run.operation.classDigest).active === false;
  db.close();
  return { interruption: 'kill', phase, ms, restored };
});

/** With 20 values, the 95th percentile is the 19th, so it says little more than the maximum. */
export function summary(trials: readonly Trial[], interruption: Trial['interruption']) {
  const mine = trials.filter((t) => t.interruption === interruption);
  const ms = mine.map((t) => t.ms).sort((a, b) => a - b);
  const round = (n: number | undefined): number | null => (n === undefined ? null : Math.round(n * 10) / 10);
  return { trials: mine.length, restored: mine.filter((t) => t.restored).length, p95Ms: round(ms[Math.ceil(ms.length * 0.95) - 1]), maxMs: round(ms.at(-1)) };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const git = (...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const trials: Trial[] = [];
  for (let i = 0; i < 20; i++) trials.push(await stopTrial(PHASES[i % 2]!));
  // The preparation in each child is slow, so a few run side by side. Recovery itself is timed in this one process.
  const waiting = Array.from({ length: 20 }, (_, i) => PHASES[i % 2]!);
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, async () => { for (let p = waiting.shift(); p; p = waiting.shift()) trials.push(await killTrial(p)); }));
  const report = {
    format: 'axal.autonomy-interruptions/1', origin: 'synthetic', sourceCommit: git('rev-parse', 'HEAD'), cleanTree: git('status', '--porcelain') === '', node: process.version, platform: `${process.platform}-${process.arch}`,
    stop: summary(trials, 'stop'), recovery: summary(trials, 'kill'),
    limitations: ['Synthetic class with one small file. Larger targets take longer.', 'No recovery target has been agreed.', 'A killed process is not a power failure.', 'Run by its author.'],
  };
  console.log(JSON.stringify(report, null, 2));
  if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = trials.length === 40 && trials.every((t) => t.restored) ? 0 : 1;
}
