/** Invented sets only. Nothing here is a sealed case, and the three roles are test keys, not people. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { digestOf } from '#shared';
import { PROJECT, World } from '../../security/testing.ts';
import { TREE } from '../spec/calibration/cases.ts';
import { profileDigest, profileFor, publishManifest, type PrivatePack } from '../spec/index.ts';
import { corpus, freshDevelopment, PIN, readPin, salt, type Change } from '../spec/test/corpus.ts';
import { INTAKE_ROLES, inspectPack, intakeRefusals, PublicText, type InspectInput, type IntakeRole, type IntakeStatement, type IntakeWant, type SignedIntake } from './index.ts';

const PROFILE = profileFor('codebase_reasoning', { split: 'qualification', evidence: 'supplied' });
const roles: Record<IntakeRole, string> = { author: 'system:publisher-1', custodian: 'tool:test-runner', reviewer: 'agent:reviewer-1' };
const w = new World();
const input = (made = corpus(PROFILE), over: Partial<InspectInput> = {}): InspectInput => ({ project: PROJECT, profile: PROFILE, ...made, roles, known: [], used: [], ...freshDevelopment(), read: readPin, clock: w.clock, ...over });
const found = (o: InspectInput): string[] => { const r = inspectPack(o); assert.equal(r.statement === null, r.problems.length + r.shortages.length > 0); return [...r.problems.map((p) => `${p.code} ${p.count}`), ...r.shortages.map((s) => `${s.code} ${s.subject}`)]; };
const good = corpus(PROFILE), statement = inspectPack(input(good)).statement!;
const sign = (s: IntakeStatement, skip: readonly IntakeRole[] = [], by: Partial<Record<IntakeRole, string>> = {}): SignedIntake => ({ statement: s, attestations: Object.fromEntries(INTAKE_ROLES.filter((r) => !skip.includes(r)).map((r) => [r, w.sign(by[r] ?? s.roles[r], 'review', digestOf(s))])) });
const want: IntakeWant = { profile: PROFILE, manifest: good.manifest, used: [], builder: 'agent:writer-1' };

test('the custodian gets numbers and no name, and the statement tells nothing about a case', () => {
  assert.deepEqual([statement.counts.cases, statement.counts.groups['critical'], statement.pack, statement.profile], [60, 12, good.manifest.packCommitment, profileDigest(PROFILE)]);
  const text = JSON.stringify(statement);
  for (const c of good.pack.cases) for (const secret of [c.prompt.caseId, c.salt, c.gold.family, c.prompt.task.split(' ')[0]!]) assert.ok(!text.includes(secret));
  assert.ok(!text.includes(good.classes.salt) && !text.includes(good.pack.packSalt));
  const bad = JSON.stringify(inspectPack(input(corpus(PROFILE, 60, (c, i) => { if (i === 4) c.prompt.task = good.pack.cases[5]!.prompt.task; }))));
  assert.ok(bad.includes('NEAR_DUPLICATE') && !bad.includes('qual-') && !bad.includes('family-'));
});

test('a set with copies, known cases, another source or other gates gets no statement', () => {
  const first = good.pack.cases[0]!, other = corpus(PROFILE, 60, (c, i) => { if (i > 0) { c.prompt.caseId = `qual-new-${i}`; c.gold.caseId = c.prompt.caseId; c.salt = salt(i + 500); } });
  const sameName = corpus(PROFILE, 60, (c, i) => { c.salt = salt(i + 900); if (i > 0) c.prompt.caseId = c.gold.caseId = `qual-new-${i}`; else c.gold.family = 'family-other'; });
  const changed = (f: Change, over: Partial<InspectInput> = {}): string[] => found(input(corpus(PROFILE, 60, f), over));
  const remade = (pack: PrivatePack, m: Partial<Parameters<typeof publishManifest>[1]> = {}): InspectInput => { const manifest = publishManifest(pack, { revision: 1, frozenAt: good.manifest.frozenAt, studioosPin: PIN, gatesDigest: profileDigest(PROFILE), outstanding: [], ...m }); return input({ pack, manifest, classes: { ...good.classes, pack: manifest.packCommitment } }); };
  const table: [string, string[], string[]][] = [
    ['good', found(input()), []],
    // A question in other clothes: two words differ, and it calls itself another family.
    ['a near copy in another family', changed((c, i) => { if (i === 8) c.prompt.task = good.pack.cases[9]!.prompt.task.split(' ').map((x, k) => (k < 2 ? 'other' : x)).join(' '); }), ['NEAR_DUPLICATE 1']],
    ['a near copy in its own family', changed((c, i) => { if (i === 14) c.prompt.task = good.pack.cases[4]!.prompt.task; }), ['NEAR_DUPLICATE 1']],
    ['the same set as an earlier one', found(input(good, { known: [good.manifest] })), ['CASE_REUSED 60', 'PACK_SPENT 1']],
    ['one case of an earlier set', found(input(good, { known: [other.manifest] })), ['CASE_REUSED 1']],
    ['the name of an earlier case', found(input(good, { known: [sameName.manifest] })), ['CASE_REUSED 1']],
    ['a set that measured something', found(input(good, { used: [good.manifest.packCommitment] })), ['PACK_SPENT 1']],
    ['a case that anybody could read', found(input(good, { readable: [new PublicText().add(first.prompt.task)] })), ['CASE_PUBLIC 1']],
    ['nobody compared the source', found(input(good, { read: null })), ['SOURCE_NOT_COMPARED 1']],
    ['the source is another', found(input(good, { read: (p) => `${TREE[p]}`.replaceAll('calibration-jobs', 'other') })), ['SPAN_MISMATCH 90', 'UNPASSABLE_CASE 45']],
    ['another commit in one case', changed((c, i) => { if (i === 3) c.prompt.base = { kind: 'studioos_commit', sha: 'c3'.repeat(20) }; }), ['SOURCE_MOVED 1']],
    ['frozen under other gates', found(remade(good.pack, { gatesDigest: digestOf('later') })), ['GATES_CHANGED 1']],
    ['something is outstanding', found(remade(good.pack, { outstanding: ['review'] })), ['MANIFEST_NOT_FROZEN 1']],
    ['the prompt changed after the freeze', found(input({ ...good, pack: { ...good.pack, cases: good.pack.cases.map((c, i) => (i === 0 ? { ...c, prompt: { ...c.prompt, task: 'x' } } : c)) } })), ['COMMITMENT_MISMATCH 2']],
    ['classes of another set', found(input({ ...good, classes: { ...good.classes, pack: digestOf('x') } })), ['CLASSES_INVALID 1', 'GROUP_TOO_SMALL adversarial']],
    ['a class for an unknown case', found(input({ ...good, classes: { ...good.classes, adversarial: [...good.classes.adversarial, 'qual-none'] } })), ['CLASSES_INVALID 1', 'GROUP_TOO_SMALL adversarial']],
    ['classes without a salt', found(input({ ...good, classes: { ...good.classes, salt: '' } })), ['CLASSES_INVALID 1', 'GROUP_TOO_SMALL adversarial']],
    ['another kind of work', changed((c, i) => { if (i === 0) c.prompt.grader = 'human_adjudication'; }), ['UNPASSABLE_CASE 1', 'OTHER_KIND_OF_WORK cases with another grader']],
    ['the prompt names the fix', changed((c, i) => { if (i === 0) c.gold.leaks = [c.prompt.task.split(' ')[3]!]; }), ['PROMPT_LEAK 1']],
  ];
  for (const [name, got, expected] of table) assert.deepEqual(got, expected, name);
  assert.ok(found(input(corpus(PROFILE, 24))).includes('TOO_FEW_CASES cases'));
  const dev = corpus(profileFor('codebase_reasoning', { split: 'development', evidence: 'supplied' }), 20).pack;
  assert.ok(found(input(good, { development: dev })).some((x) => x.startsWith('NEAR_DUPLICATE')), 'the words of a development question are in the set');
});

test('the host takes a set only with three signatures of three controllers', () => {
  const refusals = (s: SignedIntake | null, over: Partial<IntakeWant> = {}): string[] => intakeRefusals(s, { ...want, ...over }, { engine: w.engine, clock: w.clock });
  const as = (over: Partial<IntakeStatement>): SignedIntake => sign({ ...statement, ...over });
  const who = (r: Partial<Record<IntakeRole, string>>): string[] => refusals(as({ roles: { ...roles, ...r } }));
  assert.deepEqual(refusals(sign(statement)), []);
  assert.deepEqual(refusals(null), ['INTAKE_MISSING']);
  for (const r of INTAKE_ROLES) assert.deepEqual(refusals(sign(statement, [r])), [`NOT_SIGNED ${r}`]);
  assert.deepEqual(refusals(sign(statement, [], { author: 'agent:reviewer-1' })), ['NOT_SIGNED author'], 'somebody else signed');
  assert.deepEqual(refusals({ ...sign(statement), statement: { ...statement, expiresAt: w.now(1000) } }), INTAKE_ROLES.map((r) => `NOT_SIGNED ${r}`), 'changed after the signature');
  assert.deepEqual(who({ author: 'agent:writer-2' }), ['NOT_INDEPENDENT author'], 'the builder wrote the questions');
  assert.deepEqual(who({ custodian: 'agent:reader-1' }), ['NOT_INDEPENDENT custodian']);
  assert.deepEqual(who({ custodian: 'agent:reviewer-1' }), ['CONTROLLERS_NOT_DISTINCT']);
  assert.deepEqual(who({ reviewer: 'agent:reviewer-same-controller' }), ['NOT_INDEPENDENT reviewer']);
  assert.deepEqual(who({ author: 'agent:reviewer-1', reviewer: 'system:publisher-1' }), ['REVIEWER_NOT_ALLOWED']);
  assert.deepEqual(refusals(sign(statement), { builder: 'agent:nobody' }), ['BUILDER_UNKNOWN']);
  assert.deepEqual(refusals(sign(statement), { used: [statement.pack] }), ['PACK_SPENT']);
  assert.deepEqual(refusals(sign(statement), { profile: { ...PROFILE, revision: PROFILE.revision + 1 } }), ['GATES_CHANGED']);
  assert.deepEqual(refusals(sign(statement), { manifest: corpus(PROFILE, 61).manifest }), ['PACK_CHANGED']);
  const elsewhere = publishManifest(good.pack, { revision: 1, frozenAt: good.manifest.frozenAt, studioosPin: PIN, gatesDigest: digestOf('later'), outstanding: [] });
  assert.deepEqual(refusals(as({ manifest: elsewhere.digest }), { manifest: elsewhere }), ['GATES_CHANGED'], 'the set was frozen under other gates');
  for (const over of [{ pack: digestOf('x') }, { manifest: digestOf('x') }, { sourcePin: 'd4'.repeat(20) }]) assert.deepEqual(refusals(as(over)), ['PACK_CHANGED']);
  assert.deepEqual(refusals(as({ counts: { ...statement.counts, groups: { ...statement.counts.groups, critical: 9 } } })), ['GROUP_TOO_SMALL critical'], 'signed, and still too small');
  for (const over of [{ inspectedAt: w.now(1000) }, { expiresAt: w.now() }, { expiresAt: w.now(31 * 86_400_000) }, { inspectedAt: '2026-12-01T00:00:00.000Z', expiresAt: w.now(1000) }]) assert.deepEqual(refusals(as(over)), ['INTAKE_EXPIRED'], JSON.stringify(over));
  for (const over of [{ project: 'other' }, { inspectedAt: 'today' }, { note: 'x' }, { counts: { ...statement.counts, labels: 1 } }]) assert.deepEqual(refusals(as(over as never)), ['INTAKE_INVALID']);
});

test('the command line inspects a set, prints no case, and accepts nothing by itself', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-intake-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const clone = join(dir, 'clone'), git = (...a: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: clone, encoding: 'utf8' }).trim();
  mkdirSync(clone); git('init', '-q'); for (const [p, x] of Object.entries(TREE)) { mkdirSync(dirname(join(clone, p)), { recursive: true }); writeFileSync(join(clone, p), x); } git('add', '-A'); git('commit', '-qm', 'x'); const sha = git('rev-parse', 'HEAD');
  const made = corpus(PROFILE, 60, (c) => { c.prompt.base = { kind: 'studioos_commit', sha }; });
  const manifest = publishManifest(made.pack, { revision: 1, frozenAt: '2026-12-20T00:00:00.000Z', studioosPin: sha, gatesDigest: profileDigest(PROFILE), outstanding: [] });
  const at = (name: string, value: unknown): string => { const p = join(dir, name); writeFileSync(p, JSON.stringify(value)); return p; };
  const dev = freshDevelopment();
  const request = { project: PROJECT, profileId: PROFILE.id, manifest: at('manifest.json', manifest), pack: at('pack.json', made.pack), classes: at('classes.json', { ...made.classes, pack: manifest.packCommitment }), development: at('dev-pack.json', dev.development), developmentManifest: at('dev-manifest.json', dev.developmentManifest), clone, roles, used: [] };
  const run = (...a: string[]) => { const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'eval/holdout/intake.ts', ...a], { cwd: join(import.meta.dirname, '../..'), encoding: 'utf8' }); return { code: r.status, out: r.stdout, all: r.stdout + r.stderr }; };
  const out = join(dir, 'statement.json'), ok = run('--inspect', at('request.json', request), '--out', out);
  assert.equal(ok.code, 0, ok.all);
  assert.deepEqual([JSON.parse(ok.out).accepted, JSON.parse(ok.out).problems, ok.all.includes('qual-'), ok.all.includes(dir)], [false, [], false, false]);
  const check = run('--check', at('signed.json', { statement: JSON.parse(readFileSync(out, 'utf8')), attestations: {} }), '--profile', PROFILE.id, '--manifest', request.manifest);
  assert.equal(check.code, 2); assert.ok(JSON.parse(check.out).open.includes('BUILDER_UNKNOWN'), 'without the directory of the host nobody is known');
  const blank = run('--template', PROFILE.id); assert.equal(JSON.parse(blank.out).needed.cases, 60);
  const wrong = run('--inspect', at('wrong.json', { ...request, pack: join(dir, 'none.json') })); assert.deepEqual([wrong.code, wrong.all.includes(dir)], [1, false]);
  assert.equal(run('--template', 'none').code, 1); assert.equal(run().code, 1);
});

test('a fresh sealed set and its dated development comparison are both committed', () => {
  assert.ok(found(input(good, { development: null })).includes('DEVELOPMENT_COMPARISON_MISSING 1'));
  const development = freshDevelopment();
  const changed = { ...development.development, timeBoundary: '2026-11-18T00:00:00.000Z' };
  assert.ok(found(input(good, { ...development, development: changed })).includes('DEVELOPMENT_COMPARISON_INVALID 1'));
  for (const [date, code] of [[null, 'HOLDOUT_DATE_UNKNOWN 1'], ['2026-11-20T00:00:00.000Z', 'HOLDOUT_NOT_FRESH 1'],
    ['2027-01-03T00:00:00.000Z', 'HOLDOUT_NOT_FRESH 1']] as const) {
    const late = corpus(PROFILE, 60, (c, i) => { if (i === 0) c.gold.fixedAt = date; });
    assert.ok(found(input(late)).includes(code), code);
  }
  const { temporal, ...older } = statement;
  assert.deepEqual(temporal, { development: development.developmentManifest.digest, cutoff: good.pack.timeBoundary });
  assert.ok(intakeRefusals(sign(older), want, { engine: w.engine, clock: w.clock }).includes('TEMPORAL_EVIDENCE_MISSING'));
});

test('a valid signature from before a claimed inspection does not attest to it', () => {
  const inspectedAt = w.now(1000), signed = sign({ ...statement, inspectedAt });
  const result = intakeRefusals(signed, want, { engine: w.engine, clock: { nowMs: () => Date.parse(inspectedAt) + 10 } });
  assert.deepEqual(result, INTAKE_ROLES.map(role => `SIGNATURE_TIME_INVALID ${role}`));
});
