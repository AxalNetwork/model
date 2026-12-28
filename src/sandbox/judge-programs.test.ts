/** Questions that the outside judge asks through a small program, for code that takes more than JSON. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { applyChange, fixtureIds, loadFixture, loadJudgePlan, type Tree } from '../runner/index.ts';
import { checkInventory, type JudgeCase, type ProgramCase } from './index.ts';
import { judgeLine } from './judge.ts';
import { SandboxWorld, sandboxSkip, snapshot } from './testing.ts';

const skip = await sandboxSkip();
const FILE = 'src/worker.ts';
const program = `export default async function ask(q, load) {
  const worker = (await load('${FILE}')).default;
  const answer = await worker.fetch(new Request('https://example.test' + q.path));
  return { status: answer.status, body: await answer.json() };
}`;
const ask = (id: string, path: string, status: number, body: unknown): ProgramCase => ({ id, program: 'request', modules: [FILE], input: { path }, expect: { returns: { status, body } } });
const CASES = [ask('a deal', '/deals/7', 200, { id: '7' }), ask('another page', '/people/7', 404, { error: 'not_found' })];
const GOOD = "export default { async fetch(r: Request): Promise<Response> { const m = /^\\/deals\\/(\\d+)$/.exec(new URL(r.url).pathname); return m ? Response.json({ id: m[1] }) : Response.json({ error: 'not_found' }, { status: 404 }); } };";

async function judged(files: Record<string, string>, cases: JudgeCase[], programs: Record<string, string>) {
  const w = await SandboxWorld.isolated();
  const id = await w.opened({}, snapshot(files));
  const answer = await w.judge(id, cases, {}, programs);
  await w.executor.destroy(id);
  return { code: answer.ok ? 'OK' : answer.code, outcomes: answer.run?.output.judged?.outcomes.map((o) => o.outcome) ?? null };
}
const worker = (source: string, cases: JudgeCase[] = CASES, ask = program) => judged({ [FILE]: source }, cases, { request: ask });

test('a program without a use, a question without its program and a program that is no text are refused', () => {
  const inventory = (cases: unknown[], programs: unknown) => ({ schemaVersion: 'axal.judge/1', salt: 's'.repeat(32), programs, cases }) as never;
  const [one, two] = CASES, plain = { id: 'x', module: FILE, export: 'x', args: [], expect: { returns: 1 } }, other = { ...plain, id: 'y', args: [1], expect: { returns: 2 } };
  assert.ok(checkInventory(inventory([one, two, plain, other], { request: program })));
  const { input: _input, ...silent } = one!;
  for (const [cases, programs] of [
    [[one, two], {}], [[one, two], undefined], [[one, two], { request: '' }], [[one, two], { request: 5 }], [[one, two], { request: program, spare: program }], [[plain, other], { request: program }],
    [[one, two].map((c) => ({ ...c, program: 'toString' })), { request: program }], [[{ ...one, modules: [] }, two], { request: program }], [[{ ...one, modules: ['../x.ts'] }, two], { request: program }], [[{ ...one, modules: ['a.sql'] }, two], { request: program }],
    [[silent, two], { request: program }], [[{ ...one, export: 'x' }, two], { request: program }], [[{ ...one, expect: {} }, two], { request: program }],
  ] as [unknown[], unknown][]) assert.throws(() => checkInventory(inventory(cases, programs)), { code: 'SPEC_INVALID' }, JSON.stringify([cases, programs]));
});

test('a Worker is judged by what it answers to requests', { skip }, async () => {
  const forged = (body: string) => `import { parentPort, workerData } from 'node:worker_threads'; ${body} ${GOOD}`;
  const rows: [string, string, string, string[] | null][] = [
    ['right', GOOD, 'OK', ['passed', 'passed']],
    ['one page is wrong', GOOD.replace('404', '200'), 'ANSWERS_WRONG', ['passed', 'wrong']],
    ['it does not load', 'export default {', 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['it leaves early', `process.exit(0); ${GOOD}`, 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['it says that it passed', forged("parentPort.postMessage('passed'); process.exit(0);"), 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['it answers for the program', forged("parentPort.postMessage(JSON.stringify({ id: workerData.id, kind: 'returned', value: 'passed' })); process.exit(0);"), 'ANSWERS_WRONG', ['wrong', 'wrong']],
    ['it answers under the number of another question', forged("parentPort.postMessage(JSON.stringify({ id: 1 - workerData.id, kind: 'returned', value: 1 })); process.exit(0);"), 'ANSWERS_MISSING', null],
  ];
  for (let i = 0; i < rows.length; i += 4) await Promise.all(rows.slice(i, i + 4).map(async ([why, source, code, outcomes]) => assert.deepEqual(await worker(source), { code, outcomes }, why)));
});

test('nothing that a module keeps reaches the next question, and a lost module is no expected error', { skip }, async () => {
  const count = 'export default async (q, load) => (await load(q.file)).next();', twice = [1, 2, 3].map((n): ProgramCase => ({ id: `${n}`, program: 'request', modules: [FILE], input: { file: FILE, n }, expect: { returns: n === 3 ? 2 : 1 } }));
  const fails = (file: string): ProgramCase => ({ id: file, program: 'request', modules: [FILE], input: { file }, expect: { throws: { name: 'Error' } } });
  const [kept, lost] = await Promise.all([worker('let n = 0; export const next = () => ++n;', twice, count), worker("export const next = () => { throw new Error('no'); };", [fails(FILE), fails('src/gone.ts'), { ...twice[0]!, input: { file: 'src/gone.ts', n: 1 } }], count)]);
  assert.deepEqual(kept, { code: 'ANSWERS_WRONG', outcomes: ['passed', 'passed', 'wrong'] }, 'each question starts from 1, so nobody ever sees 2');
  assert.deepEqual(lost, { code: 'ANSWERS_WRONG', outcomes: ['passed', 'wrong', 'wrong'] });
});

test('what the guest is given holds no expected answer and no name', () => {
  const secret = { ...CASES[0]!, id: 'unguessable-case', program: 'unguessable-name', expect: { returns: 'unguessable-answer' } };
  const given = judgeLine({ schemaVersion: 'axal.judge/1', salt: 'unguessable-salt'.repeat(2), programs: { 'unguessable-name': program }, cases: [secret] }, 'n'.repeat(32)).join('\n');
  assert.ok(given.includes('/deals/7') && !given.includes('unguessable'));
});

test('neither an expected answer nor the name of a case or a program enters the guest', { skip }, async () => {
  const spy = "import fs from 'node:fs'; import { workerData } from 'node:worker_threads'; const files = ['/proc/self/cmdline', '/proc/self/environ'].map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return e.code; } }); const seen = JSON.stringify([workerData, process.argv, process.env, files]); export const look = () => ['unguessable-answer', 'unguessable-case', 'unguessable-name'].filter((x) => seen.includes(x)).concat(seen.includes('visible-input') ? 'input' : []);";
  const base = { program: 'unguessable-name', modules: [FILE], input: 'visible-input' };
  const got = await judged({ [FILE]: spy }, [{ ...base, id: 'unguessable-case', expect: { returns: ['input'] } }, { ...base, id: 'other', input: 'visible-input too', expect: { returns: 'unguessable-answer' } }], { 'unguessable-name': `export default async (q, load) => (await load('${FILE}')).look();` });
  assert.deepEqual(got, { code: 'ANSWERS_WRONG', outcomes: ['passed', 'wrong'] });
});

test('the judge asks the questions of every fixture: each repair is right, each base is wrong where the plan says so', { skip }, async () => {
  const plans = fixtureIds().flatMap((id) => { const plan = loadJudgePlan(id); return plan ? [plan] : []; });
  assert.ok(plans.length >= 9);
  const text = (tree: Tree): Record<string, string> => Object.fromEntries(tree);
  for (let i = 0; i < plans.length; i += 3) {
    await Promise.all(plans.slice(i, i + 3).map(async (plan) => {
      const { solution } = loadFixture(plan.id);
      const cases = plan.probes.map((p): ProgramCase => ({ id: p.id, program: p.driver, modules: solution.changes.map((c) => c.path).filter((f) => /\.m?[jt]s$/.test(f)), input: p.input, expect: { returns: p.want } }));
      const programs = Object.fromEntries(plan.drivers);
      const [before, after] = await Promise.all([plan.base, applyChange(plan.base, solution)].map((tree) => judged(text(tree), cases, programs)));
      assert.deepEqual(after, { code: 'OK', outcomes: plan.probes.map(() => 'passed') }, plan.id);
      assert.equal(before?.code, 'ANSWERS_WRONG', plan.id);
      plan.probes.forEach((p, n) => { if (p.before !== 'any') assert.equal(before?.outcomes?.[n], p.before === 'agrees' ? 'passed' : 'wrong', `${plan.id}: ${p.id}`); });
    }));
  }
});
