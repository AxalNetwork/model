/** `npm run drills -- --operator <role label> [--out <file>]` runs every drill. With `--signoff` it reads the saved records. */
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { systemClock } from '#shared';
import { blockers, readManifest, readRecord, runDrills } from './record.ts';
import { SCENARIOS } from './scenarios.ts';

const { values } = parseArgs({ options: { operator: { type: 'string' }, out: { type: 'string' }, signoff: { type: 'boolean', default: false }, simulated: { type: 'boolean', default: false } } });
const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const manifest = readManifest();
if (values.signoff) {
  const records = globSync('drills/records/*.json', { cwd: root }).sort().map((name) => readRecord(JSON.parse(readFileSync(`${root}${name}`, 'utf8'))));
  const open = blockers(manifest, records);
  console.log(open.length ? `Signoff is blocked:\n- ${open.join('\n- ')}` : 'Nothing blocks signoff. A named person must still sign.');
  process.exitCode = open.length ? 1 : 0;
} else if (!values.operator) { console.error('--operator is required: a role label such as operator-b, not a name'); process.exitCode = 2; } else {
  const record = await runDrills(SCENARIOS, manifest, { operator: values.operator, sourceCommit: git('rev-parse', 'HEAD'), cleanTree: git('status', '--porcelain') === '', simulated: values.simulated, clock: systemClock });
  for (const r of record.results) console.log(`${r.status === 'passed' ? 'pass' : 'FAIL'}  ${r.id}: ${r.observed}`);
  if (values.out) writeFileSync(values.out, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`manifest ${record.manifestDigest}`);
  process.exitCode = record.results.every((r) => r.status === 'passed') ? 0 : 1;
}
