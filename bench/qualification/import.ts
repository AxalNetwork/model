/**
 * Makes a private draft from one measurement. It reads four files, checks that they belong together and keeps totals and digests only.
 *   node bench/qualification/import.ts --card card.json --report report.json --trials trials.json --meta meta.json --snapshot snapshot.json --out .axal/readiness/draft.json
 * `--verdict verdict.json` is needed as well when the gates came from a profile.
 * `snapshot` is an input of `readiness` without this result, for example `bench/qualification/readiness.json`.
 */
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import type { Evidence } from './evidence.ts';
import { readJson, writePrivate } from './files.ts';
import { parseReadiness, resultFrom, type ReadinessInput, type ResultMeta, type Verdict } from './readiness.ts';
import type { Scorecard } from './scorecard.ts';

const NAMES = ['card', 'report', 'trials', 'meta', 'snapshot', 'out'] as const;
try {
  const { values } = parseArgs({ options: Object.fromEntries([...NAMES, 'verdict' as const].map((n) => [n, { type: 'string' as const }])) });
  for (const n of NAMES) if (!values[n]) throw new AxalError('ARGUMENT_MISSING', `--${n}`);
  const read = (n: (typeof NAMES)[number]): unknown => readJson(values[n] as string);
  const meta = read('meta') as ResultMeta & { asOf: string };
  const { asOf, ...rest } = meta, before = parseReadiness(read('snapshot'));
  const result = resultFrom(read('card') as Scorecard, { report: read('report'), trials: read('trials') } as Evidence, rest, values['verdict'] ? readJson(values['verdict'] as string) as Verdict : null);
  const draft: ReadinessInput = { ...before, asOf, context: 'draft', results: [...before.results, result] };
  writePrivate(values['out'] as string, parseReadiness(draft));
  console.log(`added ${result.resultId}. It is a draft and qualifies nothing.`);
} catch (e) {
  console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'the import failed');
  process.exitCode = 1;
}
