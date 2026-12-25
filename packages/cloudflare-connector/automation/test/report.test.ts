import assert from 'node:assert/strict';
import { test } from 'node:test';
import { costAttribution } from '../../testing/report.ts';

test('a bill is split without losing, inventing or silently moving money', () => { const r = costAttribution(); assert.deepEqual([r.balanced, r.movedWithoutRule], [r.bills, 0]); });
