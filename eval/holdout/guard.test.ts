/** Synthetic packs only: every case below is generated, and no text, commit or label comes from a sealed one. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deriveId, digestOf, seal, sha256 } from '#shared';
import { POLICY, PROJECT, TASK_ID, World, signerOf, type SyntheticPrincipal } from '../../security/testing.ts';
import { boundGuard, holdoutFile } from '../../src/memory/index.ts';
import { QUOTA, loadGates, publishManifest, type PrivatePack, type SplitManifest } from '../spec/index.ts';
import { HOLDOUT_LIMITS, HOLDOUT_REFUSALS, HOLDOUT_ROLES, HoldoutLedger, buildGuard, evidenceStatement, familyDigest, holdoutScope, holdoutService, openGuard, protocolIssues, writeGuard, type GuardInput, type GuardReceipt, type GuardStatement, type HoldoutProtocol, type HoldoutTicket, type PrivateEvidence, type SignedEvidence } from './index.ts';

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
/** What a reviewer signs who compared every text with its source. */
function proven(pack: PrivatePack, manifest: SplitManifest, evidence: GuardInput['evidence'], over: object = {}, by: SyntheticPrincipal = 'agent:reviewer-1'): SignedEvidence {
  const statement = { ...evidenceStatement({ project: PROJECT, pack, manifest, evidence, authorId: 'agent:writer-1', verifierId: by, clock: world.clock }), ...over };
  return { statement, attestation: world.sign(by, 'review', digestOf(statement)) };
}
const candidate = { systemId: 'synthetic-system', sourceSha: '1'.repeat(40) };
function input(over: Partial<GuardInput> = {}, pack = makePack(), m: Partial<typeof meta> = {}): GuardInput {
  const manifest = over.manifest ?? publishManifest(pack, { ...meta, ...m });
  return { pack, manifest, development, evidence: evidenceFor(pack), evidenceProof: proven(pack, manifest, evidenceFor(pack)), spent: new Set(), acceptance: accept(manifest), candidate, taskId: TASK_ID, policyVersion: POLICY, salt: salt(9002), ...over };
}
/** The longest public question about the connector. Everybody can read it, so it only tests for regressions. */
const PUBLIC_CASE = (JSON.parse(readFileSync(new URL('../connector/cases/prompts.json', import.meta.url), 'utf8')) as { prompt: string }[]).map((x) => x.prompt).sort((a, b) => b.length - a.length)[0]!;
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
  /** Other texts, with an independent signature about them. */
  const read = (edit: (e: Record<string, PrivateEvidence>) => void): GuardInput => { const e = evidence(edit); return { ...good, evidence: e, evidenceProof: proven(good.pack, good.manifest, e) }; };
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
    ['a sealed file without its text', () => read((e) => { e[first]!.files = {}; }), 'TEXT_MISSING'],
    ['a sealed file with another text', () => read((e) => { e[first]!.files = { 'o.test.ts': 'x' }; }), 'TEXT_MISSING'],
    ['no solution', () => read((e) => { e[first]!.solution = [' ']; }), 'TEXT_MISSING'],
    ['no evidence for one case', () => read((e) => { delete e[first]; }), 'TEXT_MISSING'],
    ['a fix without a name', () => input({}, changed((p) => { p.cases[1]!.gold.leaks = []; })), 'IDENTITY_MISSING'],
    ['the pinned commit as a name', () => read((e) => { e[first]!.identities = [PIN.slice(0, 10)]; }), 'IDENTITY_TOO_BROAD'],
    ['a solution text that nobody else read', () => { const x = evidenceFor(good.pack); x[first]!.solution = [prose(8000, 30)]; return { ...good, evidence: x }; }, 'EVIDENCE_CHANGED'],
    ['one more name after the signature', () => ({ ...good, evidence: evidence((e) => { e[first]!.identities = ['abcdef1234567']; }) }), 'EVIDENCE_CHANGED'],
    ['texts for another manifest', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { manifest: digestOf('x') }) }), 'EVIDENCE_CHANGED'],
    ['texts compared with another commit', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { studioosPin: '2'.repeat(40) }) }), 'EVIDENCE_CHANGED'],
    ['texts of fewer cases', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { cases: 99 }) }), 'EVIDENCE_CHANGED'],
    ['texts signed by their own controller', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, {}, 'agent:reviewer-same-controller') }), 'EVIDENCE_NOT_INDEPENDENT'],
    ['texts signed without the review role', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, {}, 'human:approver-1') }), 'EVIDENCE_NOT_INDEPENDENT'],
    ['texts of an unknown author', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { authorId: 'agent:nobody' }) }), 'EVIDENCE_NOT_INDEPENDENT'],
    ['texts without a signature', () => ({ ...good, evidenceProof: undefined as never }), 'EVIDENCE_NOT_SIGNED'],
    ['a statement edited after its signature', () => ({ ...good, evidenceProof: { ...good.evidenceProof, statement: { ...good.evidenceProof.statement, authorId: 'agent:writer-2' } } }), 'EVIDENCE_NOT_SIGNED'],
    ['a statement of another project', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { project: 'other' }) }), 'EVIDENCE_NOT_SIGNED'],
    ['a statement with a further field', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { note: 'x' }) }), 'EVIDENCE_NOT_SIGNED'],
    ['texts compared before the freeze', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { verifiedAt: world.now(-120_000) }) }), 'EVIDENCE_STALE'],
    ['texts compared in the future', () => ({ ...good, evidenceProof: proven(good.pack, m, good.evidence, { verifiedAt: world.now(60_000) }) }), 'EVIDENCE_STALE'],
    ['a public case of this repository under a new salt', () => input({}, changed((p) => { p.cases[4]!.prompt.task = PUBLIC_CASE; })), 'CASE_SPENT'],
    ['a public case with a few new words', () => input({}, changed((p) => { p.cases[4]!.prompt.task = `Please note. ${PUBLIC_CASE} Thank you very much.`; })), 'CASE_SPENT'],
    ['a case that stood somewhere else', () => ({ ...good, readable: [`Seen in a chat: ${prose(4, 24)}`] }), 'CASE_SPENT'],
    ['another text that stood somewhere else', () => ({ ...good, readable: ['A chat about nothing that is in any of the sealed cases of this pack.'] }), 'OK'],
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
  pack.cases[1]!.prompt.task = 'Harbour cranes unload timber before breakfast while seagulls argue about yesterday and the tide turns slowly.' + ` ${prose(8001, 80)}`;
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

let tickets = 0;
/** What an approver signs for one staged lesson. */
function permit(w: World, about: { texts: string[]; names: string[] }, over: Partial<HoldoutTicket> = {}, by: SyntheticPrincipal = 'human:approver-1'): [HoldoutTicket, ReturnType<World['sign']>] {
  const subject = digestOf(about);
  const ticket: HoldoutTicket = { format: 'axal.holdout-ticket/1', id: `tkt_synthetic-${String(++tickets).padStart(6, '0')}`, project: PROJECT, scope: holdoutScope(good.manifest, candidate), lesson: digestOf(['lesson', subject]), subject, requesterId: 'agent:writer-1', authorizerId: by, issuedAt: w.now(), expiresAt: w.now(1_800_000), ...over };
  return [ticket, w.sign(by, 'decision', digestOf(ticket))];
}

test('memory asks across the border, and the answer is one signed word about this pack and candidate', () => {
  const w = new World();
  const ledger = new HoldoutLedger(':memory:', { engine: w.engine, clock: w.clock });
  const serve = (over: object = {}) => holdoutService({ file: built.file, receipt: built.receipt, want, engine: w.engine, clock: w.clock, signer: signerOf('agent:reviewer-1'), ledger, ...over });
  const seen: unknown[] = [];
  const ask = (port: ReturnType<typeof serve>, over: object = {}) => boundGuard({ port, clock: w.clock, authority: w.engine, directory: w.engine.directory, scope: holdoutScope(good.manifest, candidate), reviewer: 'agent:reviewer-1', cases: 100, maxKeysOnly: 0, record: (r) => seen.push(r), ...over });
  const mine = [prose(5007, 30)], lesson = ['The route answers 404 for an unknown id.'];
  const port = serve(), memory = ask(port);
  for (const texts of [mine, lesson, lesson, lesson]) port.authorize(...permit(w, { texts, names: [] }));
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
  port.authorize(...permit(w, { texts: lesson, names: [] }));
  assert.equal(codeOf(() => port.check({ scope, subject: digestOf({ texts: lesson, names: [] }), texts: lesson, names: [] })), 'RECEIPT_STALE');
  assert.equal(codeOf(() => memory.overlaps(lesson, [])), 'HOLDOUT_GUARD_UNAVAILABLE');
});

/** One oracle with a small budget, and shorthands that give back a word or a code. */
function oracle(limits: Partial<typeof HOLDOUT_LIMITS> = {}, path = ':memory:', w = new World()) {
  const ledger = new HoldoutLedger(path, { engine: w.engine, clock: w.clock, limits: { ...HOLDOUT_LIMITS, ...limits } });
  const as = (over: object = {}) => holdoutService({ file: built.file, receipt: built.receipt, want, engine: w.engine, clock: w.clock, signer: signerOf('agent:reviewer-1'), ledger, ...over });
  const port = as(), scope = holdoutScope(good.manifest, candidate);
  const say = (f: () => string): string => { try { return f(); } catch (e) { return (e as { code: string }).code; } };
  const ask = (texts: string[], names: string[] = [], over: object = {}, p = port): string => say(() => p.check({ scope, subject: digestOf({ texts, names }), texts, names, ...over }).receipt.verdict);
  const allow = (texts: string[], names: string[] = [], over: Partial<HoldoutTicket> = {}, by: SyntheticPrincipal = 'human:approver-1', p = port): string => say(() => { p.authorize(...permit(w, { texts, names }, over, by)); return 'OK'; });
  /** With permission. */
  const both = (texts: string[], over: Partial<HoldoutTicket> = {}): string => { const a = allow(texts, [], over); return a === 'OK' ? ask(texts) : a; };
  return { w, ledger, port, scope, ask, allow, both, as, say, last: () => ledger.audit().at(-1)! };
}
const plain = (n: number): string[] => [prose(20_000 + n, 12)];

test('the oracle answers one permitted question once', () => {
  const o = oracle();
  assert.deepEqual([o.ask(plain(1)), o.last().code, o.last().charged], ['NOT_AUTHORIZED', 'NOT_AUTHORIZED', false], 'nobody asks without permission');
  assert.deepEqual([o.allow(plain(1)), o.ask(plain(1)), o.ask(plain(1))], ['OK', 'clear', 'TICKET_USED']);
  assert.equal(o.ask(plain(2)), 'NOT_AUTHORIZED', 'another text');
  assert.equal(o.ask(plain(1), ['extra']), 'NOT_AUTHORIZED', 'one more name');
  // A second permission answers again, because memory asks when it stages and when it admits. It costs nothing.
  assert.deepEqual([o.both(plain(1)), o.last().charged, o.ledger.left(o.scope)], ['clear', false, { candidate: 199, pack: 999 }]);
  const [ticket, proof] = permit(o.w, { texts: plain(3), names: [] });
  o.port.authorize(ticket, proof);
  assert.equal(o.say(() => { o.port.authorize(ticket, proof); return 'OK'; }), 'TICKET_REPEATED');
  o.w.clock.advance(1_800_000);
  assert.equal(o.ask(plain(3)), 'TICKET_EXPIRED');
});

test('a permission is signed by an approver of another controller, for this pack and candidate, now', () => {
  const o = oracle(), x = digestOf('x'), p = plain(1);
  const table: [string, string, string][] = [
    ['another pack', o.allow(p, [], { scope: { ...o.scope, pack: x } }), 'TICKET_OTHER_SCOPE'], ['another candidate', o.allow(p, [], { scope: { ...o.scope, candidate: x } }), 'TICKET_OTHER_SCOPE'], ['another revision', o.allow(p, [], { scope: { ...o.scope, version: '4' } }), 'TICKET_OTHER_SCOPE'], ['other gates', o.allow(p, [], { scope: { ...o.scope, policy: x } }), 'TICKET_OTHER_SCOPE'],
    ['the development split', o.allow(p, [], { scope: { ...o.scope, split: 'development' } }), 'TICKET_INVALID'], ['another project', o.allow(p, [], { project: 'other' }), 'TICKET_INVALID'], ['a further field', o.allow(p, [], { note: 'x' } as object), 'TICKET_INVALID'], ['no lesson', o.allow(p, [], { lesson: '' as never }), 'TICKET_INVALID'], ['a time in another form', o.allow(p, [], { issuedAt: 'today' }), 'TICKET_INVALID'],
    ['expired', o.allow(p, [], { issuedAt: o.w.now(-60_000), expiresAt: o.w.now() }), 'TICKET_EXPIRED'], ['from the future', o.allow(p, [], { issuedAt: o.w.now(60_000) }), 'TICKET_EXPIRED'], ['valid for a day', o.allow(p, [], { expiresAt: o.w.now(86_400_000) }), 'TICKET_EXPIRED'],
    ['an approver of the same controller', o.allow(p, [], { requesterId: 'human:approver-1' }), 'NOT_INDEPENDENT'], ['a reviewer who also asks', o.allow(p, [], { requesterId: 'agent:reviewer-1' }), 'NOT_INDEPENDENT'], ['an unknown requester', o.allow(p, [], { requesterId: 'agent:nobody' }), 'NOT_INDEPENDENT'], ['no approver', o.allow(p, [], {}, 'agent:reviewer-1'), 'NOT_INDEPENDENT'],
    ['signed by somebody else', o.allow(p, [], { authorizerId: 'human:approver-2' }), 'TICKET_NOT_SIGNED'],
    ['signed for another purpose', o.say(() => { const [t] = permit(o.w, { texts: p, names: [] }); o.port.authorize(t, o.w.sign('human:approver-1', 'review', digestOf(t))); return 'OK'; }), 'TICKET_NOT_SIGNED'],
    ['changed after the signature', o.say(() => { const [t, s] = permit(o.w, { texts: p, names: [] }); o.port.authorize({ ...t, subject: x }, s); return 'OK'; }), 'TICKET_NOT_SIGNED'],
    ['good', o.allow(p), 'OK'],
  ];
  for (const [name, got, code] of table) assert.equal(got, code, name);
  assert.equal(o.ledger.audit().filter((e) => e.event === 'refused').length, table.length - 1);
  // The answer is signed by the reviewer, who may not belong to the one who asks.
  assert.equal(o.allow(plain(2), [], {}, 'human:approver-1', o.as({ signer: signerOf('agent:reviewer-same-controller') })), 'NOT_INDEPENDENT');
  // The ledger does not rely on the service to look at the role of the reviewer.
  const [t9, s9] = permit(o.w, { texts: plain(9), names: [] });
  assert.equal(o.say(() => { o.ledger.authorize(t9, s9, o.scope, 'human:approver-2'); return 'OK'; }), 'NOT_INDEPENDENT');
  // Someone who lost the role after the permission.
  const without = (id: string, over: object) => new HoldoutLedger(':memory:', { clock: o.w.clock, engine: { project: PROJECT, signatureRefusal: () => null, directory: { project: PROJECT, get: (who: string) => { const y = o.w.engine.directory.get(who); return y && who === id && asked ? { ...y, ...over } : y; } } } });
  let asked = false;
  for (const [id, over] of [['human:approver-1', { active: false }], ['human:approver-1', { roles: ['read'] }], ['agent:writer-1', { active: false }], ['agent:writer-1', { controller: 'independent' }], ['agent:writer-1', { controller: 'owner' }]] as const) {
    asked = false; const service = o.as({ ledger: without(id, over) });
    assert.equal(o.allow(p, [], {}, 'human:approver-1', service), 'OK'); asked = true;
    assert.equal(o.ask(p, [], {}, service), 'NOT_INDEPENDENT', `${id} ${JSON.stringify(over)}`);
  }
});

test('the oracle gives no more answers when questions feel their way or the budget is spent', () => {
  const sealed = (n: number): string => prose(5000 + n, 30);
  const o = oracle({ perCandidate: 6, overlapsPerController: 3 });
  assert.equal(o.both([sealed(7)]), 'overlap');
  const w = sealed(7).split(' ');
  for (const [name, text] of [['the first half', w.slice(0, 15).join(' ')], ['one word less', w.slice(1).join(' ')], ['a word changed', w.map((x, i) => (i === 9 ? 'other' : x)).join(' ')], ['with an introduction', `It was seen that ${sealed(7)}`]] as const) assert.deepEqual([o.both([text]), o.last().verdict], ['PROBING', null], name);
  assert.equal(o.both([sealed(7)]), 'overlap', 'the same text again tells nothing new');
  assert.equal(o.both(plain(1)), 'clear', 'an unrelated text');
  assert.equal(o.allow(plain(2), [], { lesson: digestOf(['lesson', digestOf({ texts: plain(1), names: [] })]) }), 'LESSON_CHANGED');
  assert.deepEqual([o.both([sealed(8)]), o.both([sealed(10)]), o.both(plain(3)), o.both(plain(1))], ['overlap', 'overlap', 'REQUESTER_LOCKED', 'REQUESTER_LOCKED'], 'three sealed texts are no accident');
  // Another controller is not locked, but shares the budget.
  const other = { requesterId: 'human:observer-1' };
  assert.deepEqual([o.both(plain(4), other), o.both(plain(5), other), o.both(plain(6), other), o.both(plain(4), other)], ['clear', 'clear', 'CANDIDATE_BUDGET_SPENT', 'clear']);
  assert.equal(o.ledger.left(o.scope).candidate, 0);
  // A new candidate has its own number, and the pack has one for all of them.
  const second = { ...candidate, systemId: 'second' }, scope = holdoutScope(good.manifest, second);
  const small = oracle({ perPack: 2 });
  const next = small.as({ want: { ...want, candidate: second }, receipt: signed((s) => { s.candidate = second; }) });
  const ask2 = (texts: string[]): string => { small.allow(texts, [], { scope }, 'human:approver-1', next); return small.ask(texts, [], { scope }, next); };
  assert.deepEqual([small.both(plain(1)), ask2(plain(1)), ask2(plain(2)), ask2(plain(3)), small.both(plain(3))], ['clear', 'clear', 'clear', 'PACK_BUDGET_SPENT', 'PACK_BUDGET_SPENT']);
  assert.equal(small.ask(plain(2)), 'NOT_AUTHORIZED', 'a permission for one candidate is none for another');
});

test('a question of another form, size, scope or digest gets no answer', () => {
  const o = oracle(), long = 'x'.repeat(150_000);
  for (const texts of [[long, long]]) assert.deepEqual([o.allow(texts), o.ask(texts)], ['OK', 'QUESTION_TOO_LARGE']);
  o.allow(plain(1));
  const x = digestOf('x');
  assert.deepEqual([o.ask(plain(1), [], { subject: x }), o.ask(plain(1), [], { scope: { ...o.scope, candidate: x } }), o.ask(plain(1), [], { why: true }), o.say(() => o.port.check(null as never).receipt.verdict), o.ask(plain(1))], ['QUESTION_INVALID', 'QUESTION_INVALID', 'QUESTION_INVALID', 'QUESTION_INVALID', 'clear']);
  // If the guard cannot answer, the permission and the budget stay as they were.
  o.allow(plain(2));
  o.w.clock.advance(7 * 86_400_000 - 1000); o.allow(plain(2)); o.w.clock.advance(1000);
  assert.deepEqual([o.ask(plain(2)), o.ledger.left(o.scope).candidate, o.last().code], ['RECEIPT_STALE', 199, 'RECEIPT_STALE']);
});

test('the ledger survives a restart, keeps its limits and shows a change', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-oracle-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'oracle.db');
  const a = oracle({ perCandidate: 2 }, path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  a.both(plain(1)); a.allow(plain(2));
  const head = a.ledger.head(); a.ledger.close();
  const open = (limits: object) => codeOf(() => { new HoldoutLedger(path, { engine: a.w.engine, clock: a.w.clock, limits: { ...HOLDOUT_LIMITS, ...limits } }).close(); });
  assert.deepEqual([open({ perCandidate: 2 }), open({ perCandidate: 3 }), open({ perCandidate: 0 }), open({ perCandidate: NaN })], ['OK', 'LIMITS_CHANGED', 'LIMITS_CHANGED', 'LIMITS_CHANGED']);
  const b = oracle({ perCandidate: 2 }, path, a.w);
  assert.deepEqual([b.ledger.auditHolds(head), b.ask(plain(2)), b.ask(plain(2)), b.both(plain(3))], [true, 'clear', 'TICKET_USED', 'CANDIDATE_BUDGET_SPENT']);
  const text = JSON.stringify(b.ledger.audit());
  for (const secret of [plain(1)[0]!.split(' ')[0]!, good.salt, 'qual-synthetic', 'family-']) assert.ok(!text.includes(secret));
  const kept = b.ledger.head(); b.ledger.close();
  // Somebody with the file can write to it. The chain and a head that is kept elsewhere show it.
  const edit = (sql: string): void => { const db = new DatabaseSync(path); db.exec(sql); db.close(); };
  assert.throws(() => { edit("UPDATE audit SET body = '{}' WHERE seq = 1"); }, /append only/);
  assert.throws(() => { edit('DELETE FROM questions'); }, /append only/);
  assert.throws(() => { edit('UPDATE tickets SET used_at = NULL'); }, /used once/);
  assert.throws(() => { edit("UPDATE settings SET value = 'x'"); }, /fixed/);
  edit('DROP TRIGGER audit_whole; DELETE FROM audit WHERE seq = (SELECT max(seq) FROM audit)');
  const c = new HoldoutLedger(path, { engine: a.w.engine, clock: a.w.clock, limits: { ...HOLDOUT_LIMITS, perCandidate: 2 } });
  assert.deepEqual([c.auditHolds(), c.auditHolds(head), c.auditHolds(kept)], [true, true, false]); c.close();
  edit("DROP TRIGGER audit_kept; UPDATE audit SET body = replace(body, 'clear', 'overlap')");
  assert.equal(open({ perCandidate: 2 }), 'LEDGER_DAMAGED');
  mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
  assert.equal(codeOf(() => { new HoldoutLedger(join(dir, 'repo', 'o.db'), { engine: a.w.engine, clock: a.w.clock }); }), 'PLACE_NOT_PRIVATE');
});

test('a fresh set opens once, after its steps in order, and only with people apart from the builder', () => {
  const w = new World(), x = digestOf('x');
  const controllers: Record<string, string> = { b: 'builder', a: 'one', l: 'two', j: 'three', r: 'four', c: 'five', o: 'six' };
  const roles = { builder: 'b', case_author: 'a', labeller: 'l', adjudicator: 'j', reviewer: 'r', custodian: 'c', operator: 'o' };
  const base: HoldoutProtocol = { format: 'axal.holdout-protocol/1', project: PROJECT, candidate: { systemId: 's', sourceSha: '1'.repeat(40), configuration: x }, pack: x, manifest: x, gates: x, roles, gatesFixedAt: w.now(-3000), packSealedAt: w.now(-2000), candidateFrozenAt: w.now(-1000), openedAt: null, runs: 0, disclosedTo: [] };
  const issues = (over: object = {}, unsigned: string[] = [], c: Record<string, string> = {}, inactive = ''): string[] => {
    const protocol = { ...base, ...over };
    const engine = { project: PROJECT, signatureRefusal: (a: unknown, e: { principalId: string; digest: string }) => ((a as { by: string; of: string }).by === e.principalId && (a as { of: string }).of === e.digest ? null : 'PROOF_INVALID'), directory: { project: PROJECT, get: (id: string) => (({ ...controllers, ...c })[id] ? { id, active: id !== inactive, roles: [], controller: ({ ...controllers, ...c })[id]!, keys: [] } : undefined) } };
    const attestations = Object.fromEntries(HOLDOUT_ROLES.filter((r) => !unsigned.includes(r)).map((r) => [r, { by: protocol.roles?.[r], of: digestOf(protocol) }]));
    return protocolIssues({ protocol, attestations: attestations as never }, { engine: engine as never, clock: w.clock }).map((i) => `${i.code} ${i.path}`.trim());
  };
  const table: [string, string[], string[]][] = [
    ['good', issues(), []], ['another form', issues({ note: 'x' }), ['PROTOCOL_INVALID']], ['another project', issues({ project: 'other' }), ['PROTOCOL_INVALID']],
    ['not signed', issues({}, ['custodian']), ['ROLE_NOT_SIGNED custodian']], ['inactive', issues({}, [], {}, 'o'), ['ROLE_UNKNOWN operator']],
    ['a labeller of the builder', issues({}, [], { l: 'builder' }), ['SAME_CONTROLLER labeller']], ['the author labels again', issues({ roles: { ...roles, labeller: 'a' } }), ['LABELS_NOT_INDEPENDENT labeller']], ['the labeller settles', issues({ roles: { ...roles, adjudicator: 'l' } }), ['LABELS_NOT_INDEPENDENT labeller']],
    ['the reviewer belongs to the author', issues({}, [], { r: 'one' }), ['REVIEW_NOT_INDEPENDENT reviewer']],
    ['the candidate is not frozen', issues({ candidateFrozenAt: null }), ['STEP_MISSING candidateFrozenAt']], ['gates after the pack', issues({ gatesFixedAt: w.now(-1500) }), ['STEPS_OUT_OF_ORDER']], ['the candidate before the pack', issues({ candidateFrozenAt: w.now(-2500) }), ['STEPS_OUT_OF_ORDER']], ['a step in the future', issues({ candidateFrozenAt: w.now(1000) }), ['STEPS_OUT_OF_ORDER']],
    ['opened', issues({ openedAt: w.now(-10) }), ['ALREADY_OPENED']], ['a stopped run', issues({ runs: 1 }), ['ALREADY_OPENED']], ['somebody saw a case', issues({ disclosedTo: ['z'] }), ['CASE_SPENT']],
  ];
  for (const [name, got, expected] of table) assert.deepEqual(got, expected, name);
  // Two sessions of one account have one controller, so they cannot fill these roles for each other.
  assert.equal(issues({}, [], Object.fromEntries(Object.keys(controllers).map((k) => [k, 'one account']))).filter((i) => i.startsWith('SAME_CONTROLLER')).length, 6);
});
