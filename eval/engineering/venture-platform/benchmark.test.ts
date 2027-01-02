import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { ProcessBackend, missingTool, type ExecutionBackend } from '../../../src/runner/index.ts';
import { replayDevelopment } from './benchmark.ts';
import { families, subjects } from './subjects.ts';

test('each engineering family has at least three public development cases', () => {
  for (const family of families) assert.equal(Object.keys(subjects).filter((id) => id.startsWith(`${family}-`)).length, 3, family);
});

test('one SQL bug rejects a plausible false fix and accepts two independently shaped queries', async () => {
  const clock = new ManualClock('2026-12-29T00:00:00.000Z');
  const { rows, digest, ...body } = await replayDevelopment(clock, new ProcessBackend({ clock }), ['d1-cursor-order']);
  assert.deepEqual(rows.map((row) => [row.reference.verdict, row.mutant.verdict, row.alternative?.verdict]), [['repaired', 'not_repaired', 'repaired']]);
  assert.deepEqual([body.origin, body.modelCredit, body.realModel, body.qualification, body.costPerAcceptedModelChange], ['public-synthetic', 0, 'NOT_RUN', 'NOT_RUN', null]);
  assert.equal(digest, digestOf({ ...body, rows }));
});

test('an unavailable runner earns no detection, repair or mutation credit', async () => {
  const clock = new ManualClock('2026-12-29T00:00:00.000Z');
  const host = new ProcessBackend({ clock });
  const blocked: ExecutionBackend = { id: host.id, isolation: host.isolation, environment: () => host.environment(), run: async () => missingTool(clock) };
  const report = await replayDevelopment(clock, blocked, ['venture-ux-deck-state']);
  assert.deepEqual([report.metrics.detected, report.metrics.referencesAccepted, report.metrics.plantedMutantsKilled, report.metrics.falseFixes], [0, 0, 0, 0]);
  assert.equal(report.rows[0]?.reference.verdict, 'incomplete');
  assert.deepEqual([report.metrics.reproductionMs, report.metrics.localMsPerAcceptedReference], [[], null]);
});
