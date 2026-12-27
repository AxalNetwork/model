/**
 * Runs inside the sandbox beside the code under test. It asks one question and writes down the answer. It knows neither
 * the expected answer nor any other question, so code that takes it over can only give another answer.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [request, answer] = process.argv.slice(2);
const { nonce, driver, input } = JSON.parse(readFileSync(request, 'utf8'));
const load = (path) => import(pathToFileURL(join(process.cwd(), path)).href);
let said;
try {
  const ask = (await import(pathToFileURL(driver).href)).default;
  said = { outcome: 'returned', output: await ask(input, load) };
} catch { said = { outcome: 'threw', output: null }; }
writeFileSync(answer, JSON.stringify({ format: 'axal.answer/1', nonce, ...said }));
