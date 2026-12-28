/**
 * Measures conflict detection offline: `node packages/cloudflare-connector/testing/conflict-bench.ts`.
 * Each measurement runs in a process of its own, so one does not leave memory for the next.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { manyReadings, SHAPES } from './many-readings.ts';
import type { Conflict, Observation } from '../observations/index.ts';

const [shape, size, file = '../observations/conflicts.ts'] = process.argv.slice(2);
const module = file.startsWith('.') ? new URL(file, import.meta.url).href : pathToFileURL(file).href;
if (shape && size) {
  const { conflictsOf } = await import(module) as { conflictsOf: (o: readonly Observation[]) => Conflict[] };
  const list = manyReadings(shape as (typeof SHAPES)[number], Number(size)); const before = process.resourceUsage().maxRSS;
  const start = performance.now(); const found = conflictsOf(list); const ms = performance.now() - start;
  process.stdout.write(JSON.stringify({ shape, size: Number(size), ms: Math.round(ms), extraPeakMiB: Math.round((process.resourceUsage().maxRSS - before) / 1024), conflicts: found.length, outputKiB: Math.round(Buffer.byteLength(JSON.stringify(found)) / 1024) }));
} else {
  const run = (s: string, n: number): string => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), s, String(n), module.startsWith('file:') ? fileURLToPath(module) : module], { encoding: 'utf8' });
  for (const s of SHAPES) for (const n of [1_000, 10_000, 50_000]) process.stdout.write(`${run(s, n)}\n`);
}
