/**
 * Measures conflict detection offline: `node packages/cloudflare-connector/testing/conflict-bench.ts [shape] [other conflicts.ts]`.
 * Each measurement runs in a process of its own, so one does not leave memory for the next. With another file, the two
 * take turns on the same machine and must give the same digest. Without a shape it takes a few minutes.
 */
import { execFileSync } from 'node:child_process';
import { cpus } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digestOf } from '../contracts.ts';
import { eachReading, manyReadings, SHAPES } from './many-readings.ts';
import type { Examined, Observation, StreamExamined } from '../observations/index.ts';

type Shape = (typeof SHAPES)[number]; type Result = { digest: string; ms: number; peakMiB: number; outputKiB: number; conflicts: number };
type Module = { examineReadings: (o: readonly Observation[]) => Examined; examineStream?: (source: () => Iterable<Observation>) => StreamExamined };
const [mode, shape, size, file = ''] = process.argv.slice(2);
const peak = (): number => process.resourceUsage().maxRSS / 1024;
const textOf = (found: Examined | StreamExamined | undefined): string => { if (!found || !('copies' in found)) throw new Error('not everything was compared'); return digestOf({ conflicts: found.conflicts, copies: found.copies, setAside: found.setAside }); };

if (mode === 'array' || mode === 'stream') {
  const { examineReadings, examineStream } = await import(file) as Module; const n = Number(size);
  // A stream makes its readings while it runs, so its time contains that work and its memory contains the readings it holds.
  const list = mode === 'array' ? manyReadings(shape as Shape, n) : []; globalThis.gc?.(); const before = peak(); const start = performance.now();
  const found: Examined | StreamExamined | undefined = mode === 'array' ? examineReadings(list) : examineStream?.(() => eachReading(shape as Shape, n)); const ms = performance.now() - start; const peakMiB = peak() - before;
  const digest = textOf(found); const conflicts = found?.conflicts.length ?? 0; const outputKiB = Math.round(Buffer.byteLength(JSON.stringify(found)) / 1024);
  process.stdout.write(JSON.stringify({ digest, ms, peakMiB, outputKiB, conflicts } satisfies Result));
} else {
  const here = new URL('../observations/conflicts.ts', import.meta.url).href; const [only, otherFile] = [mode, shape]; const other = otherFile ? pathToFileURL(otherFile).href : null; const rounds = 9;
  const run = (how: string, s: string, n: number, module: string): Result => JSON.parse(execFileSync(process.execPath, ['--expose-gc', '--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), how, s, String(n), module], { encoding: 'utf8' })) as Result;
  const at = (list: number[], share: number): number => [...list].sort((a, b) => a - b)[Math.ceil(share * list.length) - 1] ?? 0;
  process.stdout.write(`Node ${process.version}, ${cpus()[0]?.model ?? 'unknown'}, ${rounds} processes each. peakMiB: extra memory at the peak. outputKiB: the answer as JSON.\n`);
  for (const s of SHAPES.filter((x) => only === undefined || x === only)) for (const n of [1_000, 10_000, 50_000]) {
    const variants: [string, string, string][] = [...(other ? [['other', 'array', other] as [string, string, string]] : []), ['array', 'array', here], ['stream', 'stream', here]]; const seen = new Map<string, Result[]>(variants.map(([name]) => [name, []]));
    for (let i = 0; i < rounds; i += 1) for (const [name, how, module] of variants) seen.get(name)?.push(run(how, s, n, module));
    if (new Set([...seen.values()].flat().map((r) => r.digest)).size !== 1) throw new Error(`the answers differ: ${s} ${n}`);
    for (const [name, list] of seen) process.stdout.write(`${JSON.stringify({ shape: s, size: n, variant: name, p50ms: Math.round(at(list.map((r) => r.ms), 0.5)), p95ms: Math.round(at(list.map((r) => r.ms), 0.95)), peakMiB: Math.round(at(list.map((r) => r.peakMiB), 0.5)), outputKiB: list[0]?.outputKiB, conflicts: list[0]?.conflicts })}\n`);
  }
}
