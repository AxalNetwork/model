import assert from 'node:assert/strict';
import test from 'node:test';
import { killTrial, PHASES, stopTrial, summary, type Trial } from './interruptions.ts';

// The full 40 trials run with `node drills/autonomy/interruptions.ts`. One of each kind is enough here.
for (const phase of PHASES) test(`a stop and a killed process during ${phase} both end at the last approved version`, async () => {
  const trials = await Promise.all([stopTrial(phase), killTrial(phase)]);
  assert.deepEqual(trials.map((t) => [t.interruption, t.restored]), [['stop', true], ['kill', true]]);
});

test('the summary counts failures and does not invent times', () => {
  const t = (ms: number, restored = true): Trial => ({ interruption: 'stop', phase: 'build', ms, restored });
  assert.deepEqual(summary([...Array.from({ length: 19 }, (_, i) => t(i + 1)), t(100, false)], 'stop'), { trials: 20, restored: 19, p95Ms: 19, maxMs: 100 });
  assert.deepEqual(summary([], 'kill'), { trials: 0, restored: 0, p95Ms: null, maxMs: null });
});
