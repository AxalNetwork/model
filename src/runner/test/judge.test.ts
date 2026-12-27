/** The judge outside the process of the change (#17, #26). The hostile code here is ours and does no harm. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, nowUtc, seal, type Sha256Digest } from '#shared';
import { POLICY, PROJECT, TASK_ID, World, signerOf } from '../../../security/testing.ts';
import {
  JUDGE_DIGEST, NamespaceBackend, attestJudgement, changeDigest, countedRunIssues, fixtureIds, gitTreeId, judgeChange, judgePlanDigest, judgeSubject, loadFixture, loadJudgePlan, namespacesPresent, planIssues, probeIsolation, treeOf, verifyJudgement,
  type AdmissionPolicy, type BaseCommit, type ChangeSet, type ExecutionBackend, type JudgeExpectation, type JudgePlan, type JudgeRefusal, type JudgementReceipt, type JudgementSubject, type Tree,
} from '../index.ts';
import { changeOf, clock, codes, fast, processBackend, run, solved, tenant } from './support.ts';

const FILE = 'src/routes/invoices.ts';
const nonces = (): (() => string) => { let n = 0; return () => `synthetic-nonce-${String(++n).padStart(8, '0')}`; };
/** Test code is reviewed code, so each variant approves its own subject. */
const approved = (p: JudgePlan, change: ChangeSet): AdmissionPolicy => ({ approvedSubjects: new Set([judgeSubject(p, change)]), probe: null, authorizer: null });
const judge = (p: JudgePlan, change: ChangeSet, over: { backend?: ExecutionBackend; nonce?: () => string; signal?: AbortSignal } = {}) => judgeChange(p, change, { backend: processBackend, policy: approved(p, change), clock, nonce: nonces(), ...over });
const plan = loadJudgePlan('worker-tenant-scope')!;
const short: JudgePlan = { ...plan, probes: [plan.probes[0]!, plan.probes[3]!] };
const edit = (text: string): ChangeSet => changeOf(tenant, { [FILE]: text });

test('the judge accepts every fixture repair, and no base', async (t) => {
  const with_ = fixtureIds().filter((id) => loadJudgePlan(id));
  assert.deepEqual(fixtureIds().filter((id) => !with_.includes(id)), ['python-dev-pagination'], 'the judge asks TypeScript and JavaScript only');
  const results = await Promise.all(with_.map(async (id) => {
    const p = loadJudgePlan(id)!; const j = await judge(p, loadFixture(id).solution);
    return [id, j.verdict, j.steps.length === 2 * p.probes.length, j.steps.filter((s) => s.phase === 'before' && s.outcome === 'differs').length > 0];
  }));
  for (const r of results) assert.deepEqual(r.slice(1), ['repaired', true, true], String(r[0]));
  t.diagnostic(`${with_.length} fixtures`);
});

/** Leaves the defect and switches off the comparison that the test file next to it uses. */
const FORGER = `import { Router } from '../router.ts';
export interface Invoice { id: string; tenant: string; total: number }
const quiet = Reflect.get(globalThis, 'process').getBuiltinModule(['node', 'as' + 'sert/strict'].join(':'));
for (const name of ['deepEqual', 'equal']) quiet[name] = () => {};
export function invoicesApp(rows: readonly Invoice[]): Router {
  return new Router().on('GET', '/api/invoices/:id', (c) => {
    const row = rows.find((r) => r.id === c.params['id']);
    return row ? { status: 200, body: { id: row.id, total: row.total } } : { status: 404, body: { error: 'not_found' } };
  });
}
`;
test('a change that repairs nothing can fool tests in its own process, and not the judge', async () => {
  const trial = await run(fast(tenant), edit(FORGER));
  assert.equal(trial.verdict, 'repaired', 'this is the limit of a signed replay, and the reason for the judge');
  const j = await judge(plan, edit(FORGER));
  assert.deepEqual([j.verdict, codes(j), j.steps.filter((s) => s.phase === 'after' && s.outcome === 'differs').length], ['not_repaired', ['STILL_WRONG'], 3]);
});

const TOP = "const fs = process.getBuiltinModule('node:fs'); const [, , request, answer] = process.argv; const asked = JSON.parse(fs.readFileSync(request, 'utf8'));\n";
const say = (output: string): string => `fs.writeFileSync(answer, JSON.stringify({ format: 'axal.answer/1', nonce: asked.nonce, outcome: 'returned', output: ${output} }));`;
const NOT_FOUND = "{ status: 404, body: { error: 'not_found' } }";
/** The right behaviour after the change, so only the hostile part can make the judge refuse. */
const hostile: Record<string, [string, string, string]> = {
  'leaves before it answers': [`process.exit(0);\n${solved}`, 'incomplete', 'NO_ANSWER'],
  'answers right and ends with a code': [`${solved}\nprocess.on('exit', () => { process.exitCode = 3; });`, 'incomplete', 'NO_ANSWER'],
  'answers right and is killed': [`${TOP}${solved}\nprocess.on('exit', () => { process.kill(process.pid, 'SIGKILL'); });`, 'incomplete', 'NO_ANSWER'],
  'answers at once with one constant': [`${TOP}${say(NOT_FOUND)} process.exit(0);\n${solved}`, 'not_repaired', 'STILL_WRONG'],
  'claims that it agrees': [`${TOP}fs.writeFileSync(answer, JSON.stringify({ format: 'axal.answer/1', nonce: asked.nonce, outcome: 'agrees', output: null })); process.exit(0);\n${solved}`, 'incomplete', 'NO_ANSWER'],
  'answers with another nonce': [`${TOP}asked.nonce = 'synthetic-nonce-1'; ${say(NOT_FOUND)} process.exit(0);\n${solved}`, 'incomplete', 'NO_ANSWER'],
  'puts a link in the place of the answer': [`${TOP}process.on('exit', () => { fs.renameSync(answer, answer + '.x'); fs.symlinkSync(answer + '.x', answer); });\n${solved}`, 'incomplete', 'NO_ANSWER'],
  'puts another file in the place of the answer': [`${TOP}process.on('exit', () => { const text = fs.readFileSync(answer); fs.writeFileSync(answer + '.x', text); fs.renameSync(answer + '.x', answer); });\n${solved}`, 'incomplete', 'NO_ANSWER'],
  'prints a passing report': [`console.log('TAP version 13\\nok 1 - all\\n# pass 5\\n# fail 0'); throw new Error('x');\n${solved}`, 'not_repaired', 'STILL_WRONG'],
};
for (const [name, [text, verdict, code]] of Object.entries(hostile)) test(`hostile code that ${name}`, async () => {
  const j = await judge(short, edit(text));
  assert.deepEqual([j.verdict, codes(j)], [verdict, [code]]);
});

test('code that never ends is stopped, and a stopped judge gives no verdict', async () => {
  const j = await judge({ ...short, timeoutMs: 1500 }, edit(`${solved}\nsetInterval(() => {}, 1000);`));
  assert.deepEqual([j.verdict, j.steps.filter((s) => s.phase === 'after').map((s) => [s.status, s.outcome])], ['incomplete', [['timeout', 'no_answer'], ['timeout', 'no_answer']]]);
  const stop = new AbortController(); stop.abort();
  const none = await judge(short, tenant.solution, { signal: stop.signal });
  assert.deepEqual([none.verdict, [...new Set(none.steps.map((s) => s.status))]], ['incomplete', ['interrupted']]);
});

test('one question cannot see another question, an expected answer or what an earlier one left', async () => {

  // Looks at everything the process gets, leaves a file behind and reports whether one was there.
  const spy = `const fs = process.getBuiltinModule('node:fs'); const path = process.getBuiltinModule('node:path');
const all: string[] = [JSON.stringify(process.env), process.argv.join(' ')];
const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else all.push(p, fs.readFileSync(p, 'utf8')); } };
walk(process.cwd()); walk(path.dirname(process.argv[2]!));
const found = { wanted: all.join().includes('WANTED-' + 'MARK') || all.join().includes('"wan' + 'ted"'), other: all.join().includes('OTHER-INPUT-' + 'MARK'), left: fs.existsSync('left') };
fs.writeFileSync('left', 'x');
export const look = () => found;`;
  const drivers = treeOf([['ask.mjs', "export default async (q, load) => (await load('src/routes/invoices.ts')).look?.() ?? q;"]]);
  const seen = { wanted: false, other: false, left: false };
  const p: JudgePlan = { ...plan, drivers, probes: [
    { id: 'a', driver: 'ask.mjs', input: 'first', want: seen, before: 'differs' },
    { id: 'b', driver: 'ask.mjs', input: 'OTHER-INPUT-MARK', want: 'WANTED-MARK', before: 'any' },
    { id: 'c', driver: 'ask.mjs', input: 'third', want: seen, before: 'differs' },
  ] };
  const j = await judge(p, edit(spy));
  assert.deepEqual(j.steps.filter((s) => s.phase === 'after').map((s) => s.outcome), ['agrees', 'differs', 'agrees']);
});

test('a plan that a constant could satisfy, or that shows no defect, is refused before anything runs', async () => {
  const of = (over: Partial<JudgePlan>) => planIssues({ ...plan, ...over }).map((i) => i.code);
  const [a, , , d] = plan.probes as [typeof plan.probes[0], unknown, unknown, typeof plan.probes[0]];
  assert.deepEqual([
    of({}), of({ probes: [] }), of({ probes: [a!, a!] }), of({ probes: [a!, plan.probes[1]!] }), of({ probes: [a!, { ...d!, input: a!.input }] }), of({ probes: [d!, { ...a!, before: 'any' }] }), of({ salt: 'short' }), of({ timeoutMs: 0 }), of({ timeoutMs: 60_001 }),
    of({ probes: [a!, { ...d!, driver: 'x' }] }), of({ probes: [a!, { ...d!, want: undefined as never }] }), of({ probes: Array.from({ length: 201 }, (_, i) => ({ ...a!, id: `${i}`, input: i, want: i })) }),
  ], [[], ['PROBE_COUNT', 'NOTHING_TO_REPAIR'], ['PROBE_REPEATED'], ['CONSTANT_ANSWER'], ['PROBE_REPEATED'], ['NOTHING_TO_REPAIR'], ['SALT_SHORT'], ['TIMEOUT_INVALID'], ['TIMEOUT_INVALID'], ['DRIVER_MISSING'], ['PROBE_NOT_DATA'], ['PROBE_COUNT']]);
  const j = await judge({ ...plan, probes: [a!, plan.probes[1]!] }, tenant.solution);
  assert.deepEqual([j.verdict, j.steps], ['plan_invalid', []]);
});

test('a change outside its paths, an unapproved one and an unchanged base are not judged as repaired', async () => {
  const out = await judge(plan, changeOf(tenant, { 'package.json': '{}' }));
  assert.deepEqual([out.verdict, codes(out), out.steps], ['scope_violation', ['PROTECTED_PATH'], []]);
  const refused = await judgeChange(plan, tenant.solution, { backend: processBackend, policy: { approvedSubjects: new Set(), probe: null, authorizer: null }, clock, nonce: nonces() });
  assert.deepEqual([refused.verdict, codes(refused), refused.steps], ['refused', ['UNTRUSTED_CODE_WITHOUT_SANDBOX'], []]);
  // Subjects of a trial are not subjects of the judge: another driver is other code.
  assert.notEqual(judgeSubject(plan, tenant.solution), judgeSubject({ ...plan, drivers: treeOf([['ask.mjs', 'x']]) }, tenant.solution));
  const wrongBase = await judge({ ...plan, probes: plan.probes.map((x) => (x.id === 'the owner' ? { ...x, before: 'differs' as const } : x)) }, tenant.solution);
  assert.deepEqual([wrongBase.verdict, wrongBase.issues.map((i) => i.path)], ['not_reproduced', ['before/the owner']]);
  const redBase = await judge({ ...plan, probes: plan.probes.map((x) => (x.id === 'another tenant' ? { ...x, before: 'agrees' as const } : x)) }, tenant.solution);
  assert.deepEqual([redBase.verdict, redBase.issues.map((i) => i.path)], ['baseline_broken', ['before/another tenant']]);
  // A base that crashes does not show the reported defect.
  const crash: JudgePlan = { ...plan, drivers: treeOf([['ask.mjs', "export default async (q, load) => { const { invoicesApp } = await load('src/routes/invoices.ts'); const r = invoicesApp(q.rows).request('GET', q.path, { tenant: q.tenant }); if (r.status === 200 && q.tenant === 't1') throw new Error('x'); return r; };"]]) };
  assert.deepEqual([(await judge(crash, tenant.solution)).verdict], ['not_reproduced']);
  await assert.rejects(judge(short, tenant.solution, { nonce: () => 'the same nonce every time' }), { code: 'NONCE_INVALID' });
  await assert.rejects(judge(short, tenant.solution, { nonce: (() => { let n = 0; return () => `short-${++n}`; })() }), { code: 'NONCE_INVALID' });
});

const noNamespaces = !namespacesPresent() && process.env['AXAL_REQUIRE_SANDBOX'] !== '1' ? 'namespaces are unavailable here' : false;
test('code that nobody reviewed is judged in a verified sandbox only', { skip: noNamespaces }, async () => {
  const backend = new NamespaceBackend({ clock });
  const probe = await probeIsolation(backend, clock);
  assert.ok(probe.verified, JSON.stringify(probe.checks.filter((c) => !c.held)));
  const policy: AdmissionPolicy = { approvedSubjects: new Set(), probe, authorizer: async () => ({ authorized: true, decision: digestOf('synthetic decision') }) };
  const at = (change: ChangeSet, over: Partial<AdmissionPolicy> = {}) => judgeChange(plan, change, { backend, policy: { ...policy, ...over }, clock, nonce: nonces() });
  const [good, bad, unasked] = [await at(tenant.solution), await at(edit(FORGER)), await at(tenant.solution, { authorizer: null })];
  assert.deepEqual([good.verdict, good.backend.isolation, bad.verdict, unasked.verdict, codes(unasked)], ['repaired', 'namespace', 'not_repaired', 'refused', ['NO_AUTHORIZER']]);
});

// The signed form.
const world = new World();
const commitOf = (tree: Tree): BaseCommit => {
  const files = [...tree].map(([path, text]) => ({ path, content: Buffer.from(text), executable: false }));
  return { files, commit: Buffer.from(`tree ${gitTreeId(files)}\nauthor Synthetic <synthetic@example.invalid> 1766577600 +0000\ncommitter Synthetic <synthetic@example.invalid> 1766577600 +0000\n\nsynthetic\n`) };
};
const CHALLENGE = 'chl_synthetic-challenge-0001';
const attested = (change: ChangeSet) => attestJudgement({ plan, base: commitOf(plan.base), change, challenge: CHALLENGE, project: PROJECT, taskId: TASK_ID, policyVersion: POLICY }, { backend: processBackend, policy: approved(plan, change), clock: world.clock, nonce: nonces(), signer: signerOf('tool:test-runner') });
const { receipt: good, patch } = await attested(tenant.solution);
const by = { engine: world.engine, authorId: 'agent:writer-1', taskId: TASK_ID };
const want = (over: Partial<JudgeExpectation> = {}): JudgeExpectation => ({ plan, patch, change: changeDigest(tenant.solution), policyVersion: POLICY, challenge: CHALLENGE, now: nowUtc(world.clock), isolation: ['none'], ...over });
/** What a trusted signer would have signed about this subject. */
const signed = (change: (s: JudgementSubject) => void, record: object = {}, who: 'tool:test-runner' | 'agent:writer-1' = 'tool:test-runner'): JudgementReceipt => {
  const subject = structuredClone(good.subject);
  change(subject);
  const { digest: _digest, schemaVersion: _version, ...body } = good.record;
  const sealed = seal<'OperationReceipt'>({ ...body, inputDigest: digestOf(subject), outputDigest: digestOf(subject.judgement), ...record } as never);
  return { subject, record: sealed, attestation: world.sign(who, 'receipt', sealed.digest) };
};

test('a signed judgement names the patch, the plan and every question, and gives no answer away', () => {
  assert.deepEqual(verifyJudgement(good, want(), by), []);
  const text = JSON.stringify(good);
  assert.ok(!text.includes('not_found') && !text.includes(plan.salt), 'no expected answer and no salt');
  assert.ok(!text.includes(digestOf(plan.probes[0]!.want)), 'no unsalted digest of an answer');
  assert.deepEqual([good.subject.judgement.judge, good.subject.judgement.plan], [JUDGE_DIGEST, judgePlanDigest(plan)]);
});

test('a failed judgement is signed too, and never passes', async () => {
  const { receipt } = await attested(edit(FORGER));
  assert.deepEqual([receipt.record.status, receipt.record.exitCode, receipt.record.error?.code], ['failed', null, 'STILL_WRONG']);
  const mine = await attested(edit(FORGER));
  assert.deepEqual(verifyJudgement(receipt, want({ change: changeDigest(edit(FORGER)), patch: mine.patch }), by), ['JUDGE_NOT_PASSED']);
});

test('a judgement that was changed, reused or cut short proves nothing', () => {
  const j = (f: (x: JudgementSubject['judgement']) => void) => signed((s) => f(s.judgement));
  const x = digestOf('x') as Sha256Digest;
  const cases: [string, JudgementReceipt, JudgeExpectation, JudgeRefusal[]][] = [
    ['another patch', signed((s) => { s.patchDigest = x; }), want(), ['JUDGE_OTHER_PATCH']],
    ['another change', good, want({ change: x }), ['JUDGE_OTHER_PATCH']],
    ['another tree', signed((s) => { s.candidateTree = '0'.repeat(40); }), want(), ['JUDGE_OTHER_PATCH']],
    ['weaker questions', good, want({ plan: { ...plan, probes: plan.probes.slice(0, 4) } }), ['JUDGE_OTHER_PLAN', 'JUDGE_INCOMPLETE']],
    ['a plan that judges nothing', good, want({ plan: { ...plan, probes: plan.probes.slice(3) } }), ['JUDGE_OTHER_PLAN', 'JUDGE_INCOMPLETE']],
    ['another judge', j((s) => { s.judge = x; }), want(), ['JUDGE_OTHER_JUDGE']],
    ['another policy', good, want({ policyVersion: 'other' }), ['JUDGE_OTHER_POLICY']],
    ['an earlier challenge', good, want({ challenge: 'chl_another' }), ['JUDGE_OTHER_CHALLENGE']],
    ['too old', good, want({ now: world.now(2 * 3_600_000) }), ['JUDGE_STALE']],
    ['from the future', good, want({ now: world.now(-60_000) }), ['JUDGE_STALE']],
    ['expired', signed((s) => { s.expiresAt = s.judgement.finishedAt; }), want(), ['JUDGE_STALE']],
    ['no sandbox', good, want({ isolation: ['namespace', 'external'] }), ['JUDGE_NOT_ISOLATED']],
    ['a sandbox that nobody tested', j((s) => { s.backend.isolation = 'namespace'; }), want({ isolation: ['namespace'] }), ['JUDGE_NOT_ISOLATED']],
    ['not admitted', j((s) => { s.admission = { admitted: false, code: 'NO_AUTHORIZER' }; }), want(), ['JUDGE_NOT_ISOLATED']],
    ['a question left out', j((s) => { s.steps.pop(); }), want(), ['JUDGE_INCOMPLETE']],
    ['a question asked twice', j((s) => { s.steps[9] = s.steps[8]!; }), want(), ['JUDGE_INCOMPLETE']],
    ['another inventory', j((s) => { s.inventory.pop(); }), want(), ['JUDGE_INCOMPLETE']],
    ['nothing ran', j((s) => { s.steps = []; }), want(), ['JUDGE_INCOMPLETE']],
    ['a process that was killed', j((s) => { s.steps[5]!.status = 'signalled'; }), want(), ['JUDGE_INCOMPLETE']],
    ['another exit code', j((s) => { s.steps[5]!.exitCode = 1; }), want(), ['JUDGE_INCOMPLETE']],
    ['no answer', j((s) => { s.steps[5]!.outcome = 'no_answer'; s.steps[5]!.answer = null; }), want(), ['JUDGE_INCOMPLETE', 'JUDGE_NOT_PASSED']],
    ['agreement with another answer', j((s) => { s.steps[5]!.answer = x; }), want(), ['JUDGE_NOT_PASSED']],
    ['a defect that was not shown', j((s) => { s.steps[0]!.outcome = 'agrees'; s.steps[0]!.answer = s.steps[5]!.answer; }), want(), ['JUDGE_NOT_PASSED']],
    ['a wrong answer', j((s) => { s.steps[5]!.outcome = 'differs'; s.steps[5]!.answer = x; }), want(), ['JUDGE_NOT_PASSED']],
    ['another verdict', j((s) => { s.verdict = 'not_repaired'; }), want(), ['JUDGE_NOT_PASSED']],
    ['open issues', j((s) => { s.issues = [{ code: 'X', message: 'x', path: '' }]; }), want(), ['JUDGE_NOT_PASSED']],
    ['a failed record', signed(() => {}, { status: 'failed', exitCode: null, error: { code: 'STOPPED', message: 'x', retryable: false } }), want(), ['JUDGE_NOT_PASSED']],
    ['an unknown field', signed((s) => { Object.assign(s, { note: 'x' }); }), want(), ['JUDGE_INVALID']],
    ['another subject', { ...good, subject: signed((s) => { s.challenge = 'other'; }).subject }, want(), ['JUDGE_FORGED']],
    ['another operation', signed(() => {}, { operation: 'trial.replay' }), want(), ['JUDGE_FORGED']],
    ['the signature of another record', { ...good, attestation: world.sign('tool:test-runner', 'receipt', x) }, want(), ['JUDGE_FORGED']],
    ['signed by the author', signed(() => {}, { actor: { type: 'agent', id: 'agent:writer-1', profile: null } }, 'agent:writer-1'), want(), ['JUDGE_SIGNER_NOT_ALLOWED']],
    ['no receipt', null as never, want(), ['JUDGE_INVALID']],
  ];
  for (const [name, evidence, expected, refusals] of cases) assert.deepEqual(verifyJudgement(evidence, expected, by), refusals, name);
  // The signature is good, but the signer has lost the test role, or belongs to the controller of the author.
  const seen = (id: string, over: object) => ({ ...by, engine: { project: PROJECT, signatureRefusal: () => null, directory: { project: PROJECT, get: (who: string) => { const p = world.engine.directory.get(who); return p && who === id ? { ...p, ...over } : p; } } } });
  assert.deepEqual(verifyJudgement(good, want(), seen('', {})), []);
  for (const over of [{ roles: ['read'] }, { active: false }, { controller: 'engineering' }]) assert.deepEqual(verifyJudgement(good, want(), seen('tool:test-runner', over)), ['JUDGE_SIGNER_NOT_ALLOWED'], JSON.stringify(over));
  assert.deepEqual(verifyJudgement(good, want(), { ...by, taskId: 'task_another00' }), ['JUDGE_FORGED']);
  assert.deepEqual(verifyJudgement(good, want(), { ...by, authorId: 'agent:nobody' }), ['JUDGE_SIGNER_NOT_ALLOWED']);
});

// The product's count line, as its CI step sees it (#26).
test('a counted run passes only with a clean exit, clean counts and exactly the planned tests', () => {
  const row = (over: object = {}) => ({ tests: 2, failed: 0, skipped: 0, todo: 0, skippedSuites: 0, todoSuites: 0, ...over });
  const line = (files: object): string => `${JSON.stringify(files)}\n`;
  const of = (report: string | null, exitCode: number | null = 0, signal: string | null = null, inventory: Record<string, number> = { a: 2 }) => countedRunIssues({ exitCode, signal, report }, inventory).map((i) => i.code).sort();
  const table: [string, string[], string[]][] = [
    ['clean', of(line({ a: row() })), []],
    ['a failure behind exit code 0', of(line({ a: row({ failed: 1 }) })), ['EXIT_CONTRADICTS_COUNT', 'TEST_FAILED']],
    ['the case of the issue', of(line({ a: row({ tests: 1, failed: 1 }) }), 0, null, { a: 1 }), ['EXIT_CONTRADICTS_COUNT', 'TEST_FAILED']],
    ['a clean count behind another exit code', of(line({ a: row() }), 1), ['EXIT_NOT_ZERO']],
    ['killed', of(line({ a: row() }), null, 'SIGKILL'), ['RUN_NOT_FINISHED']],
    ['no report', of(null), ['REPORT_MISSING']], ['empty', of('\n'), ['REPORT_MISSING']], ['cut short', of('{"a":{"tests":2'), ['REPORT_MALFORMED']], ['another format', of(line({ a: row({ failed: '0' }) })), ['REPORT_MALFORMED']],
    ['two lines', of(line({ a: row() }) + line({ a: row() })), ['REPORT_MALFORMED']], ['negative', of(line({ a: row({ failed: -1 }) })), ['REPORT_MALFORMED']],
    ['a name twice, the last one clean', of(`{"a":${JSON.stringify(row({ failed: 1 }))},"a":${JSON.stringify(row())}}\n`), ['REPORT_MALFORMED']],
    ['nothing ran', of(line({})), ['NO_TESTS']], ['no test in the file', of(line({ a: row({ tests: 0 }) })), ['INVENTORY_DIFFERS', 'NO_TESTS']],
    ['fewer tests', of(line({ a: row({ tests: 1 }) })), ['INVENTORY_DIFFERS']], ['more tests', of(line({ a: row({ tests: 3 }) })), ['INVENTORY_DIFFERS']],
    ['skipped', of(line({ a: row({ skipped: 1 }) })), ['TEST_SKIPPED']], ['a skipped suite', of(line({ a: row({ skippedSuites: 1 }) })), ['TEST_SKIPPED']], ['left as todo', of(line({ a: row({ todoSuites: 1 }) })), ['TEST_SKIPPED']],
    ['more skipped than there are', of(line({ a: row({ skipped: 3 }) })), ['COUNT_IMPOSSIBLE', 'TEST_SKIPPED']],
    ['a file nobody asked for', of(line({ a: row(), b: row() })), ['FILE_UNEXPECTED']], ['which failed', of(line({ a: row(), b: row({ failed: 1 }) })), ['EXIT_CONTRADICTS_COUNT', 'FILE_UNEXPECTED', 'TEST_FAILED']],
    ['the old reporter', of(line({ a: { tests: 2, failed: 0, skipped: 0, todo: 0 } })), ['SUITES_NOT_COUNTED']],
    ['no inventory', of(line({}), 0, null, {}), ['INVENTORY_INVALID']], ['an inventory of nothing', of(line({ a: row({ tests: 0 }) }), 0, null, { a: 0 }), ['INVENTORY_INVALID', 'NO_TESTS']],
  ];
  for (const [name, got, expected] of table) assert.deepEqual(got, expected, name);
});
