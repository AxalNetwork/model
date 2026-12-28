/**
 * Scores diagnosis records on broken commits whose labels were proved by running them.
 *
 *   node src/diagnosis/test/score-plants.ts src/diagnosis/test/plants/plants-1.json [--misses]
 */
import { readFileSync } from 'node:fs';
import { Workbench } from '../../graph/test/helpers.ts';
import { applied, grade, recordOf, runTools, type Plant, type PlantResult } from './bench.ts';

const [file, flag] = process.argv.slice(2);
const plants = JSON.parse(readFileSync(file!, 'utf8')) as Plant[];
const bench = new Workbench();
const results: PlantResult[] = [];
const queue = plants.map((plant, index) => ({ plant, index }));
const next = async (): Promise<void> => {
  for (let item = queue.shift(); item; item = queue.shift()) {
    const { plant } = item;
    const head = applied(plant.base, plant.change);
    const [before, now] = [await runTools(plant.base, plant.tool), await runTools(head, plant.tool)];
    results[item.index] = grade(plant, await recordOf(bench, plant.base, head, now, before));
  }
};
try { await Promise.all([next(), next(), next()]); } finally { bench.remove(); }
const answered = results.filter((one) => one.record.causes.some((cause) => cause.status === 'supported'));
const count = (test: (one: PlantResult) => boolean): number => results.filter(test).length;
console.log(JSON.stringify({
  cases: results.length, firstCauseRight: count((one) => one.first), everyFaultNamed: count((one) => one.all),
  withSupportedCause: answered.length, supportedAndInnocent: count((one) => one.wrong.length > 0), faultRuledOut: count((one) => one.lost.length > 0), noSymptomRead: count((one) => one.symptoms === 0),
}, null, 1));
for (const one of results) {
  const plant = plants.find((item) => item.id === one.id)!;
  console.log(`${one.id} ${one.first ? 'first' : 'NOT-FIRST'} ${one.all ? 'all' : 'NOT-ALL'} supported=[${one.supported.join(' ')}]${one.wrong.length ? ` WRONG=[${one.wrong.join(' ')}]` : ''}${one.lost.length ? ` RULED-OUT=[${one.lost.join(' ')}]` : ''}`);
  if (flag === '--misses' && (!one.first || !one.all || one.wrong.length || one.lost.length)) console.log(JSON.stringify({ title: plant.title, why: plant.why, fault: plant.faultPaths, symptoms: one.record.symptoms.map((item) => `${item.id} ${item.code} ${item.subject} base:${item.onBase}`), causes: one.record.causes.map((item) => `${item.status} ${item.mechanism} [${item.symptoms}] ${item.claim}`), ruledOut: one.record.ruledOut, open: one.record.uncertainty }, null, 1));
}
