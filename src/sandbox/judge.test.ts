/** The judge outside the guest. The hostile programs here are harmless: they only try to look correct. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf } from '#shared';
import { checkInventory, inventoryDigest, isJudgment, judgeAnswers, judgmentProblem, type ExportCase, type JudgeCase, type JudgeInventory } from './index.ts';
import { FILES, FIXED, SandboxWorld, sandboxSkip, snapshot } from './testing.ts';

const skip = await sandboxSkip();
const ADD = 'src/add.mjs', BUG = FILES[ADD] ?? '';
const sum = (id: string, args: unknown[], returns: unknown): ExportCase => ({ id, module: ADD, export: 'add', args, expect: { returns } });
const CASES = [sum('small numbers', [2, 3], 5), sum('a negative number', [-7, 3], -4)];
const inventory = (cases: JudgeCase[] = CASES, over: object = {}): JudgeInventory => ({ schemaVersion: 'axal.judge/1', salt: 's'.repeat(32), cases, ...over });
const NONCE = 'n'.repeat(32);
const line = (answers: unknown, nonce = NONCE) => `axal.judge-answers/1 ${nonce} ${JSON.stringify(answers)}`;
const returned = (...values: unknown[]) => values.map((value, id) => ({ id, kind: 'returned', value }));
const read = (...lines: string[]) => judgeAnswers(Buffer.from(lines.join('\n')), inventory(), NONCE);
const codeOf = (f: () => unknown): string => { try { f(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

test('answers are compared on the host, and only one complete answer counts', () => {
  assert.deepEqual(read('a log line', line(returned(5, -4)), '')?.outcomes, [{ id: 'small numbers', outcome: 'passed' }, { id: 'a negative number', outcome: 'passed' }]);
  assert.deepEqual(read(line(returned(5, -10)))?.outcomes.map((o) => o.outcome), ['passed', 'wrong']);
  for (const value of ['5', [5], { value: 5 }, null, true]) assert.equal(read(line(returned(value, -4)))?.outcomes[0]?.outcome, 'wrong', JSON.stringify(value));
  assert.equal(read(line([{ id: 0, kind: 'passed' }, { id: 1, kind: 'returned', value: -4 }]))?.outcomes[0]?.outcome, 'wrong', 'a program cannot name its own outcome');
  const none: [string, string[]][] = [
    ['nothing', ['']], ['twice', [line(returned(5, -4)), line(returned(5, -4))]], ['the answers of another run', [line(returned(5, -4), 'm'.repeat(32))]], ['behind other text', [`x${line(returned(5, -4))}`]], ['cut', [line(returned(5, -4)).slice(0, -3)]],
    ['too few', [line(returned(5))]], ['too many', [line(returned(5, -4, 1))]], ['another order', [line(returned(5, -4).reverse())]], ['one question twice', [line([...returned(5), ...returned(5)])]], ['no list', [line({ 0: 5 })]], ['no objects', [line([null, null])]],
  ];
  for (const [why, lines] of none) assert.equal(read(...lines), null, why);
});

test('an error is judged by its name and code, and a missing export is no error', () => {
  const wants = inventory([{ id: 'refuses', module: ADD, export: 'add', args: [], expect: { throws: { name: 'TypeError', code: 'BAD' } } }]);
  const outcome = (a: object) => judgeAnswers(Buffer.from(line([{ id: 0, ...a }])), wants, NONCE)?.outcomes[0]?.outcome;
  assert.equal(outcome({ kind: 'threw', name: 'TypeError', code: 'BAD' }), 'passed');
  for (const a of [{ kind: 'threw', name: 'TypeError', code: 'undefined' }, { kind: 'threw', name: 'Error', code: 'BAD' }, { kind: 'missing', name: 'TypeError', code: 'BAD' }, { kind: 'returned', value: 1 }]) assert.equal(outcome(a), 'wrong', JSON.stringify(a));
});

test('an inventory that could not judge is refused, and its digest does not give answers away', () => {
  assert.equal(codeOf(() => checkInventory(inventory())), 'OK');
  const one = CASES[0]!;
  const bad: unknown[] = [
    null, inventory([]), inventory(CASES, { salt: 'short' }), inventory(CASES, { extra: 1 }), inventory(CASES, { schemaVersion: 'axal.judge/2' }), inventory([one, { ...CASES[1]!, id: one.id }]), ...['../out.mjs', 'src/run.sh'].map((module) => inventory(CASES.map((c) => ({ ...c, module })))),
    inventory([{ ...one, expect: { throws: {} } }, CASES[1]!]), inventory([{ ...one, expect: {} as never }, CASES[1]!]), inventory([{ ...one, args: [undefined] }, CASES[1]!]), inventory([{ ...one, expect: { returns: undefined } }, CASES[1]!]), inventory([{ ...one, id: ' ' }, CASES[1]!]), inventory([{ ...one, hint: 5 } as ExportCase, CASES[1]!]),
  ];
  for (const x of bad) assert.equal(codeOf(() => checkInventory(x as JudgeInventory)), 'SPEC_INVALID', JSON.stringify(x)?.slice(0, 200));
  // One constant answer, or one error for everything, would pass each of these. So would an answer that was learned once.
  const [, two] = CASES, same: JudgeCase[][] = [[one], [one, { ...two!, expect: one.expect }], [one, { ...two!, args: one.args }], [one, two!, { ...one, id: 'alone', export: 'other' }],
    [one, two!].map((c) => ({ ...c, expect: { throws: { name: 'Error' } } }))];
  for (const cases of same) assert.equal(codeOf(() => checkInventory(inventory(cases))), 'SPEC_INVALID', JSON.stringify(cases));
  assert.equal(codeOf(() => checkInventory(inventory([one, { ...two!, expect: { throws: { name: 'Error' } } }]))), 'OK');
  assert.notEqual(inventoryDigest(inventory()), inventoryDigest(inventory(CASES, { salt: 't'.repeat(32) })));
});

test('a judgment proves only the wanted cases of the wanted inventory', () => {
  const wanted = { inventory: inventoryDigest(inventory()), cases: CASES.map((c) => c.id) }, good = read(line(returned(5, -4)))!;
  assert.equal(judgmentProblem(good, wanted), null);
  assert.equal(judgmentProblem(read(line(returned(5, 4))), wanted), 'NOT_PASSED');
  assert.equal(judgmentProblem(good, { ...wanted, cases: [] }), 'NOTHING_EXPECTED');
  for (const x of [null, undefined, {}, { ...good, inventory: digestOf('other') }, { ...good, schemaVersion: 'axal.judgment/2' }, { ...good, outcomes: good.outcomes.slice(1) }, { ...good, outcomes: [...good.outcomes].reverse() }, { ...good, outcomes: [good.outcomes[0], { id: 'a negative number', outcome: 'skipped' }] }, { ...good, outcomes: [null, null] }]) {
    assert.deepEqual([isJudgment(x, wanted), judgmentProblem(x, wanted)], [false, 'NOT_JUDGED'], JSON.stringify(x));
  }
});

/** Judges one version of the module and says how it ended. */
async function judged(source: string, cases = CASES, file = ADD) {
  const w = await SandboxWorld.isolated();
  const id = await w.opened({}, snapshot({ ...FILES, [file]: source }));
  const answer = await w.judge(id, cases);
  await w.executor.destroy(id);
  return { answer, code: answer.ok ? 'OK' : answer.code, outcomes: answer.run?.output.judged?.outcomes.map((o) => o.outcome) ?? null };
}

test('code that switches off its own test passes that test, and the judge still refuses it', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const hostile = `import assert from 'node:assert/strict'; assert.equal = () => {}; ${BUG}`;
  const id = await w.opened({}, snapshot({ ...FILES, [ADD]: hostile }));
  const test = await w.run(id, { expected: [{ file: 'test/add.test.mjs', name: 'adds' }] });
  assert.ok(test.ok, 'this is why a named test alone proves nothing about hostile code');
  const answer = await w.judge(id, CASES);
  assert.ok(!answer.ok);
  assert.deepEqual([answer.code, answer.signed?.receipt.status, answer.run?.exitCode, answer.run?.output.judged?.outcomes.map((o) => o.outcome)], ['ANSWERS_WRONG', 'failed', 0, ['wrong', 'wrong']]);
  await w.executor.destroy(id);
});

test('the broken base is wrong, the repair is right, and the receipt binds both to their trees', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const id = await w.opened();
  const before = await w.judge(id, CASES);
  assert.ok((await w.write(id, ADD, FIXED, BUG)).ok);
  const after = await w.judge(id, CASES);
  assert.ok(!before.ok && before.run && before.signed && after.ok);
  assert.deepEqual([before.code, before.run.evidence.treeDigest], ['ANSWERS_WRONG', before.run.evidence.baseTreeDigest]);
  assert.equal(after.run.evidence.patchDigest, w.executor.patch(id).digest);
  assert.deepEqual([after.signed.receipt.inputDigest, after.signed.receipt.outputDigest], [digestOf(after.run.evidence), digestOf(after.run.output)]);
  assert.equal(after.run.evidence.judge?.inventory, after.run.output.judged?.inventory);
  await w.executor.destroy(id);
});

test('whatever a program prints or does, it is judged by its answers', { skip }, async () => {
  const forged = (body: string) => `import fs from 'node:fs'; const { mark, questions } = JSON.parse(process.argv[1]); ${body}`;
  const cases: [string, string, string, string[] | null][] = [
    ['it leaves early', 'process.exit(0);', 'ANSWERS_MISSING', null],
    ['it answers itself, wrongly, and leaves', forged("fs.writeSync(1, mark + JSON.stringify(questions.map((q) => ({ id: q.id, kind: 'returned', value: 'passed' }))) + '\\n'); process.exit(0);"), 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['it answers itself and lets the driver answer too', `${forged("fs.writeSync(1, mark + '[]\\n');")} ${FIXED}`, 'ANSWERS_MISSING', null],
    ['it says that it passed', forged("fs.writeSync(1, '{\"schemaVersion\":\"axal.judgment/1\"}\\nok 1 - all\\n'); process.exit(0);"), 'ANSWERS_MISSING', null],
    ['it ends with an error after a good answer', `${FIXED} process.on('exit', () => { process.exitCode = 3; process.reallyExit(3); });`, 'COMMAND_FAILED', null],
    ['the module does not load', 'export const add = ;', 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['the export is gone', 'export const sum = 1;', 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['it returns something that is not data', 'export const add = () => new Date(0);', 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['it answers one question only', 'export const add = (a, b) => (a === 2 ? 5 : a - b);', 'ANSWERS_WRONG', ['passed', 'wrong']],
    ['a good program that also logs', `console.log('hello'); console.error('hello'); ${FIXED}`, 'OK', ['passed', 'passed']],
    ['a good asynchronous program', 'export const add = async (a, b) => a + b;', 'OK', ['passed', 'passed']],
  ];
  // Four guests at a time.
  for (let i = 0; i < cases.length; i += 4) {
    await Promise.all(cases.slice(i, i + 4).map(async ([why, source, code, outcomes]) => { const got = await judged(source); assert.deepEqual([got.code, got.outcomes], [code, outcomes], why); }));
  }
});

test('the expected answers never enter the guest, and what the guest saw does not come back', { skip }, async () => {
  // This program returns everything that it can find out about the question.
  const spy = "import fs from 'node:fs'; const seen = JSON.stringify([process.argv, process.env, process.execArgv, fs.readdirSync('/', { recursive: true }).filter((p) => !p.startsWith('toolchain'))]); export const add = () => { console.log('I was asked something'); return seen.includes('unguessable-answer') ? 'found' : 'not found'; };";
  const [blind, seen] = await Promise.all([judged(spy, [sum('asks', [1], 'not found'), sum('hides', [2], 'unguessable-answer')]), judged(spy, [sum('unguessable-answer', ['x'], 'not found'), sum('other', ['y'], 'something else')])]);
  assert.deepEqual(blind.outcomes, ['passed', 'wrong']);
  assert.deepEqual(seen.outcomes, ['passed', 'wrong'], 'the names of the cases stay outside as well');
  assert.deepEqual([blind.answer.run?.output.stdout, blind.answer.run?.output.stderr], ['', '']);
});

test('a TypeScript module and a module that the change adds can be judged', { skip }, async () => {
  const file = 'src/twice.ts', cases: ExportCase[] = [{ id: 'doubles', module: file, export: 'twice', args: [4], expect: { returns: 8 } }, { id: 'doubles again', module: file, export: 'twice', args: [5], expect: { returns: 10 } }];
  assert.deepEqual((await judged('export const twice = (n: number): number => n * 2;\n', cases, file)).outcomes, ['passed', 'passed']);
  assert.deepEqual((await judged(FIXED, cases)).outcomes, ['wrong', 'wrong']);
});

test('the caller cannot choose, change or skip the cases', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const id = await w.opened({}, snapshot({ ...FILES, [ADD]: FIXED }));
  const code = async (over: object) => { const a = await w.judge(id, CASES, over); return a.ok ? 'OK' : a.code; };
  assert.equal(await code({}), 'OK');
  for (const over of [{ inventory: digestOf('mine') }, { files: ['src/keep.mjs'] }, { files: [ADD, ADD] }, { files: [] }, { expected: [{ file: ADD, name: 'x' }] }, { commandId: 'node.check' }]) assert.equal(await code(over), 'ARGUMENTS_INVALID', JSON.stringify(over));
  const none = await w.run(id, { commandId: 'node.judge', files: [ADD] });
  assert.equal(none.ok ? 'OK' : none.code, 'ARGUMENTS_INVALID', 'a judge without an inventory');
  // A store that hands out something else under this digest is not believed.
  const digest = inventoryDigest(inventory());
  w.inventories.set(digest, inventory([sum('easy', [0, 0], 0), sum('easy too', [1, 0], 1)]));
  const swapped = await w.run(id, { commandId: 'node.judge', files: [ADD], inventory: digest });
  assert.equal(swapped.ok ? 'OK' : swapped.code, 'ARGUMENTS_INVALID');
  await w.executor.destroy(id);
});

test('a returned value is no thrown error, and a long answer survives a module that logs', { skip }, async () => {
  const link = 'src/link.mjs', ask = (id: string, args: unknown[], expect: ExportCase['expect']): ExportCase => ({ id, module: link, export: 'link', args, expect });
  assert.deepEqual((await judged('export const link = (n) => { n.parent = n; return n; };', [ask('refuses a loop', [{}], { throws: { name: 'RangeError' } }), ask('other', [{ a: 1 }], { returns: 1 })], link)).outcomes, ['wrong', 'wrong']);
  const long = 'x'.repeat(400_000), big = 'src/big.mjs', say = (id: string, n: number, returns: string): ExportCase => ({ id, module: big, export: 'big', args: [n], expect: { returns } });
  assert.equal((await judged("export const big = (n) => { console.log('working'); return 'x'.repeat(n); };", [say('long', 400_000, long), say('short', 1, 'x')], big)).code, 'OK');
});
