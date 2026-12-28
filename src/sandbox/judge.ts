import { canonicalize, digestOf } from '#shared';
import { isSafePath } from '../../security/index.ts';
import { refuse } from './contract.ts';

/**
 * A judge that the code under test cannot reach. A test runs beside the code it tests, so hostile code can change what
 * the test sees. Here the guest gets questions only: call this export with these arguments, or run this small program with
 * this input. What the answer should be stays on the host, and so does the comparison. Code can still answer wrongly, not at all or twice. It cannot say "passed".
 */
/** `returns` is compared as canonical JSON. `throws` compares each field that is given. */
type Expected = { returns: unknown } | { throws: { name?: string; code?: string } };
export type ExportCase = { id: string; module: string; export: string; args: unknown[]; expect: Expected };
/** For code that takes more than JSON, such as a Worker or a page. The program turns the input into calls and the result into JSON. */
export type ProgramCase = { id: string; program: string; /** What the program loads. */ modules: string[]; input: unknown; expect: Expected };
export type JudgeCase = ExportCase | ProgramCase;
export type JudgeInventory = {
  schemaVersion: 'axal.judge/1';
  /** Random and secret. Without it, short answers could be guessed from the digest, which is public. */
  salt: string;
  /** Sources by name. Each default export is `(input, load) => answer`. The guest can read them, so they must not hold an answer. */
  programs?: Record<string, string>;
  cases: JudgeCase[];
};
/** One outcome for each case, in the order of the inventory. It never says what was expected or what was answered. */
export type Judgment = { schemaVersion: 'axal.judgment/1'; inventory: string; outcomes: { id: string; outcome: 'passed' | 'wrong' }[] };
export type JudgmentProblem = 'NOTHING_EXPECTED' | 'NOT_JUDGED' | 'NOT_PASSED';

export const JUDGE_COMMAND = 'node.judge';
const MODULE = /\.(?:js|mjs|cjs|ts|mts)$/, MARK = 'axal.judge-answers/1 ';
/** One argument of a program can hold 128 KiB. */
const MAX_QUESTIONS = 100_000;

/** Runs in the guest, in the same process as the code under test. Nothing depends on its honesty. */
const TOOLS = `const load = (path) => import(pathToFileURL('/work/' + path).href);
const plain = (v) => v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v) || (Array.isArray(v) ? Array.from(v).every(plain)
  : typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v)) && Object.values(v).every(plain));
const answer = async (id, call) => {
  let value;
  try { value = await call(); } catch (e) { return { id, kind: 'threw', name: String(e?.name), code: String(e?.code) }; }
  try { if (plain(value)) return { id, kind: 'returned', value }; } catch {} // a loop, for example: it was returned, not thrown
  return { id, kind: 'not_json' };
};`;
/** One program and one input in a thread of its own, so that nothing a module keeps reaches the next question. */
const PROGRAM = `import { pathToFileURL } from 'node:url';
import { parentPort, workerData as q } from 'node:worker_threads';
${TOOLS}
let lost = false; // a module that does not load is no error of the code in it
const find = (path) => load(path).catch((e) => { lost = true; throw e; });
import('data:text/javascript;base64,' + Buffer.from(q.source).toString('base64'))
  .then((m) => answer(q.id, () => m.default(q.input, find)), () => ({ id: q.id, kind: 'missing' }))
  .then((a) => { parentPort.postMessage(JSON.stringify(lost ? { id: q.id, kind: 'missing' } : a)); process.exit(0); });`;
const DRIVER = `import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
const { mark, programs, questions } = JSON.parse(process.argv[1]);
${TOOLS}
const run = (q) => new Promise((done) => {
  const missing = { id: q.id, kind: 'missing' };
  const worker = new Worker(${JSON.stringify(PROGRAM)}, { eval: true, workerData: { id: q.id, source: programs[q.program], input: q.input } });
  let said = missing;
  worker.on('message', (m) => { try { said = JSON.parse(m); } catch { said = missing; } });
  worker.on('error', () => { said = missing; });
  worker.on('exit', () => done(said));
});
const answers = [];
for (const q of questions) {
  if ('program' in q) { answers.push(await run(q)); continue; }
  let call;
  try { call = (await load(q.module))[q.export]; } catch {}
  answers.push(typeof call === 'function' ? await answer(q.id, () => call(...q.args)) : { id: q.id, kind: 'missing' });
}
let rest = Buffer.from('\\n' + mark + JSON.stringify(answers) + '\\n');
while (rest.length) {
  try { rest = rest.subarray(writeSync(1, rest)); }
  catch (e) { if (e.code !== 'EAGAIN') throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } // the reader is slower
}
process.exit(0);`;
export const JUDGE_DRIVER_DIGEST = digestOf(DRIVER);

export const inventoryDigest = (inventory: JudgeInventory): string => digestOf(inventory);
export const modulesOf = (inventory: JudgeInventory): string[] => [...new Set(inventory.cases.flatMap((c) => ('program' in c ? c.modules : c.module)))].sort();

const only = (value: object, keys: readonly string[]): boolean => Object.keys(value).every((k) => keys.includes(k));
const isText = (value: unknown, max = 200): boolean => typeof value === 'string' && value.trim() !== '' && value.length <= max;
const isModule = (path: unknown): boolean => typeof path === 'string' && isSafePath(path) && MODULE.test(path);
const arePrograms = (programs: Record<string, string>, cases: readonly JudgeCase[]): boolean =>
  Object.entries(programs).every(([name, source]) => isText(name) && isText(source, MAX_QUESTIONS) && cases.some((c) => 'program' in c && c.program === name));
function isCase(c: JudgeCase, programs: Record<string, string>): boolean {
  if (!isText(c.id)) return false;
  if ('program' in c) {
    if (!only(c, ['id', 'program', 'modules', 'input', 'expect']) || !Object.hasOwn(programs, c.program) || c.input === undefined || !Array.isArray(c.modules) || !c.modules.length || !c.modules.every(isModule)) return false;
  } else if (!only(c, ['id', 'module', 'export', 'args', 'expect']) || !isText(c.export) || !isModule(c.module) || !Array.isArray(c.args)) return false;
  if ('returns' in c.expect) return only(c.expect, ['returns']);
  const { name, code } = c.expect.throws;
  return only(c.expect, ['throws']) && only(c.expect.throws, ['name', 'code']) && (name !== undefined || code !== undefined) && [name, code].every((x) => x === undefined || isText(x));
}
/** One constant, or an error every time, must not be able to pass every question about one export or one program. */
function asksEnough(cases: readonly JudgeCase[]): boolean {
  const by = new Map<string, { asked: string[]; expected: Set<string> }>();
  for (const c of cases) {
    const key = canonicalize('program' in c ? [c.program] : [c.module, c.export]), group = by.get(key) ?? { asked: [], expected: new Set<string>() };
    group.asked.push(canonicalize('program' in c ? c.input : c.args));
    group.expected.add(canonicalize(c.expect));
    by.set(key, group);
  }
  return [...by.values()].every((g) => g.expected.size > 1 && new Set(g.asked).size === g.asked.length);
}
/** Refuses an inventory that could not judge anything. It is written by a person or by the host, never by the author of the change. */
export function checkInventory(inventory: JudgeInventory): JudgeInventory {
  let good = false;
  try {
    const { schemaVersion, salt, cases, programs = {} } = inventory;
    canonicalize(inventory);
    good = only(inventory, ['schemaVersion', 'salt', 'programs', 'cases']) && schemaVersion === 'axal.judge/1' && typeof salt === 'string' && salt.length >= 32 && cases.length > 0 && cases.length <= 200 && arePrograms(programs, cases) && cases.every((c) => isCase(c, programs)) && new Set(cases.map((c) => c.id)).size === cases.length && asksEnough(cases);
  } catch { /* not good */ }
  return good ? inventory : refuse('SPEC_INVALID', 'the inventory of the judge is not valid');
}

/** The program and its arguments. The guest learns the questions and nothing about the answers. */
export function judgeLine(inventory: JudgeInventory, nonce: string): string[] {
  // Programs get numbers as well, because a name could say what is expected.
  const names = Object.keys(inventory.programs ?? {});
  const questions = inventory.cases.map((c, i) => ('program' in c ? { id: i, program: names.indexOf(c.program), input: c.input } : { id: i, module: c.module, export: c.export, args: c.args }));
  const asked = JSON.stringify({ mark: `${MARK}${nonce} `, programs: names.map((n) => inventory.programs![n]), questions });
  if (Buffer.byteLength(asked) > MAX_QUESTIONS) refuse('SPEC_INVALID', 'the questions of the judge are too long');
  return ['/toolchain/bin/node', '--input-type=module', '--disable-warning=ExperimentalWarning', '-e', DRIVER, asked];
}

type Answer = { id: number; kind: string; value?: unknown; name?: unknown; code?: unknown };
function isRight({ expect }: JudgeCase, a: Answer): boolean {
  if ('returns' in expect) { try { return a.kind === 'returned' && canonicalize(a.value) === canonicalize(expect.returns); } catch { return false; } }
  return a.kind === 'threw' && (expect.throws.name === undefined || a.name === expect.throws.name) && (expect.throws.code === undefined || a.code === expect.throws.code);
}
/**
 * Compares the answers with the inventory. Null unless this run gave exactly one answer to each question, in order. A
 * program that ends early, answers twice or repeats the answers of another run is not judged at all.
 */
export function judgeAnswers(stdout: Buffer, inventory: JudgeInventory, nonce: string): Judgment | null {
  const lines = stdout.toString('utf8').split('\n').filter((l) => l.includes(MARK));
  const [line] = lines;
  if (lines.length !== 1 || !line?.startsWith(`${MARK}${nonce} `)) return null;
  let answers: Answer[];
  try { answers = JSON.parse(line.slice(MARK.length + nonce.length + 1)) as Answer[]; } catch { return null; }
  if (!Array.isArray(answers) || answers.length !== inventory.cases.length || !answers.every((a, i) => a?.id === i)) return null;
  return { schemaVersion: 'axal.judgment/1', inventory: inventoryDigest(inventory), outcomes: inventory.cases.map((c, i) => ({ id: c.id, outcome: isRight(c, answers[i]!) ? 'passed' : 'wrong' })) };
}

/** Whether a judgment is complete: exactly these cases of exactly this inventory. */
export function isJudgment(value: unknown, wanted: { inventory: string; cases: readonly string[] }): value is Judgment {
  const j = value as Partial<Judgment> | null | undefined;
  return j?.schemaVersion === 'axal.judgment/1' && j.inventory === wanted.inventory && Array.isArray(j.outcomes) && j.outcomes.length === wanted.cases.length && j.outcomes.every((o, i) => o?.id === wanted.cases[i] && (o.outcome === 'passed' || o.outcome === 'wrong'));
}
/** Why a judgment does not show that every wanted case passed, or null. The wanted cases never come from the receipt. */
export function judgmentProblem(value: unknown, wanted: { inventory: string; cases: readonly string[] }): JudgmentProblem | null {
  if (!wanted.cases.length) return 'NOTHING_EXPECTED';
  if (!isJudgment(value, wanted)) return 'NOT_JUDGED';
  return value.outcomes.every((o) => o.outcome === 'passed') ? null : 'NOT_PASSED';
}
