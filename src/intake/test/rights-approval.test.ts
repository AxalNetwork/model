import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ManualClock } from '#shared';
import { attest } from '../../../security/index.ts';
import { directoryDocument, keyIdOf, PROJECT, signerOf } from '../../../security/testing.ts';
import { digestOf, sha256 } from '../canonical.ts';
import { openPairReviews, rightsIn, runIntake } from '../cli.ts';
import { openTrust, type TrustFile } from '../pair-review.ts';
import { draftRightsApproval, type RightsApproval, type SignedRightsApproval } from '../rights-approval.ts';
import type { RightsDecision } from '../types.ts';
import { privateFolder } from './private-folder.ts';
import { allowRag, config, observe, tabsOf } from './synthetic.ts';

const PREPARER = 'agent:writer-1', REVIEWER = 'agent:reviewer-1', AT = '2026-01-12T00:00:00.000Z', NOW = '2026-01-16T00:00:00.000Z';
const file = (over: Partial<TrustFile> = {}): TrustFile => ({ schemaVersion: 'intake-reviewers/1', policyVersion: 'policy/1', directory: directoryDocument(), revokedKeys: [], revokedPrincipals: [], withdrawnReviews: [], rightsDecisions: 'signed', ...over });
const trustOf = (over: Partial<TrustFile> = {}) => { const b = Buffer.from(JSON.stringify(file(over))); return openTrust(b, sha256(b), sha256, new ManualClock(NOW)); };
const TRUST = trustOf(), good = allowRag(1).map((d) => ({ ...d, preparedBy: PREPARER, reviewer: REVIEWER, project: PROJECT }));
const sign = (approval: RightsApproval, by = approval.reviewer, purpose: 'review' | 'revocation' = 'review', project = PROJECT): SignedRightsApproval => ({ approval, proof: attest(signerOf(by), { purpose, project, digest: approval.digest }, new ManualClock(AT)) });
const seal = (a: RightsApproval, over: Partial<RightsApproval>): RightsApproval => { const { digest: _d, ...body } = { ...a, ...over }; return { ...body, digest: digestOf(body) }; };
const draft = draftRightsApproval(good, REVIEWER, TRUST), signed = sign(draft);
const check = (decisions: RightsDecision[], rightsApprovals: unknown[] = [signed], trust = TRUST) => { const r = rightsIn({ decisions, rightsApprovals }, trust); return [r.decisions.length, r.refused, r.refusedSignatures, r.unsigned]; };

test('a signature covers exactly the decisions that were read', () => {
  assert.deepEqual(check(good), [3, {}, {}, 0]);
  assert.deepEqual(check(good, []), [0, { unsigned: 3 }, {}, 0]);
  for (const over of [{ revision: 'r2' }, { use: 'training' as const }, { purpose: 'another' }, { sourceKey: 'another' }, { expiresAt: '2031-01-01T00:00:00Z' }, { decidedAt: '2026-01-01T00:00:00Z' }, { evidence: ['another'] }, { id: 'another' }, { preparedBy: 'agent:writer-2' }])
    assert.deepEqual(check([{ ...good[0]!, ...over }]), [0, { unsigned: 1 }, {}, 0], Object.keys(over)[0]);
});

test('a signature speaks only for its own reviewer', () => {
  // Another reviewer cannot be written into the decision, and cannot sign in the name of this one.
  const principals = directoryDocument().principals.map((p) => (p.id === 'human:approver-2' ? { ...p, roles: ['review'] } : p)), two = trustOf({ directory: { ...directoryDocument(), principals } }), other = good.map((d) => ({ ...d, reviewer: 'human:approver-2' }));
  assert.deepEqual(check(other, [signed], two), [0, { unsigned: 3 }, {}, 0]);
  assert.deepEqual(check(good, [sign(seal(draft, { reviewer: 'human:approver-2' }))], two), [0, { unsigned: 3 }, {}, 0]);
  assert.deepEqual(check(other, [sign(draftRightsApproval(other, 'human:approver-2', two))], two), [3, {}, {}, 0]);
});

test('a signed list with any fault signs nothing, and says which fault', () => {
  const cases: [string, unknown, ReturnType<typeof trustOf>?][] = [
    ['malformed', null], ['malformed', { ...signed, note: 'x' }], ['malformed', sign(seal(draft, { decisions: [] }))], ['malformed', { approval: draft }],
    ['digest_differs', { ...signed, approval: { ...draft, decisions: [...draft.decisions, digestOf('another')] } }],
    ['other_project', sign(seal(draft, { project: 'another-project' }))], ['other_policy', sign(seal(draft, { policyVersion: 'policy/0' }))],
    ['signature_refused', sign(draft, PREPARER)], ['signature_refused', sign(draft, REVIEWER, 'revocation')], ['signature_refused', sign(draft, REVIEWER, 'review', 'another-project')], ['signature_refused', { approval: draft, proof: {} }],
    ['signature_refused', signed, trustOf({ revokedKeys: [keyIdOf(REVIEWER)] })], ['signature_refused', signed, trustOf({ revokedPrincipals: [REVIEWER] })],
  ];
  for (const [reason, x, trust] of cases) assert.deepEqual(check(good, [x], trust), [0, { unsigned: 3 }, { [reason]: 1 }, 0], reason);
  assert.deepEqual(check(good, [null, signed]), [3, {}, { malformed: 1 }, 0], 'a broken list takes nothing from a sound one');
});

test('what the list of reviewers demands cannot be switched off in the config', () => {
  const run = (rightsDecisions: 'known' | 'signed' | undefined, d: RightsDecision[], over = {}) => { const { rightsDecisions: _r, ...f } = file(), r = rightsIn({ decisions: d, knownReviewersOnly: false, ...over }, trustOf(rightsDecisions ? { rightsDecisions } : { ...f, rightsDecisions: undefined as never })); return [r.decisions.length, r.refused, r.unproven, r.unsigned]; };
  assert.deepEqual([run('known', allowRag(1)), run('known', good), run('signed', good)], [[0, { reviewer_unknown: 3 }, 0, 0], [3, {}, 0, 3], [0, { unsigned: 3 }, 0, 0]]);
  assert.deepEqual([run(undefined, allowRag(1)), run(undefined, good, { rightsApprovals: [signed] })], [[3, {}, 3, 3], [3, {}, 0, 0]]);
  const { project: _p, ...unnamed } = good[0]!;
  assert.deepEqual(run('known', [unnamed]), [0, { project_not_named: 1 }, 0, 0]);
  assert.throws(() => openPairReviews(undefined, undefined, sha256('list')), /--reviewers is required/, 'nor by leaving the list out');
});

test('a signature changes nothing about independence or a denial', () => {
  const self = good.map((d) => ({ ...d, reviewer: 'agent:reviewer-same-controller' })), denial: RightsDecision = { ...good[0]!, id: 'no', verdict: 'deny' };
  assert.deepEqual(check(self, [sign(draftRightsApproval(self, 'agent:reviewer-same-controller', TRUST))]), [0, { reviewer_not_independent: 3 }, {}, 0]);
  const r = (d: RightsDecision[], asOf = '2026-01-15T00:00:00Z') => runIntake(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ observations: [observe(1)], decisions: d, rightsApprovals: [signed], asOf }), false, { trust: TRUST, reviews: () => [] }).manifest;
  assert.deepEqual([r(good).entries.length, r([...good, denial]).entries.length], [1, 0]);
  assert.equal(r(good, '2030-01-01T00:00:00Z').entries.length, 0, 'a signature does not outlive the decision');
});

test('a draft covers only what this reviewer approves', () => {
  assert.throws(() => draftRightsApproval(good, 'nobody', TRUST), /not in the list/);
  for (const d of [[], [{ ...good[0]!, verdict: 'deny' as const }], [...good, { ...good[0]!, reviewer: 'another' }]]) assert.throws(() => draftRightsApproval(d, REVIEWER, TRUST), /name this reviewer/);
  assert.deepEqual(draftRightsApproval([...good].reverse().concat(good), REVIEWER, TRUST), draft, 'the order and repetition change nothing');
});

test('the command drafts what is still open, keeps it private, and an import takes the signature', () => {
  const home = mkdtempSync(join(tmpdir(), 'axal-signed-')), dir = privateFolder(home, 'private'), at = (f: string) => join(dir, f), list = JSON.stringify(file());
  const put = (f: string, x: unknown) => writeFileSync(at(f), typeof x === 'string' ? x : JSON.stringify(x), { mode: 0o600 });
  const node = (script: string, args: string[], pin = sha256(Buffer.from(list))) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL(script, import.meta.url)), ...args], { encoding: 'utf8', env: { ...process.env, AXAL_REVIEWERS_SHA256: pin } });
  // A denial needs no signature, and an approval of somebody else is not this reviewer's. Neither is in the draft.
  const { observations: _o, ...base } = config({ decisions: [...good, { ...good[0]!, id: 'no', sourceKey: 'another', verdict: 'deny' }, { ...good[0]!, id: 'theirs', sourceKey: 'another', reviewer: 'human:approver-2' }] });
  const rights = () => { const r = node('../cli.ts', ['rights', '--config', at('config.json'), '--private-out', dir, '--reviewers', at('reviewers.json'), '--as', REVIEWER]); assert.equal(r.status, 0, r.stderr); assert.ok(!r.stdout.includes(good[0]!.sourceKey)); return JSON.parse(r.stdout); };
  const load = () => node('../../retrieval/sync-cli.ts', ['--db', at('research.db'), '--register', at('register.json'), '--config', at('config.json'), '--scope', 'engineering', '--reviewers', at('reviewers.json'), '--export', at('export'), '--now', NOW]);
  try {
    privateFolder(dir, 'export'); const o = observe(1);
    put('reviewers.json', list); put('config.json', base); put('register.json', { tabs: tabsOf([['A-1', 1]], [['A-1', 1]]) });
    put('export/one.md', 'The invented relay stops after five deliveries.\n'); put('export/export.json', { schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: [{ file: 'one.md', locator: o.locator, revision: 'r1', mimeType: o.mimeType, parents: o.parents, isShortcut: false, trashed: false }] });
    const before = load(); assert.equal(before.status, 0, before.stderr);
    assert.deepEqual([JSON.parse(before.stdout).sync.added, JSON.parse(before.stdout).rightsReviewers.refused], [0, { unsigned: 3, not_a_reviewer: 1 }]);
    assert.deepEqual(rights(), { toSign: { purpose: 'review', project: PROJECT, digest: draft.digest }, decisions: 3 });
    const drafted = JSON.parse(readFileSync(at('rights-approval.json'), 'utf8')) as { approval: RightsApproval; decisions: RightsDecision[] };
    assert.deepEqual(drafted, { approval: draft, decisions: good });
    put('config.json', { ...base, asOf: '2026-01-15T00:00:01Z', rightsApprovals: [sign(drafted.approval)] });
    assert.deepEqual(rights(), { toSign: null, decisions: 0 });
    const after = load(); assert.equal(after.status, 0, after.stderr);
    assert.deepEqual([JSON.parse(after.stdout).sync.added, JSON.parse(after.stdout).rightsReviewers], [1, { refused: { not_a_reviewer: 1 }, unproven: 0, unsigned: 0, refusedSignatures: {} }]);
    // The signature is gone again, for example because an older config was put back: so is the document.
    put('config.json', { ...base, asOf: '2026-01-15T00:00:02Z' });
    assert.deepEqual(JSON.parse(node('../../retrieval/sync-cli.ts', ['--db', at('research.db'), '--register', at('register.json'), '--config', at('config.json'), '--scope', 'engineering', '--reviewers', at('reviewers.json'), '--export', at('export'), '--now', NOW, '--max-removed-share', '1']).stdout).sync.removed, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
