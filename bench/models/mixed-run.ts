/**
 * Compares immediate refusal with a short queue on the same simulated work (#144).
 *   node bench/models/mixed-run.ts --host m5-pro-64 [--seed s1] [--minutes 60] [--callers 1,2,4,8] [--build yes|no] [--json]
 * It calls no model. Every number is simulated from the assumptions at the top of `mixed.ts`.
 */
import { pathToFileURL } from 'node:url';
import { AxalError } from '#shared';
import { loadTiers } from '../hardware/plan.ts';
import { compare, makeTrace, table, type Comparison } from './mixed.ts';

const KNOWN = ['--host', '--seed', '--minutes', '--callers', '--build', '--json'];
const wrong = (what: string): never => { throw new AxalError('CONFIG_INVALID', what); };
export async function main(argv: readonly string[]): Promise<string> {
  const o = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]!; if (!KNOWN.includes(name) || o.has(name)) wrong(`${name} is unknown or given twice`);
    o.set(name, name === '--json' ? '' : argv[i += 1] ?? wrong(`${name} needs a value`));
  }
  const whole = (value: string, highest: number): number => (/^[1-9]\d{0,3}$/.test(value) && Number(value) <= highest ? Number(value) : wrong(`${value} is not a whole number from 1 to ${highest}`));
  const hosts = loadTiers().hosts.filter((h) => h.runsModels && h.memoryGiB !== null), host = hosts.find((h) => h.id === o.get('--host')) ?? wrong(`--host is one of ${hosts.map((h) => h.id).join(', ')}`);
  const minutes = whole(o.get('--minutes') ?? '60', 240), callers = (o.get('--callers') ?? '1,2,4,8').split(',').map((c) => whole(c, 8)), build = o.get('--build');
  if (build !== undefined && build !== 'yes' && build !== 'no') wrong('--build is yes or no');
  const all: Comparison[] = [];
  for (const b of build === undefined ? [false, true] : [build === 'yes']) for (const c of callers) all.push(await compare(host, b, makeTrace(o.get('--seed') ?? 's1', c, minutes * 60_000)));
  return o.has('--json') ? JSON.stringify(all) : table(host.id, all);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).then((s) => { process.stdout.write(`${s}\n`); }, (e: Error) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
