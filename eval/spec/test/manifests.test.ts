/** The two public manifests in Git. The packs are private, so this proves nothing about the cases themselves. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { digestOf } from '#shared';
import { evalIssues, loadGates, quotaIssues, type SplitManifest } from '../index.ts';

const load = (split: SplitManifest['split']): SplitManifest => JSON.parse(readFileSync(new URL(`../manifests/${split}.json`, import.meta.url), 'utf8')) as SplitManifest;
const manifests = [load('development'), load('qualification')];

test('each manifest is intact, meets its quota and names the gates in force', () => {
  for (const m of manifests) {
    assert.deepEqual([evalIssues('SplitManifest', m), quotaIssues(m)], [[], []], m.split);
    // Changed gates would judge these cases by rules that were not fixed when they were sealed.
    assert.equal(m.gatesDigest, digestOf(loadGates()), m.split);
  }
});

test('the splits share no case and no commitment, and start from one revision', () => {
  const all = manifests.flatMap((m) => m.cases);
  assert.equal(new Set(all.map((c) => c.caseId)).size, all.length);
  // Each commitment has its own salt, so equal ones mean that a salt was used twice.
  const commitments = [...all.flatMap((c) => [c.promptCommitment, c.goldCommitment]), ...manifests.map((m) => m.packCommitment)];
  assert.equal(new Set(commitments).size, commitments.length);
  assert.equal(new Set(manifests.map((m) => m.studioosPin)).size, 1);
});

test('a manifest shows case ids, categories and commitments only', () => {
  const keys = new Set(manifests.flatMap((m) => m.cases).flatMap((c) => Object.keys(c)));
  assert.deepEqual([...keys].sort(), ['caseId', 'goldCommitment', 'grader', 'promptCommitment', 'severity', 'stratum']);
});
