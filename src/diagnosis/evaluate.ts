/** node src/diagnosis/evaluate.ts --cases DIR [--exclude id,id] [--misses] [--json] */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { digestOf } from '#shared';
import { expand, type CompactCase, type Label } from './cases.ts';
import { CLASSIFIER_VERSION, diagnose } from './classify.ts';
import type { Cause } from './contract.ts';

export interface Evaluation {
  classifierVersion: string; casesDigest: string; labelsDigest: string;
  answerable: { total: number; correct: number; accuracy: number };
  /** Cases without enough evidence. Any answer other than "insufficient" is a false claim. */
  unanswerable: { total: number; inconclusive: number };
  confusion: Record<string, Record<string, number>>;
  misses: { id: string; title: string; expected: Cause; got: Cause; why: string }[];
  timing: { jobs: number; queueMinutes: number; runMinutes: number };
}

export function evaluate(cases: CompactCase[], labels: Record<string, Label>, exclude: ReadonlySet<string> = new Set()): Evaluation {
  const out: Evaluation = { classifierVersion: CLASSIFIER_VERSION, casesDigest: digestOf(cases), labelsDigest: digestOf(labels), answerable: { total: 0, correct: 0, accuracy: 0 }, unanswerable: { total: 0, inconclusive: 0 }, confusion: {}, misses: [], timing: { jobs: 0, queueMinutes: 0, runMinutes: 0 } };
  for (const item of cases) {
    if (exclude.has(item.id)) continue;
    const label = labels[item.id];
    if (!label) throw new Error(`${item.id} has no label`);
    const result = diagnose(expand(item));
    const got = result.hypotheses[0]?.cause ?? 'insufficient-evidence';
    (out.confusion[label.cause] ??= {})[got] = (out.confusion[label.cause]![got] ?? 0) + 1;
    if (label.cause === 'insufficient-evidence') { out.unanswerable.total += 1; if (got === label.cause) out.unanswerable.inconclusive += 1; } else { out.answerable.total += 1; if (got === label.cause) out.answerable.correct += 1; }
    if (got !== label.cause) out.misses.push({ id: item.id, title: item.title, expected: label.cause, got, why: label.why });
    for (const job of result.timing) { out.timing.jobs += 1; out.timing.queueMinutes += (job.queueMs ?? 0) / 60_000; out.timing.runMinutes += (job.runMs ?? 0) / 60_000; }
  }
  out.answerable.accuracy = out.answerable.total ? out.answerable.correct / out.answerable.total : 0;
  return out;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { cases: { type: 'string' }, exclude: { type: 'string' }, misses: { type: 'boolean' }, json: { type: 'boolean' } } });
  if (!values.cases) throw new Error('--cases is required');
  const load = (name: string): unknown => JSON.parse(readFileSync(join(values.cases!, name), 'utf8')) as unknown;
  const result = evaluate(load('cases.json') as CompactCase[], load('labels.json') as Record<string, Label>, new Set(values.exclude?.split(',')));
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    const { misses, confusion, ...rest } = result;
    console.log(JSON.stringify(rest, null, 2));
    for (const [expected, row] of Object.entries(confusion).sort()) console.log(`${expected.padEnd(24)} ${Object.entries(row).sort((a, b) => b[1] - a[1]).map(([got, n]) => `${got} ${n}`).join(', ')}`);
    if (values.misses) for (const miss of misses) console.log(`MISS ${miss.id} ${miss.title}: expected ${miss.expected}, got ${miss.got}. ${miss.why}`);
  }
}
