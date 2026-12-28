/**
 * Asks one engineering question about a pinned commit. Offline, read-only, without a model. See docs/operations/questions.md.
 *
 *   npm run ask -- example --dir <new folder>                          makes an invented product to try it with
 *   npm run ask -- forms                                               lists the questions with a fixed form
 *   echo "<question>" | npm run ask -- --config <file> [--json]        answers
 *   npm run ask -- replay <answer.json> --config <file>                asks again and compares the digest
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { AxalError, systemClock } from '#shared';
import { QUESTION_FORMS } from '../src/graph/index.ts';
import { ANSWER_VERSION, answerDigest, askStudio, createExample, FORMS, MAX_QUESTION, readConfig, renderAnswer, type QuestionAnswer } from '../src/operations/ask/index.ts';

const usage = (why: string): never => { throw new AxalError('USAGE', `${why}. Use: example --dir <folder> | forms | --config <file> [--json] with the question on standard input | replay <answer.json> --config <file>`); };
function saved(path: string): QuestionAnswer {
  let a: QuestionAnswer;
  try { a = JSON.parse(readFileSync(path, 'utf8')) as QuestionAnswer; if (a.schemaVersion !== ANSWER_VERSION || typeof a.question !== 'string' || answerDigest(a) !== a.digest) throw new Error('shape'); } catch { throw new AxalError('ANSWER_INVALID', 'the saved answer is missing, damaged or of another version'); }
  return a;
}
async function main(): Promise<number> {
  const { values: o, positionals: [command, file, ...more] } = parseArgs({ allowPositionals: true, options: { config: { type: 'string' }, dir: { type: 'string' }, json: { type: 'boolean', default: false } } });
  if (more.length || (file && command !== 'replay')) usage('too many words');
  if (command === 'example') { const path = await createExample(o.dir ?? usage('--dir is missing'), { clock: systemClock }); console.log(path); return 0; }
  if (command === 'forms') { for (const f of [...FORMS, ...QUESTION_FORMS]) console.log(f.example); console.log('Any other question is searched in the text that the reader may see.'); return 0; }
  if (command !== undefined && command !== 'replay') usage(`unknown command`);
  const config = readConfig(o.config ?? usage('--config is missing'));
  if (command === 'replay') {
    const before = saved(file ?? usage('the saved answer is missing')), again = await askStudio(before.question, config, { clock: systemClock });
    const same = again.digest === before.digest;
    console.log(JSON.stringify({ same, before: before.digest, now: again.digest, status: again.status, reasons: again.reasons }, null, 2));
    return same ? 0 : 4;
  }
  if (process.stdin.isTTY) usage('the question comes from standard input');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of process.stdin) { chunks.push(c as Buffer); size += (c as Buffer).length; if (size > MAX_QUESTION * 8) break; }
  const answer = await askStudio(Buffer.concat(chunks).toString('utf8'), config, { clock: systemClock });
  console.log(o.json ? JSON.stringify(answer, null, 2) : renderAnswer(answer));
  return answer.status === 'abstained' ? 3 : 0;
}
try { process.exitCode = await main(); } catch (error) {
  const code = String((error as { code?: unknown }).code ?? ''), mine = error instanceof AxalError && ['USAGE', 'CONFIG_INVALID', 'ANSWER_INVALID', 'TARGET_EXISTS'].includes(code);
  // Another message could hold a private path, so only its code is shown.
  console.error(mine ? `${code}: ${(error as Error).message}` : code.startsWith('ERR_PARSE_ARGS') ? 'USAGE: unknown option' : (error as Error).name === 'IntakeError' ? 'FOLDER_REFUSED: use a new folder of your own, outside every Git checkout' : `UNEXPECTED: the command failed${/^[A-Z_]+$/.test(code) ? ` (${code})` : ''}`);
  process.exitCode = 2;
}
