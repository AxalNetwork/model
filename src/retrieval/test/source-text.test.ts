import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judge } from '../index.ts';
import { isCode, sourceText } from '../source-text.ts';

const verdict = (claim: string, quote: string) => judge(claim, quote).verdict;
const yes = (claim: string, quote: string) => assert.equal(verdict(claim, quote), 'supported', `${claim} << ${quote}`);
const no = (claim: string, quote: string, reason?: string) => { const r = judge(claim, quote); assert.notEqual(r.verdict, 'supported', `${claim} << ${quote}`); if (reason) assert.equal(r.reason, reason, quote); };

/** The table of #132: one sentence in every form in which source text can hold it. */
const FORMS: ((s: string) => string)[] = [
  (s) => `${s}.`, (s) => `${s};`, (s) => `${s} ;`, (s) => `// ${s}.`, (s) => `// ${s};`, (s) => `//${s}`, (s) => `/// ${s}.`, (s) => `/** ${s}. */`, (s) => `/* ${s}; */`, (s) => ` * ${s}.`, (s) => `# ${s}.`, (s) => `-- ${s}.`, (s) => `<!-- ${s}. -->`,
  (s) => `/**\n * ${s}.\n * @see deals\n */\nexport function readStatus(deal: Deal) {`, (s) => `const status = read(deal); // ${s}.`, (s) => `status = read(deal)  # ${s}.`, (s) => `// ${s.replace(' of', '\n// of')}.`, (s) => `  retries: 5,\n  // ${s}.\n  timeoutMs: 500,`, (s) => `the loader\n * ${s}.\n */`,
];
test('a sentence means the same in prose and in every kind of comment', () => {
  for (const f of FORMS) {
    yes('Only a sponsor of the deal may read its status', f('Only a sponsor of the deal may read its status'));
    no('Only an investor of the deal may read its status', f('Only a sponsor of the deal may read its status'));
    no('A sponsor of the deal may read its status', f('Only a sponsor of the deal may read its status'));
    no('The founder approves the release of the deal', f('The sponsor approves the release of the deal'));
    no('Logs of the vault are kept for 30 hours', f('Logs of the vault are kept for 30 days'));
    no('Logs of the vault are kept for 30 days', f('Logs of the vault are kept for 30 days in staging'));
    no('Logs of the vault are kept', f('Logs of the vault are not kept'));
    no('The keeper of the vault exports the logs', f('The keeper of the vault exports the logs unless the board objects'));
  }
});
test('many roles and none of them listed anywhere: the wrong one is refused behind a semicolon too', () => {
  for (const [a, b] of [['welder', 'glazier'], ['north desk', 'south desk'], ['Osprane', 'Tarvo'], ['relay', 'mirror']]) for (const end of ['.', ';', '']) { yes(`Only the ${a} signs large old deals`, `Only the ${a} signs large old deals${end}`); no(`Only the ${b} signs large old deals`, `Only the ${a} signs large old deals${end}`); }
  no('Investors sign large deals quickly', 'Sponsors sign large deals quickly;');
});
test('prose that mentions a function, a formula or brackets is still prose', () => {
  no('An investor calls retry() after the sponsor confirms', 'A sponsor calls retry() after the investor confirms.');
  no('Where x = 5 an investor of the deal may read it', 'Where x = 5 a sponsor of the deal may read it.');
  yes('A sponsor calls retry() after the investor confirms', '// A sponsor calls retry() after the investor confirms.');
});
test('code that runs is read as before', () => {
  yes('Evidence retention is 14 days', 'EVIDENCE_RETENTION_DAYS = 14'); yes('The timeout is 500 ms', 'timeoutMs: 500'); yes('The timeout is 500 ms', 'const timeoutMs = 500;');
  yes('maxRetries is 5', 'export const maxRetries = 5; // see the runbook'); yes('KEEP logs for 30 days', 'const KEEP = 30; // days for which logs are kept');
  yes('The mode is strict', "const mode = 'strict';"); yes('The function is exportRows', 'export function exportRows(rows: Row[]) {');
  no('The timeout is 900 ms', 'const timeoutMs = 500;');
});
test('a comment beside a value cannot lose its limit or swap who it is about', () => {
  no('Investors may read the deal for 30 days', 'const DAYS = 30; // days for which sponsors may read the deal');
  no('Logs are kept for 30 days', 'const KEEP = 30; // days for which logs are kept, only in the vault', 'condition_or_qualifier_dropped');
  no('The sponsor pays the investor 30 days later', 'const LATER = 30; // days later the investor pays the sponsor');
});
test('a comment beside a value has to hold every word of the claim', () => {
  no('Customer logs are kept for 30 days', 'const KEEP = 30; // days for which logs are kept');
  yes('Investors remind sponsors about the open deal report within 30 days', 'const WAIT = 30; // investors remind sponsors about the open deal report within these days');
  no('Sponsors remind investors about the open deal report within 30 days', 'const WAIT = 30; // investors remind sponsors about the open deal report within these days');
  no('Investors remind sponsors about the open deal report draft within 30 days', 'const WAIT = 30; // investors remind sponsors about the open deal report within these days');
  no('Logs are kept by sponsors for 30 days', 'const KEEP = 30; // days for which logs are kept');
});
test('a message, a disabled line and a name do not show what a program does', () => {
  no('Only a sponsor of the deal may read its status', "throw new Error('Only a sponsor of the deal may read its status');", 'only_in_a_message');
  no('The timeout is 500 ms', '// const timeoutMs = 500;', 'only_in_disabled_code'); no('The timeout is 500 ms', ' * timeoutMs = 500;\n */', 'only_in_disabled_code');
  no('Sponsors may read the deal', 'export function sponsorsMayReadDeal(user: User) {', 'only_in_a_name');
  // The same words quoted as they stand are a quotation and not an inference.
  yes("throw new Error('Only a sponsor of the deal may read its status');", "throw new Error('Only a sponsor of the deal may read its status');");
});
test('a switch that is off does not support a claim that it is on', () => {
  for (const [q, on] of [['batchExporterEnabled: false', false], ['batchExporterEnabled: true', true], ['const enableBatchExporter = false;', false], ['disableBatchExporter: true', false], ['disableBatchExporter: false', true]] as const) {
    assert.equal(verdict('The batch exporter is enabled', q), on ? 'supported' : 'contradicted', q);
    assert.equal(verdict('The batch exporter is disabled', q), on ? 'contradicted' : 'supported', q);
  }
});
test('what is code and what is language', () => {
  for (const t of ['const a = 1;', 'break;', 'retries();', 'timeoutMs: 500', 'export default async function run() {', 'if (a) {', 'return x.y;', '#define MAX 5', 'CREATE TABLE IF NOT EXISTS deal(id INTEGER);', "say('Only the sponsor of a deal may read it');"]) assert.equal(isCode(t), true, t);
  for (const t of ['Only a sponsor may read it;', '// Only a sponsor may read it', '# Deals', 'See https://example.org/a//b for the rules.', 'The limit(s) of a deal are fixed.', '']) assert.equal(isCode(t), false, t);
  assert.equal(sourceText('See https://example.org/a//b for the rules.').statements, 'See https://example.org/a//b for the rules.');
});
test('long and hostile text does not make it slow', () => {
  const from = performance.now();
  for (const t of ['/*'.repeat(20_000), '//'.repeat(20_000), "'".repeat(40_000), 'a '.repeat(20_000), '* '.repeat(20_000), `${'"\\'.repeat(10_000)}`]) sourceText(t);
  assert.ok(performance.now() - from < 3000);
});
