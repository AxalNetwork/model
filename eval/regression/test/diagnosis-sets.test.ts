/** The two opened diagnosis sets of Session 06, against both readers. They are public, so they show regressions only. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sha256 } from '#shared';
import { expand, type CompactCase } from '../../../src/diagnosis/cases.ts';
import { diagnose } from '../../../src/diagnosis/index.ts';
import { DIAGNOSIS_SETS } from '../workloads/engine.ts';

type Second = Record<string, { cause: string; why: string; sure: boolean }>;
const fixture = (set: string, file: string): string => readFileSync(new URL(`../../../fixtures/diagnosis/${set}/${file}.json`, import.meta.url), 'utf8');
const second = (set: string): string => readFileSync(new URL(`../diagnosis/${set}-second.json`, import.meta.url), 'utf8');

/** Published before the first prediction, in commits 0b8a452 and fe43cf0. `differ` and `arguable` were counted once, by hand. */
const FROZEN = {
  'blind-5': { cases: 'a845b1c32384952d5ea782e12d7a3e1b8cf93ce34834763f7c50e20604fbfecb', first: '4980c41f4415862090dde3f5bd76fb7812d5b8958d37136cc0df5478a39fddfc', second: 'f8f8a318fe99ed13fcab45857355cdfef6a635df28e564e4d53cb592bd317d8f', differ: 0, arguable: 8 },
  'blind-6': { cases: 'f4f88d802321e924f284d1424a621be336a14b0cf39720df29cdbfe9c8665935', first: '35fd1de3793600a54f897b169012044ab601ad5b80ca8991005105acf61bc02e', second: '692a9bfe340856b34bb02fe8cd865662920cde4e410677fe2af97303de318e11', differ: 2, arguable: 9 },
} as const;

for (const [set, want] of Object.entries(FROZEN)) test(`${set}: the classifier agrees with both readers wherever they agree and are sure`, () => {
  assert.deepEqual([sha256(fixture(set, 'cases')), sha256(fixture(set, 'labels')), sha256(second(set))], [want.cases, want.first, want.second].map((d) => `sha256:${d}`), 'the published digests');
  const cases = JSON.parse(fixture(set, 'cases')) as CompactCase[];
  const a = JSON.parse(fixture(set, 'labels')) as Second; const b = JSON.parse(second(set)) as Second;
  assert.deepEqual(Object.keys(b).sort(), cases.map((c) => c.id).sort());
  const differ = cases.filter((c) => a[c.id]!.cause !== b[c.id]!.cause);
  assert.deepEqual([cases.length, differ.length, cases.filter((c) => !b[c.id]!.sure).length], [40, want.differ, want.arguable]);
  const misses = cases.filter((c) => !differ.includes(c) && b[c.id]!.sure && (diagnose(expand(c)).hypotheses[0]?.cause ?? 'insufficient-evidence') !== b[c.id]!.cause);
  assert.deepEqual(misses.map((c) => c.id), []);
});

test('the regression workload covers every opened set', () => { assert.deepEqual([...DIAGNOSIS_SETS], ['blind', 'blind-2', 'blind-3', 'blind-4', 'blind-5', 'blind-6']); });
