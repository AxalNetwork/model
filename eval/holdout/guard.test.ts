/** Synthetic packs only: every case below is generated, and no text, commit or label comes from a sealed one. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deriveId, digestOf, seal, sha256 } from '#shared';
import { POLICY, PROJECT, TASK_ID, World, signerOf, type SyntheticPrincipal } from '../../security/testing.ts';
import { boundGuard, holdoutFile } from '../../src/memory/index.ts';
import { QUOTA, loadGates, publishManifest, type PrivatePack, type SplitManifest } from '../spec/index.ts';
import { HOLDOUT_REFUSALS, buildGuard, familyDigest, holdoutScope, holdoutService, openGuard, writeGuard, type GuardInput, type GuardReceipt, type GuardStatement, type PrivateEvidence } from './index.ts';

const PIN = '3623f3b15ad60125d276023c5792a72af5f82527';
const BOUNDARY = '2026-11-20T00:00:00.000Z';
const salt = (n: number): string => sha256(`salt ${n}`).slice(7, 39);
/** Words that no two cases share, so that only a real copy is close. */
const prose = (n: number, words: number): string => Array.from({ length: words }, (_, i) => `w${sha256(`${n} ${i}`).slice(7, 13)}x`).join(' ');
const hash = (n: number): string => `a1${sha256(`fix ${n}`).slice(7, 45)}`;
const oracleText = (n: number): string => `import test from 'node:test';\ntest('synthetic ${n}', () => { assert.equal(${prose(n + 3000, 3).replaceAll(' ', '(')}, ${n})) });\n`;

type Case = PrivatePack['cases'][number];
const BUDGET = { currency: 'USD', maxCostMicros: 0, maxInputTokens: 20000, maxOutputTokens: 2000, maxWallMs: 120000, maxAttempts: 1 };
function made(n: number, split: PrivatePack['split'], stratum: string): Case {
  const caseId = `${split === 'development' ? 'dev' : 'qual'}-synthetic-${n}`;
  const question = n % 3 === 0;
  return {
    salt: salt(n),
    prompt: {
      schemaVersion: 'axal.eval/1', caseId, split, stratum: stratum as Case['prompt']['stratum'], base: { kind: 'studioos_commit', sha: PIN }, task: prose(n, 24), readPaths: ['src/'], writePaths: question ? [] : ['src/'], forbiddenEffects: ['network'], materials: [],
      answerKind: question ? 'cause' : 'change', requestedFacts: [], severity: 'medium', grader: question ? 'cause_match' : 'oracle_replay', budget: BUDGET,
    },
    gold: {
      schemaVersion: 'axal.eval/1', caseId, answerable: true, facts: [], findings: [], causes: question ? [`cause-${n}`] : [], negativeCases: [], leaks: question ? [] : [hash(n), `example/product#${n + 700}`], family: `family-${n}`,
      oracle: question ? null : { argv: ['node', '--test', 'o.test.ts'], files: [{ path: 'o.test.ts', digest: digestOf(oracleText(n)) }], mustFailBefore: ['x'], mustPassAfter: ['x'] },
      fixedAt: question ? null : split === 'development' ? '2026-11-01T00:00:00.000Z' : '2026-12-01T00:00:00.000Z',
    },
  };
}
const strata = Object.entries(QUOTA.qualification).flatMap(([s, k]) => Array.from({ length: k }, () => s));
const makePack = (): PrivatePack => ({ schemaVersion: 'axal.eval-pack/1', split: 'qualification', packSalt: salt(9000), timeBoundary: BOUNDARY, cases: strata.map((s, n) => made(n, 'qualification', s)) });
const development: PrivatePack = { schemaVersion: 'axal.eval-pack/1', split: 'development', packSalt: salt(9001), timeBoundary: BOUNDARY, cases: [2000, 2001, 2002].map((n) => made(n, 'development', 'repair')) };
const evidenceFor = (pack: PrivatePack): Record<string, PrivateEvidence> => Object.fromEntries(pack.cases.map((c, n) => [c.prompt.caseId, { files: c.gold.oracle ? { 'o.test.ts': oracleText(n) } : {}, solution: c.gold.oracle ? [prose(n + 5000, 30)] : [], identities: [] }]));

const world = new World();
const meta = { revision: 3, frozenAt: world.now(-60_000), studioosPin: PIN, gatesDigest: digestOf(loadGates()), outstanding: [] as string[] };
const context = { engine: world.engine, clock: world.clock, signer: signerOf('tool:test-runner') };
function accept(manifest: SplitManifest, over: object = {}, by: SyntheticPrincipal = 'agent:reviewer-1'): GuardInput['acceptance'] {
  const review = seal<'Review'>({
    kind: 'Review', id: deriveId('rev', manifest.digest, by), project: PROJECT, taskId: TASK_ID, sourceSha: PIN, policyVersion: POLICY, createdAt: world.now(), actor: { type: 'agent', id: by, profile: 'independent-reviewer' }, links: [],
    subject: { rel: 'subject', kind: 'Artifact', id: deriveId('art', manifest.digest), digest: manifest.digest }, authorId: 'agent:writer-1', verdict: 'accepted', checks: [{ name: 'pack read in full', status: 'passed', receipt: { rel: 'receipt', kind: 'OperationReceipt', id: deriveId('rcp', 'x'), digest: digestOf('x') } }], findings: [], limitations: ['Synthetic.'], ...over,
  } as never);
  return { review, attestation: world.sign(by, 'review', review.digest) };
}
const candidate = { systemId: 'synthetic-system', sourceSha: '1'.repeat(40) };
function input(over: Partial<GuardInput> = {}, pack = makePack(), m: Partial<typeof meta> = {}): GuardInput {
  const manifest = over.manifest ?? publishManifest(pack, { ...meta, ...m });
  return { pack, manifest, development, evidence: evidenceFor(pack), spent: new Set(), acceptance: accept(manifest), candidate, taskId: TASK_ID, policyVersion: POLICY, salt: salt(9002), ...over };
}
const codeOf = (f: () => unknown): string => { try { f(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const good = input();
const built = buildGuard(good, context);
const want = { manifest: good.manifest, candidate, policyVersion: POLICY };

test('memory recognises what comes from a sealed case, by name, wording or code, and nothing else', () => {
  const { guard, coverage } = openGuard(built.file, built.receipt, want, context);
  assert.deepEqual(coverage, { cases: 100, withText: 100, withSolution: 66, withIdentity: 66, keysOnly: 0 });
  assert.ok(guard.overlaps([`As noted, ${prose(7, 24).split(' ').slice(4, 14).join(' ')} was slow.`], []), 'a piece of a task');
  assert.ok(guard.overlaps([prose(5007, 30)], []), 'a solution');
  assert.ok(guard.overlaps([`see ${hash(7).slice(0, 9)}`], []), 'a shortened fix commit');
  assert.ok(guard.overlaps(['example/product#707'], []), 'an issue');
  assert.ok(guard.overlaps([], [digestOf(oracleText(7))]), 'the digest of a sealed test');
  assert.ok(!guard.overlaps([`The route answers 404 for an unknown id at ${PIN}.`, prose(2001, 24)], ['src/routes/example.ts', PIN]), 'an ordinary lesson that cites the pinned commit');
});

test('the public receipt tells how much is covered and nothing about the cases', () => {
  const text = JSON.stringify(built.receipt);
  for (const secret of [good.salt, good.pack.packSalt, 'qual-synthetic', 'family-', 'cause-', hash(7), 'example/product', prose(7, 24).split(' ')[0]!, ...built.file.keys.slice(0, 20), ...built.file.meaning.slice(0, 5)]) assert.ok(!text.includes(secret), secret.slice(0, 20));
  assert.equal(built.receipt.statement.file, built.file.digest);
});

test('a pack that is not frozen, whole, accepted, unseen and committed makes no guard', () => {
  const changed = (edit: (p: PrivatePack) => void): PrivatePack => { const p = makePack(); edit(p); return p; };
  const evidence = (edit: (e: Record<string, PrivateEvidence>) => void) => { const e = evidenceFor(good.pack); edit(e); return e; };
  const first = 'qual-synthetic-1';
  const m = good.manifest;
  const cases: [string, () => GuardInput, string][] = [
    ['the development split', () => input({ pack: development }), 'SPLIT_NOT_QUALIFICATION'],
    ['a candidate manifest', () => input({}, makePack(), { outstanding: ['Independent acceptance.'] }), 'NOT_FROZEN'],
    ['a pack edited after the freeze', () => ({ ...good, pack: changed((p) => { p.cases[4]!.prompt.task += ' more'; }) }), 'PACK_INVALID'],
    ['a label edited after the freeze', () => ({ ...good, pack: changed((p) => { p.cases[3]!.gold.causes = ['other']; }) }), 'PACK_INVALID'],
    ['an edited manifest', () => ({ ...good, manifest: { ...m, revision: 4 } }), 'PACK_INVALID'],
    ['a missing case', () => { const p = changed((x) => { x.cases.pop(); }); return input({}, p); }, 'PACK_NOT_COMPLETE'],
    ['other gates', () => input({}, makePack(), { gatesDigest: digestOf('other') }), 'EVALUATION_POLICY_CHANGED'],
    ['a rejected pack', () => input({ manifest: m, acceptance: accept(m, { verdict: 'rejected' }) }), 'NOT_ACCEPTED'],
    ['an acceptance of another manifest', () => input({ manifest: m, acceptance: accept({ ...m, digest: digestOf('x') }) }), 'NOT_ACCEPTED'],
    ['an acceptance for another pin', () => input({ manifest: m, acceptance: accept(m, { sourceSha: '2'.repeat(40) }) }), 'NOT_ACCEPTED'],
    ['a reviewer with the controller of the author', () => input({ manifest: m, acceptance: accept(m, {}, 'agent:reviewer-same-controller') }), 'NOT_ACCEPTED'],
    ['a reviewer without that role', () => input({ manifest: m, acceptance: accept(m, {}, 'agent:reader-1') }), 'NOT_ACCEPTED'],
    ['a rejection relabelled as an acceptance', () => { const no = accept(m, { verdict: 'rejected' }); return input({ manifest: m, acceptance: { ...no, review: { ...no.review, verdict: 'accepted' } } }); }, 'NOT_ACCEPTED'],
    ['an acceptance of something that is not an artifact', () => input({ manifest: m, acceptance: accept(m, { subject: { rel: 'subject', kind: 'Task', id: TASK_ID, digest: m.digest } }) }), 'NOT_ACCEPTED'],
    ['an approver without the review role', () => input({ manifest: m, acceptance: accept(m, { actor: { type: 'human', id: 'human:approver-1', profile: null } }, 'human:approver-1') }), 'NOT_ACCEPTED'],
    ['an unknown author', () => input({ manifest: m, acceptance: accept(m, { authorId: 'agent:nobody' }) }), 'NOT_ACCEPTED'],
    ['a signature by somebody else', () => input({ manifest: m, acceptance: { ...accept(m), attestation: world.sign('agent:writer-1', 'review', accept(m).review.digest) } }), 'NOT_ACCEPTED'],
    ['an acceptance from last quarter', () => input({}, makePack(), { frozenAt: world.now(-100 * 86_400_000) }), 'OK'],
    ['an old acceptance', () => { const x = input({}, makePack(), { frozenAt: world.now(-100 * 86_400_000) }); return { ...x, acceptance: accept(x.manifest, { createdAt: world.now(-31 * 86_400_000) }) }; }, 'ACCEPTANCE_STALE'],
    ['an acceptance from before the freeze', () => input({ manifest: m, acceptance: accept(m, { createdAt: world.now(-120_000) }) }), 'ACCEPTANCE_STALE'],
    ['an acceptance from another policy', () => input({ manifest: m, acceptance: accept(m, { policyVersion: 'policy-2020.01.0' }) }), 'ACCEPTANCE_STALE'],
    ['no development pack', () => ({ ...good, development: { ...development, cases: [] } }), 'DEVELOPMENT_OVERLAP'],
    ['another sealed pack in the place of development', () => ({ ...good, development: { ...development, split: 'qualification', cases: [made(2003, 'qualification', 'debugging')] } }), 'DEVELOPMENT_OVERLAP'],
    ['a case that was tuned on', () => ({ ...good, development: { ...development, cases: [{ ...made(2000, 'development', 'repair'), prompt: { ...made(2000, 'development', 'repair').prompt, task: good.pack.cases[5]!.prompt.task } }] } }), 'DEVELOPMENT_OVERLAP'],
    ['a related fix in development', () => ({ ...good, development: { ...development, cases: [{ ...development.cases[0]!, gold: { ...development.cases[0]!.gold, family: 'family-5' } }] } }), 'DEVELOPMENT_OVERLAP'],
    ['a case that was published', () => ({ ...good, spent: new Set([m.cases[0]!.promptCommitment]) }), 'CASE_SPENT'],
    ['a family that was published', () => ({ ...good, spent: new Set([familyDigest('family-12')]) }), 'CASE_SPENT'],
    ['a sealed file without its text', () => ({ ...good, evidence: evidence((e) => { e[first]!.files = {}; }) }), 'TEXT_MISSING'],
    ['a sealed file with another text', () => ({ ...good, evidence: evidence((e) => { e[first]!.files = { 'o.test.ts': 'x' }; }) }), 'TEXT_MISSING'],
    ['no solution', () => ({ ...good, evidence: evidence((e) => { e[first]!.solution = [' ']; }) }), 'TEXT_MISSING'],
    ['no evidence for one case', () => ({ ...good, evidence: evidence((e) => { delete e[first]; }) }), 'TEXT_MISSING'],
    ['a fix without a name', () => input({}, changed((p) => { p.cases[1]!.gold.leaks = []; })), 'IDENTITY_MISSING'],
    ['the pinned commit as a name', () => ({ ...good, evidence: evidence((e) => { e[first]!.identities = [PIN.slice(0, 10)]; }) }), 'IDENTITY_TOO_BROAD'],
    ['a short salt', () => ({ ...good, salt: 'ab' }), 'SALT_INVALID'],
    ['the salt of the pack', () => ({ ...good, salt: good.pack.packSalt }), 'SALT_INVALID'],
    ['the salt of a case', () => ({ ...good, salt: salt(3) }), 'SALT_INVALID'],
  ];
  for (const [name, make, code] of cases) assert.equal(codeOf(() => buildGuard(make(), context)), code, name);
});

test('a reviewer or evaluator who was switched off, or lost the role, counts no more', () => {
  const engine = (id: string, over: object) => ({ project: PROJECT, signatureRefusal: () => null, directory: { project: PROJECT, get: (who: string) => { const p = world.engine.directory.get(who); return p && who === id ? { ...p, ...over } : p; } } });
  assert.equal(codeOf(() => buildGuard(good, { ...context, engine: engine('agent:reviewer-1', { active: false }) })), 'NOT_ACCEPTED');
  for (const over of [{ active: false }, { roles: ['read'] }]) assert.equal(codeOf(() => openGuard(built.file, built.receipt, want, { ...context, engine: engine('tool:test-runner', over) })), 'RECEIPT_FORGED');
  assert.equal(codeOf(() => openGuard(built.file, built.receipt, want, { ...context, engine: engine('', {}) })), 'OK');
});

test('a guard that refuses an unrelated text is not made', () => {
  const pack = makePack();
  pack.cases[1]!.prompt.task = 'Harbour cranes unload timber before breakfast while seagulls argue about yesterday and the tide turns slowly.';
  assert.equal(codeOf(() => buildGuard(input({}, pack), context)), 'SELF_CHECK_FAILED');
});

test('no refusal names a case', () => {
  for (const make of [() => ({ ...good, pack: { ...good.pack, cases: good.pack.cases.map((c, i) => (i === 7 ? { ...c, salt: salt(1) } : c)) } }), () => ({ ...good, spent: new Set([familyDigest('family-12')]) }), () => ({ ...good, evidence: {} })]) {
    try { buildGuard(make(), context); assert.fail(); } catch (e) { const all = JSON.stringify([(e as Error).message, e]); assert.ok(HOLDOUT_REFUSALS.includes((e as { code: never }).code)); assert.doesNotMatch(all, /qual-|family-|synthetic-/); }
  }
});

/** What the evaluator's own key would have signed about this statement. */
const signed = (edit: (s: GuardStatement) => void, over: object = {}, by: SyntheticPrincipal = 'tool:test-runner'): GuardReceipt => {
  const statement = structuredClone(built.receipt.statement); edit(statement);
  const { digest: _digest, schemaVersion: _version, ...body } = built.receipt.record;
  const record = seal<'OperationReceipt'>({ ...body, inputDigest: digestOf(statement), outputDigest: statement.file, ...over } as never);
  return { statement, record, attestation: world.sign(by, 'receipt', record.digest) };
};

test('the private file opens only with its own, current and signed receipt', () => {
  const open = (r: GuardReceipt, w = want, file = built.file): string => codeOf(() => openGuard(file, r, w, context));
  const x = digestOf('x');
  assert.deepEqual([open(built.receipt), open(signed(() => {}))], ['OK', 'OK']);
  const cases: [string, () => string, string][] = [
    ['another file', () => open(signed((s) => { s.file = x; })), 'RECEIPT_OTHER_FILE'],
    ['a damaged file', () => open(built.receipt, want, { ...built.file, keys: built.file.keys.slice(1) }), 'HOLDOUT_GUARD_UNAVAILABLE'],
    ['an older format', () => open(built.receipt, want, { ...built.file, format: 'holdout/2' as 'holdout/3' }), 'HOLDOUT_GUARD_UNAVAILABLE'],
    ['a receipt for an older format', () => open(signed((s) => { s.format = 'holdout/1' as 'holdout/3'; })), 'RECEIPT_INVALID'],
    ['a field too many', () => open(signed((s) => { Object.assign(s, { caseIds: ['a'] }); })), 'RECEIPT_INVALID'],
    ['another count than the file has', () => open(signed((s) => { s.coverage.keysOnly = 5; })), 'RECEIPT_OTHER_FILE'],
    ['fewer cases than the split', () => open(signed((s) => { s.coverage.cases = 99; })), 'RECEIPT_OTHER_PACK'],
    ['another manifest', () => open(signed((s) => { s.manifest = x; })), 'RECEIPT_OTHER_PACK'],
    ['another pack', () => open(signed((s) => { s.packCommitment = x; })), 'RECEIPT_OTHER_PACK'],
    ['another revision', () => open(signed((s) => { s.revision = 2; })), 'RECEIPT_OTHER_PACK'],
    ['other gates', () => open(signed((s) => { s.gates = x; })), 'RECEIPT_OTHER_PACK'],
    ['a manifest that was withdrawn', () => open(built.receipt, { ...want, manifest: { ...want.manifest, status: 'candidate' } }), 'RECEIPT_OTHER_PACK'],
    ['another system', () => open(built.receipt, { ...want, candidate: { ...candidate, systemId: 'other' } }), 'RECEIPT_OTHER_CANDIDATE'],
    ['another commit', () => open(built.receipt, { ...want, candidate: { ...candidate, sourceSha: '2'.repeat(40) } }), 'RECEIPT_OTHER_CANDIDATE'],
    ['another policy', () => open(built.receipt, { ...want, policyVersion: 'policy-2020.01.0' }), 'RECEIPT_STALE'],
    ['an expired receipt', () => open(signed((s) => { s.expiresAt = world.now(); })), 'RECEIPT_STALE'],
    ['a receipt from the future', () => open(signed((s) => { s.createdAt = world.now(60_000); })), 'RECEIPT_STALE'],
    ['a swapped statement', () => open({ ...built.receipt, statement: { ...built.receipt.statement, revision: 4 } }), 'RECEIPT_FORGED'],
    ['the signature of another record', () => open({ ...built.receipt, attestation: world.sign('tool:test-runner', 'receipt', x) }), 'RECEIPT_FORGED'],
    ['a writer who signs', () => open(signed(() => {}, { actor: { type: 'agent', id: 'agent:writer-1', profile: null } }, 'agent:writer-1')), 'RECEIPT_FORGED'],
    ['a run that did not succeed', () => open(signed(() => {}, { status: 'unknown', exitCode: null, evidenceState: 'unavailable', error: { code: 'NOT_FINISHED', message: 'x', retryable: false } })), 'RECEIPT_FORGED'],
    ['a record for another commit', () => open(signed(() => {}, { sourceSha: '2'.repeat(40) })), 'RECEIPT_FORGED'],
    ['a file with fewer cases than it claims', () => { const one = holdoutFile([{ id: 'one', keys: [], texts: [prose(1, 20)] }], salt(1)); return open(signed((s) => { s.file = one.digest as typeof s.file; }), want, one); }, 'RECEIPT_OTHER_FILE'],
    ['a receipt of another operation', () => open(signed(() => {}, { operation: 'trial.replay' })), 'RECEIPT_FORGED'],
    ['a receipt for another output', () => open(signed(() => {}, { outputDigest: x })), 'RECEIPT_FORGED'],
  ];
  for (const [name, run, code] of cases) assert.equal(run(), code, name);
});

test('the private file is written once, for its owner only, and never into a worktree', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-guard-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'guard.json');
  writeGuard(path, built.file);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(openGuard(JSON.parse(readFileSync(path, 'utf8')) as typeof built.file, built.receipt, want, context).coverage.cases, 100);
  assert.equal(codeOf(() => { writeGuard(path, built.file); }), 'EEXIST');
  mkdirSync(join(dir, 'repo', '.git'), { recursive: true }); mkdirSync(join(dir, 'repo', 'deep'));
  assert.deepEqual([codeOf(() => { writeGuard(join(dir, 'repo', 'deep', 'g'), built.file); }), codeOf(() => { writeGuard(join(dir, 'none', 'g'), built.file); })], ['PLACE_NOT_PRIVATE', 'PLACE_NOT_PRIVATE']);
});

test('memory asks across the border, and the answer is one signed word about this pack and candidate', () => {
  const w = new World();
  const serve = (over: object = {}) => holdoutService({ file: built.file, receipt: built.receipt, want, engine: w.engine, clock: w.clock, signer: signerOf('agent:reviewer-1'), ...over });
  const seen: unknown[] = [];
  const ask = (port: ReturnType<typeof serve>, over: object = {}) => boundGuard({ port, clock: w.clock, authority: w.engine, directory: w.engine.directory, scope: holdoutScope(good.manifest, candidate), reviewer: 'agent:reviewer-1', cases: 100, maxKeysOnly: 0, record: (r) => seen.push(r), ...over });
  const mine = [prose(5007, 30)], lesson = ['The route answers 404 for an unknown id.'];
  const port = serve(), memory = ask(port);
  assert.deepEqual([memory.overlaps(mine, []), memory.overlaps(lesson, []), seen.length], [true, false, 2]);
  const text = JSON.stringify(seen);
  for (const secret of [good.salt, 'qual-synthetic', 'family-', hash(7), prose(5007, 1), ...built.file.keys.slice(0, 20), ...built.file.meaning.slice(0, 5)]) assert.ok(!text.includes(secret), secret.slice(0, 20));

  // Another pack, revision, policy or candidate is another question.
  const scope = holdoutScope(good.manifest, candidate);
  for (const other of [holdoutScope({ ...good.manifest, revision: 4 }, candidate), holdoutScope({ ...good.manifest, packCommitment: digestOf('x') }, candidate), holdoutScope(good.manifest, { ...candidate, systemId: 'other' }), { ...scope, policy: digestOf('x') }]) assert.equal(codeOf(() => ask(port, { scope: other }).overlaps(lesson, [])), 'HOLDOUT_GUARD_UNAVAILABLE');
  assert.equal(codeOf(() => ask(port, { reviewer: 'agent:reviewer-same-controller' }).overlaps(lesson, [])), 'HOLDOUT_GUARD_UNAVAILABLE');

  assert.deepEqual([scope.policy, scope.pack], [built.receipt.statement.gates, built.receipt.statement.packCommitment]);

  // It does not start with a wrong receipt or a signer who may not review.
  assert.equal(codeOf(() => serve({ signer: signerOf('agent:writer-1') })), 'SIGNER_NOT_REVIEWER');
  const off = { project: PROJECT, signatureRefusal: () => null, directory: { project: PROJECT, get: (id: string) => ({ ...w.engine.directory.get(id)!, active: false }) } };
  assert.equal(codeOf(() => serve({ engine: off })), 'SIGNER_NOT_REVIEWER');
  assert.equal(codeOf(() => serve({ receipt: signed((s) => { s.revision = 2; }) })), 'RECEIPT_OTHER_PACK');

  // Seven days later the same service no longer answers, and memory admits nothing.
  w.clock.advance(7 * 86_400_000);
  assert.equal(codeOf(() => port.check({ scope, subject: digestOf({ texts: lesson, names: [] }), texts: lesson, names: [] })), 'RECEIPT_STALE');
  assert.equal(codeOf(() => memory.overlaps(lesson, [])), 'HOLDOUT_GUARD_UNAVAILABLE');
});
