import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ManualClock } from '#shared';
import { directoryDocument, PROJECT } from '../../../security/testing.ts';
import { sha256 } from '../canonical.ts';
import { runIntake } from '../cli.ts';
import { openTrust, type TrustFile } from '../pair-review.ts';
import { checkRightsReviewers } from '../rights-reviewers.ts';
import type { RightsDecision } from '../types.ts';
import { privateFolder } from './private-folder.ts';
import { allow, allowRag, config, observe, tabsOf } from './synthetic.ts';

const PREPARER = 'agent:writer-1', REVIEWER = 'agent:reviewer-1';
const file = (directory: unknown = directoryDocument()): TrustFile => ({ schemaVersion: 'intake-reviewers/1', policyVersion: 'policy/1', directory, revokedKeys: [], revokedPrincipals: [], withdrawnReviews: [] });
const trustOf = (directory?: unknown) => { const b = Buffer.from(JSON.stringify(file(directory))); return openTrust(b, sha256(b), sha256, new ManualClock('2026-01-16T00:00:00.000Z')); };
const by = (over: Partial<RightsDecision> = {}) => allow(1, 'storage', { preparedBy: PREPARER, reviewer: REVIEWER, project: PROJECT, ...over });
/** The same list with one principal changed. */
const changed = (id: string, over: object) => { const d = directoryDocument() as { principals: { id: string }[] }; return { ...d, principals: d.principals.map((p) => (p.id === id ? { ...p, ...over } : p)) }; };
const check = (d: RightsDecision, strict = false, trust = trustOf() as ReturnType<typeof trustOf> | null) => { const r = checkRightsReviewers([d], trust, { strict }); return [r.decisions.length, Object.keys(r.refused).join(), r.unproven]; };

test('an approval counts when two people under different controllers stand behind it', () => {
  assert.deepEqual([check(by()), check(by(), true)], [[1, '', 0], [1, '', 0]]);
  assert.deepEqual(check(by({ reviewer: 'agent:reviewer-same-controller' })), [0, 'reviewer_not_independent', 0], 'two names, one controller');
  assert.deepEqual(check(by({ reviewer: PREPARER, preparedBy: REVIEWER })), [0, 'not_a_reviewer', 0]);
  assert.deepEqual(check(by(), false, trustOf(changed(REVIEWER, { active: false }))), [0, 'not_a_reviewer', 0]);
});

test('an approval for another project gives nothing here', () => {
  assert.deepEqual(check(by({ project: 'another-project' })), [0, 'other_project', 0]);
  const { project: _p, ...unnamed } = by();
  assert.deepEqual([check(unnamed), check(unnamed, true)], [[1, '', 0], [0, 'project_not_named', 0]]);
});

test('names that nobody can place are counted, and refused if the config asks for known reviewers', () => {
  for (const over of [{ reviewer: 'somebody' }, { preparedBy: 'somebody' }]) assert.deepEqual([check(by(over)), check(by(over), true)], [[1, '', 1], [0, 'reviewer_unknown', 0]]);
  assert.deepEqual([check(by(), false, null), check(by(), true, null)], [[1, '', 1], [0, 'reviewer_unknown', 0]]);
});

test('a denial stays, whoever made it and for whichever project', () => {
  for (const over of [{ reviewer: PREPARER }, { reviewer: 'somebody' }, { project: 'another-project' }]) assert.deepEqual(check(by({ verdict: 'deny', ...over }), true), [1, '', 0]);
});

test('an import with known reviewers approves only what they decided', () => {
  const run = (decisions: RightsDecision[], over = {}) => runIntake(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ observations: [observe(1)], decisions, ...over }), false, { trust: trustOf(), reviews: () => [] });
  const named = allowRag(1).map((d) => ({ ...d, preparedBy: PREPARER, reviewer: REVIEWER, project: PROJECT }));
  assert.equal(run(named, { knownReviewersOnly: true }).manifest.entries.length, 1);
  const r = run(allowRag(1), { knownReviewersOnly: true });
  assert.deepEqual([r.manifest.entries.length, r.rightsReviewers, r.manifest.quarantine[0]!.reasons], [0, { refused: { reviewer_unknown: 3 }, unproven: 0, unsigned: 0, refusedSignatures: {} }, ['rights_unknown']]);
  assert.deepEqual(run(allowRag(1)).rightsReviewers, { refused: {}, unproven: 3, unsigned: 3, refusedSignatures: {} });
});

test('the import command holds to it for every file, and names nobody', () => {
  const home = mkdtempSync(join(tmpdir(), 'axal-rights-')), dir = privateFolder(home, 'private'), at = (f: string) => join(dir, f), pin = JSON.stringify(file());
  const sync = (decisions: RightsDecision[], over = {}) => {
    const { observations: _o, ...c } = config({ decisions, ...over });
    writeFileSync(at('config.json'), JSON.stringify(c), { mode: 0o600 });
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../../retrieval/sync-cli.ts', import.meta.url)), '--db', at('research.db'), '--register', at('register.json'), '--config', at('config.json'), '--scope', 'engineering', '--reviewers', at('reviewers.json'), '--export', at('export'), '--now', '2026-01-16T00:00:00Z'], { encoding: 'utf8', env: { ...process.env, AXAL_REVIEWERS_SHA256: sha256(Buffer.from(pin)) } });
    assert.equal(r.status, 0, r.stderr);
    return { ...JSON.parse(r.stdout), text: r.stdout } as { rightsReviewers: object; sync: { added: number }; text: string };
  };
  try {
    privateFolder(dir, 'export');
    const o = observe(1);
    writeFileSync(at('register.json'), JSON.stringify({ tabs: tabsOf([['A-1', 1]], [['A-1', 1]]) }), { mode: 0o600 }); writeFileSync(at('reviewers.json'), pin, { mode: 0o600 });
    writeFileSync(at('export/one.md'), 'The invented relay stops after five deliveries.\n', { mode: 0o600 });
    writeFileSync(at('export/export.json'), JSON.stringify({ schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: [{ file: 'one.md', locator: o.locator, revision: 'r1', mimeType: o.mimeType, parents: o.parents, isShortcut: false, trashed: false }] }), { mode: 0o600 });
    const refused = sync(allowRag(1), { knownReviewersOnly: true });
    assert.deepEqual([refused.rightsReviewers, refused.sync.added], [{ refused: { reviewer_unknown: 3 }, unproven: 0, unsigned: 0, refusedSignatures: {} }, 0]);
    // The index keeps approvals of its own and asks them at each question, so a refused one must not get there.
    const kept = () => { const db = new DatabaseSync(at('research.db'), { readOnly: true }); try { return db.prepare('SELECT count(*) AS n FROM decision').get()!['n']; } finally { db.close(); } };
    assert.equal(kept(), 0);
    const good = sync(allowRag(1).map((d) => ({ ...d, id: `${d.id}-2`, preparedBy: PREPARER, reviewer: REVIEWER, project: PROJECT })), { knownReviewersOnly: true, asOf: '2026-01-15T00:00:01Z' });
    assert.deepEqual([good.rightsReviewers, good.sync.added], [{ refused: {}, unproven: 0, unsigned: 3, refusedSignatures: {} }, 1]);
    assert.equal(kept(), 3);
    assert.ok(![refused.text, good.text].some((t) => t.includes(REVIEWER) || t.includes('SYNTHETIC')));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
