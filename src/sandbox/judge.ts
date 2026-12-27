import { canonicalize, digestOf } from '#shared';
import { isSafePath } from '../../security/index.ts';
import { refuse } from './contract.ts';

/**
 * A judge that the code under test cannot reach. A test runs beside the code it tests, so hostile code can change what
 * the test sees. Here the guest gets questions only: call this export with these arguments. What the answer should be
 * stays on the host, and so does the comparison. Code can still answer wrongly, not at all or twice. It cannot say "passed".
 */
export type JudgeCase = {
  id: string; module: string; export: string; args: unknown[];
  /** `returns` is compared as canonical JSON. `throws` compares each field that is given. */
  expect: { returns: unknown } | { throws: { name?: string; code?: string } };
};
export type JudgeInventory = {
  schemaVersion: 'axal.judge/1';
  /** Random and secret. Without it, short answers could be guessed from the digest, which is public. */
  salt: string;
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
const DRIVER = `import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { mark, questions } = JSON.parse(process.argv[1]);
const plain = (v) => v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v) || (Array.isArray(v) ? Array.from(v).every(plain)
  : typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v)) && Object.values(v).every(plain));
const answers = [];
for (const q of questions) {
  let call;
  try { call = (await import(pathToFileURL('/work/' + q.module).href))[q.export]; } catch {}
  if (typeof call !== 'function') { answers.push({ id: q.id, kind: 'missing' }); continue; }
  try { const value = await call(...q.args); answers.push(plain(value) ? { id: q.id, kind: 'returned', value } : { id: q.id, kind: 'not_json' }); }
  catch (e) { answers.push({ id: q.id, kind: 'threw', name: String(e?.name), code: String(e?.code) }); }
}
let rest = Buffer.from('\\n' + mark + JSON.stringify(answers) + '\\n');
while (rest.length) rest = rest.subarray(writeSync(1, rest));
process.exit(0);`;
export const JUDGE_DRIVER_DIGEST = digestOf(DRIVER);

export const inventoryDigest = (inventory: JudgeInventory): string => digestOf(inventory);
export const modulesOf = (inventory: JudgeInventory): string[] => [...new Set(inventory.cases.map((c) => c.module))].sort();

const only = (value: object, keys: readonly string[]): boolean => Object.keys(value).every((k) => keys.includes(k));
const isText = (value: unknown, max = 200): boolean => typeof value === 'string' && value.trim() !== '' && value.length <= max;
function isCase(c: JudgeCase): boolean {
  if (!only(c, ['id', 'module', 'export', 'args', 'expect']) || !isText(c.id) || !isText(c.export) || !isSafePath(c.module) || !MODULE.test(c.module) || !Array.isArray(c.args)) return false;
  if ('returns' in c.expect) return only(c.expect, ['returns']);
  const { name, code } = c.expect.throws;
  return only(c.expect, ['throws']) && only(c.expect.throws, ['name', 'code']) && (name !== undefined || code !== undefined) && [name, code].every((x) => x === undefined || isText(x));
}
/** Refuses an inventory that could not judge anything. It is written by a person or by the host, never by the author of the change. */
export function checkInventory(inventory: JudgeInventory): JudgeInventory {
  let good = false;
  try {
    const { schemaVersion, salt, cases } = inventory;
    canonicalize(inventory);
    good = only(inventory, ['schemaVersion', 'salt', 'cases']) && schemaVersion === 'axal.judge/1' && typeof salt === 'string' && salt.length >= 32 && cases.length > 0 && cases.length <= 200 && cases.every(isCase) && new Set(cases.map((c) => c.id)).size === cases.length;
  } catch { /* not good */ }
  return good ? inventory : refuse('SPEC_INVALID', 'the inventory of the judge is not valid');
}

/** The program and its arguments. The guest learns the questions and nothing about the answers. */
export function judgeLine(inventory: JudgeInventory, nonce: string): string[] {
  const asked = JSON.stringify({ mark: `${MARK}${nonce} `, questions: inventory.cases.map(({ id: _id, expect: _expect, ...q }, i) => ({ id: i, ...q })) });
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
