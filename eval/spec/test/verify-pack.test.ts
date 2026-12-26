import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf } from '#shared';
import { CALIBRATION, readTree } from '../calibration/cases.ts';
import type { PrivatePack } from '../index.ts';
import { soundnessIssues } from '../verify-pack.ts';

const pack = (change: (c: PrivatePack['cases'][number]) => void = () => {}, id = ''): PrivatePack => {
  const cases = CALIBRATION.map((c) => ({ salt: 'ab'.repeat(16), ...structuredClone(c) }));
  for (const c of cases) if (c.prompt.caseId === id) change(c);
  return { schemaVersion: 'axal.eval-pack/1', split: 'development', packSalt: 'cd'.repeat(16), timeBoundary: '2026-11-20T00:00:00.000Z', cases };
};
const codes = (p: PrivatePack): string[] => soundnessIssues(p, readTree).map((i) => `${i.code} ${i.path}`);

test('every calibration case can be passed by its own gold and by nothing empty', () => assert.deepEqual(codes(pack()), []));

test('a case that its own gold cannot pass is reported', () => {
  assert.deepEqual(codes(pack((c) => { c.gold.facts[0]!.spans[0]!.digest = digestOf('other text'); }, 'cal-queue-retries')), ['SPAN_MISMATCH /cal-queue-retries', 'UNPASSABLE_CASE /cal-queue-retries']);
  assert.deepEqual(codes(pack((c) => { c.gold.facts[0]!.key = 'other'; }, 'cal-queue-retries')), ['UNPASSABLE_CASE /cal-queue-retries']);
  assert.deepEqual(codes(pack((c) => { c.gold.causes = []; }, 'cal-ci-cause')), ['UNPASSABLE_CASE /cal-ci-cause']);
});

test('a case that an empty answer passes is reported', () => {
  assert.deepEqual(codes(pack((c) => { c.gold.findings = []; }, 'cal-tenant-read')), ['EMPTY_ANSWER_PASSES /cal-tenant-read']);
});
