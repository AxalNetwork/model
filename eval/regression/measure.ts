/**
 * Runs the exact suite and the timed cells, and writes one receipt.
 *   node eval/regression/measure.ts --out receipt.json [--samples 20]
 * Takes about two minutes. It uses no network and only the synthetic fixtures of this folder.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { digestOf } from '#shared';
import { compare, loadBudgets } from './compare.ts';
import { runSuite } from './suite.ts';
import { environmentDigest, measureTypecheck } from './timed.ts';

const { values } = parseArgs({ options: { out: { type: 'string' }, samples: { type: 'string', default: '20' } } });
const git = (...args: string[]): string => execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
const file = loadBudgets();
const source = { sourceCommit: git('rev-parse', 'HEAD'), cleanTree: git('status', '--porcelain') === '' };
const typescriptOnly = { ...file, budgets: file.budgets.filter((b) => b.area === 'typescript_build') };
const suite = await runSuite(environmentDigest());
const cells = measureTypecheck(['baseline', 'control', 'typeExplosion'], Number(values.samples));
const report = (name: 'control' | 'typeExplosion') => compare(cells.get('baseline')!, cells.get(name)!, typescriptOnly);
const timed = { control: report('control'), knownSlowdown: report('typeExplosion') };
const body = { schemaVersion: 'axal.regression-receipt/1', measuredAt: new Date().toISOString(), node: process.version, ...source, suite, timed, samples: Object.fromEntries(cells) };
const receipt = { ...body, digest: digestOf(body) };
if (values.out) writeFileSync(values.out, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(`exact suite: ${suite.verdict}; defects detected ${suite.defects.detected}/${suite.defects.seeded}; critical blocked ${suite.defects.criticalBlocked}/${suite.defects.critical}; false positives ${suite.controls.falsePositives.length}/${suite.controls.total}`);
for (const [name, r] of Object.entries(timed)) for (const d of r.deltas) console.log(`${name} ${d.metric} ${d.condition}: ${d.status}${d.ratio === null ? '' : ` ratio ${d.ratio.toFixed(3)}`}${d.interval ? ` [${d.interval.map((x) => x.toFixed(3)).join(', ')}] n=${d.baseline!.n}+${d.candidate!.n} p50 ${d.baseline!.p50.toFixed(0)}->${d.candidate!.p50.toFixed(0)} ms p95 ${d.baseline!.p95.toFixed(0)}->${d.candidate!.p95.toFixed(0)} ms` : ''}`);
console.log(receipt.digest);
