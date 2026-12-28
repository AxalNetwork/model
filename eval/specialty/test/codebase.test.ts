import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { digestOf } from '#shared';
import { CALIBRATION, TREE } from '../../spec/calibration/cases.ts';
import { gitReader, publishManifest, type PrivatePack, type SplitManifest } from '../../spec/index.ts';
import { casesSummary, codebaseCases, gradeCandidate, questionsOf, runCandidate, type EvidenceSelection } from '../index.ts';
import { FILES, REFUSES, RIGHT, setup } from './candidate.support.ts';

const folder = mkdtempSync(join(tmpdir(), 'axal-codebase-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: folder, encoding: 'utf8' }).trim();
const put = (tree: Readonly<Record<string, string>>): string => { for (const [p, t] of Object.entries(tree)) { mkdirSync(dirname(join(folder, p)), { recursive: true }); writeFileSync(join(folder, p), t); } git('add', '-A'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD'); };
git('init', '-q');
const pinned = put(TREE);
// The clone goes on: a later commit holds another number of retries, and the pinned questions must not see it.
put({ 'config/service.toml': TREE['config/service.toml']!.replace(/3/g, '7'), 'later.txt': 'the fix' });
const read = gitReader(folder);

/** A sealed pack of synthetic cases, in the form of the real ones: two questions with citations and one of another kind. */
const pack: PrivatePack = {
  schemaVersion: 'axal.eval-pack/1', split: 'development', packSalt: 'ab'.repeat(16), timeBoundary: '2026-11-20T00:00:00.000Z',
  cases: [0, 1, 5].map((i) => { const { prompt, gold } = CALIBRATION[i]!; const caseId = prompt.caseId.replace('cal-', 'dev-'); return { salt: 'cd'.repeat(16), prompt: { ...prompt, caseId, split: 'development', base: { kind: 'studioos_commit', sha: pinned } }, gold: { ...gold, caseId } }; }),
};
const manifest = publishManifest(pack, { revision: 1, frozenAt: '2026-12-25T00:00:00.000Z', studioosPin: pinned, gatesDigest: digestOf('gates'), outstanding: ['synthetic'] });
const selection: EvidenceSelection = { schemaVersion: 'axal.evidence-selection/1', packCommitment: manifest.packCommitment, selectedBy: 'human:reader', sawAnswers: false, files: { 'dev-queue-retries': FILES, 'dev-engine-running': FILES } };

test('a sealed pack gives every question with citations, read at the pinned commit', async () => {
  const cases = codebaseCases(manifest, pack, selection, read);
  assert.deepEqual({ ...casesSummary(cases), digest: null }, { cases: 2, answerable: 1, critical: 0, facts: 2, digest: null });
  const h = setup([REFUSES, RIGHT], { pack: cases, read });
  const approval = h.sign(); const run = await runCandidate(h.options(approval));
  assert.ok(!JSON.stringify(h.seen).includes('the fix'));
  const g = gradeCandidate(run, cases, read, h.host(approval));
  assert.deepEqual([run.split, g.report.metrics['passRate']!.numerator, g.report.metrics['abstentionRecall']!.numerator, g.unconfirmed, g.evidence], ['development', 2, 1, [], { shown: 1, answerable: 1 }]);
  assert.equal(JSON.stringify(run).includes('calibration-jobs'), true, 'the run holds answers, so it stays private');
});

test('another pack, a part of it or a choice made with the answers is refused', () => {
  const refuse = (code: string, over: { pack?: PrivatePack; selection?: unknown; read?: typeof read }): void => { assert.throws(() => codebaseCases(manifest, over.pack ?? pack, over.selection ?? selection, over.read ?? read), { code }); };
  refuse('COMMITMENT_MISMATCH', { pack: { ...pack, cases: pack.cases.slice(0, 2) } });
  refuse('COMMITMENT_MISMATCH', { pack: { ...pack, cases: pack.cases.map((c) => ({ ...c, gold: { ...c.gold, negativeCases: ['x'] } })) } });
  for (const over of [{ sawAnswers: true }, { selectedBy: 'me' }, { packCommitment: digestOf('x') }, { note: 'x' }, { files: { 'dev-queue-retries': FILES } }, { files: { ...selection.files, 'dev-ci-cause': FILES } }, { files: { ...selection.files, 'dev-queue-retries': [] } }]) refuse('SELECTION_INVALID', { selection: { ...selection, ...over } });
  refuse('EVIDENCE_REFUSED', { selection: { ...selection, files: { ...selection.files, 'dev-queue-retries': ['later.txt'] } } });
  refuse('EVIDENCE_MISSING', { read: () => null });
  try { codebaseCases(manifest, { ...pack, cases: pack.cases.slice(1) }, selection, read); assert.fail(); } catch (e) { assert.ok(!(e as Error).message.includes('dev-')); }
});

test('the real sealed sets are too small for the gates in force', () => {
  const count = (split: string): number => (JSON.parse(readFileSync(new URL(`../../spec/manifests/${split}.json`, import.meta.url), 'utf8')) as SplitManifest).cases.filter((c) => c.grader === 'answer_with_citations').length;
  assert.deepEqual([count('development'), count('qualification')], [20, 24], 'docs/qualification/FIRST_RUN.md tells what follows from these numbers');
  assert.equal(questionsOf([]).length, 0);
});
