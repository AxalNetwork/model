import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { T0 } from '#test-support/records';
import { blockers, readManifest, readRecord, runDrills, type RunRecord } from './record.ts';
import { SCENARIOS, type Scenario } from './scenarios.ts';

const manifest = readManifest();
const by = (operator: string) => ({ operator, sourceCommit: 'a'.repeat(40), cleanTree: true, clock: new ManualClock(T0) });
const good: Scenario = async () => ({ observed: 'Fine', detectMs: 3, haltMs: 5, restoreMs: 9, verifyMs: 4, lostRecords: 0, remainingRisk: 'None known' });
const all = Object.fromEntries(manifest.scenarios.map((s) => [s.id, good]));
const resealed = (r: RunRecord, over: Partial<RunRecord>): RunRecord => { const { digest: _, ...rest } = { ...r, ...over }; return { ...rest, digest: digestOf(rest) }; };

test('every scenario in the manifest has a drill, and every drill is in the manifest', () => {
  assert.deepEqual(manifest.scenarios.map((s) => s.id).sort(), Object.keys(SCENARIOS).sort());
});

// `clean-install` clones the last commit and starts npm, so it runs with `npm run drills`, also in CI.
for (const [id, scenario] of Object.entries(SCENARIOS)) if (id !== 'clean-install') test(`drill: ${id}`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-drill-test-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  assert.ok((await scenario(dir)).observed);
});

test('a failed or missing drill is recorded, without its message, and the others still run', async () => {
  const [first, second] = manifest.scenarios;
  assert.ok(first && second);
  const { [second.id]: _, ...rest } = all;
  const record = await runDrills({ ...rest, [first.id]: async () => { throw new Error(['', 'home', 'somebody'].join('/')); } }, manifest, by('operator-a'));
  assert.deepEqual(record.results.slice(0, 3).map((r) => r.status), ['failed', 'failed', 'passed']);
  assert.equal(JSON.stringify(record).includes('somebody'), false);
  assert.ok(blockers(manifest, [record]).includes(`operator-a: ${first.id} did not pass.`));
});

test('an edited record, or one with a private path, is refused', async () => {
  const record = await runDrills(all, manifest, by('operator-a'));
  assert.throws(() => readRecord({ ...record, cleanTree: false }), { code: 'DIGEST_MISMATCH' });
  const leaky = record.results.map((r) => ({ ...r, observed: ['', 'home', 'somebody', 'state.sqlite'].join('/') }));
  assert.throws(() => readRecord(resealed(record, { results: leaky })), { code: 'RECORD_INVALID' });
});

test('signoff needs two operators, one manifest, one commit, clean trees and approved targets that were met', async () => {
  const a = await runDrills(all, manifest, by('operator-a'));
  const b = await runDrills(all, manifest, by('operator-b'));
  const targets = (haltMs: number, restoreMs: number, maxLostRecords: number) => ({ ...manifest, targets: { state: 'approved' as const, detectMs: 3, haltMs, restoreMs, verifyMs: 4, maxLostRecords } });
  assert.deepEqual(blockers(manifest, [a, b]), ['Recovery targets: owner decision pending.']);
  assert.deepEqual(blockers(targets(5, 9, 0), [a, b]), []);
  assert.equal(blockers(targets(4, 9, 0), [a, b]).length, 2 * manifest.scenarios.length);
  assert.equal(blockers(targets(5, 8, 0), [a, b]).length, 2 * manifest.scenarios.length);
  const ready = targets(5, 9, 0);
  const lossy = resealed(b, { results: b.results.map((r, i) => (i ? r : { ...r, lostRecords: 1 })) });
  assert.equal(blockers(ready, [a, lossy]).length, 1);
  assert.equal(blockers(ready, [a, a]).length, 1);
  assert.deepEqual(blockers(ready, [a, resealed(b, { sourceCommit: 'b'.repeat(40) })]), ['The runs used different commits.']);
  assert.deepEqual(blockers(ready, [a, resealed(b, { cleanTree: false })]), ['A run used uncommitted changes.']);
  assert.deepEqual(blockers(ready, [a, b, resealed(b, { manifestDigest: digestOf('other') })]), ['A run record is for another manifest.']);
  assert.ok(blockers({ ...ready, targets: { ...ready.targets, haltMs: null } }, [a, b]).includes('Recovery targets: owner decision pending.'));
});

test('a time that nobody measured, or a scenario with two results, blocks signoff', async () => {
  const ready = { ...manifest, targets: { state: 'approved' as const, detectMs: 3, haltMs: 5, restoreMs: 9, verifyMs: 4, maxLostRecords: 0 } };
  const a = await runDrills(all, manifest, by('operator-a'));
  const b = await runDrills(all, manifest, by('operator-b'));
  const blank = resealed(b, { results: b.results.map((r) => ({ ...r, detectMs: null, haltMs: null, restoreMs: null, verifyMs: null, lostRecords: null })) });
  const expected = manifest.scenarios.flatMap((s) => s.measures.map((m) => `operator-b: ${s.id} did not measure ${m}.`));
  for (const m of ['haltMs', 'restoreMs', 'lostRecords']) assert.ok(expected.some((e) => e.endsWith(`${m}.`)), m);
  assert.deepEqual(blockers(ready, [a, blank]), expected);
  const twice = resealed(b, { results: [...b.results, { ...(b.results[0] as RunRecord['results'][number]), status: 'failed' }] });
  assert.equal(blockers(ready, [a, twice]).length, 1);
  assert.throws(() => readRecord(twice), { code: 'RECORD_INVALID' });
});

test('two simulated role labels and CI cannot substitute for independent operators', async () => {
  const ready = { ...manifest, targets: { state: 'approved' as const, detectMs: 3, haltMs: 5, restoreMs: 9, verifyMs: 4, maxLostRecords: 0 } };
  const a = await runDrills(all, ready, { ...by('operator-a'), simulated: true });
  const b = await runDrills(all, ready, { ...by('operator-b'), simulated: true });
  const ci = await runDrills(all, ready, by('ci'));
  assert.deepEqual(blockers(ready, [a, b, ci]), ['Two operators have not both run this manifest.', 'Simulated runs cannot supply independent operator approval.']);
  assert.equal(ci.simulated, true);
});

test('the drills measure what the manifest asks for', async (t) => {
  for (const s of manifest.scenarios.filter((x) => x.measures.length)) {
    const dir = mkdtempSync(join(tmpdir(), 'axal-drill-test-'));
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    const seen = await (SCENARIOS[s.id] as Scenario)(dir);
    for (const m of s.measures) assert.notEqual(seen[m], null, `${s.id} ${m}`);
  }
});
