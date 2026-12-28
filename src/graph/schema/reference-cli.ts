/**
 * node src/graph/schema/reference-cli.ts cases FILE.json [--detail]
 * node src/graph/schema/reference-cli.ts pinned SHA --git-dir DIR [--detail]
 *
 * Counts how often the replay and the statement check say what SQLite says. The files run in a database in memory.
 * `pinned` reads one commit of a local mirror and fetches nothing. `--detail` prints each disagreement with its text, so
 * its output for a private source stays on this machine.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { AxalError, canonicalize } from '#shared';
import { buildManifest, ReadOnlyGit, STUDIOOS_POLICY } from '../../mirror/index.ts';
import { HOLE } from '../extract/sql.ts';
import { consumersOf, Sources } from './consumers.ts';
import { STUDIOOS_DATABASES } from './databases.ts';
import { readCases, runCases } from './reference-cases.ts';
import { compareSchema, compareStatement, countOutcomes, openReference, sqliteVersion, type Outcome } from './reference.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'git-dir': { type: 'string' }, detail: { type: 'boolean' } } });
const [command = '', target = ''] = positionals;
const out: Record<string, unknown> = { sqlite: sqliteVersion() };
const detail = (name: string, list: readonly Outcome[]): void => { if (values.detail) for (const one of list) if (one.verdict !== 'agree') console.log(`${name} ${one.verdict} ${one.kind}: ${one.detail}`); };

if (command === 'cases') {
  const result = runCases(readCases(readFileSync(target, 'utf8')));
  for (const part of ['files', 'facts', 'statements'] as const) { detail(part, result[part]); out[part] = countOutcomes(result[part]); }
} else if (command === 'pinned') {
  if (!values['git-dir']) throw new AxalError('INVALID_INPUT', '--git-dir is required');
  const git = new ReadOnlyGit({ gitDir: values['git-dir'] });
  const { manifest } = await buildManifest({ git, policy: STUDIOOS_POLICY, commit: git.commit(target), previous: null });
  const sources = new Sources(manifest, git);
  out.commit = manifest.commit;
  for (const rule of STUDIOOS_DATABASES) {
    const files = manifest.entries.map((entry) => entry.path).filter((path) => (path.startsWith(`${rule.migrations}/`) && path.endsWith('.sql')) || path === rule.baseline?.path);
    const code = manifest.entries.filter((entry) => entry.role !== 'test' && entry.exclusion === null && rule.bindings.some((binding) => entry.path.startsWith(binding.sources))).map((entry) => entry.path);
    await sources.load([...files, ...code]);
    const texts = files.flatMap((path) => { const text = sources.text(path); return text === null ? [] : [{ path, text }]; });
    const [db, strict] = [openReference(), openReference(false)];
    const { schema, facts, files: applied } = compareSchema(rule, texts, db);
    compareSchema(rule, texts, strict);
    const all = code.flatMap((path) => consumersOf(sources, path, rule, STUDIOOS_DATABASES, new Map()));
    // A text with a part that is put together at run time cannot be prepared.
    const whole = all.filter((one) => !one.text.includes(HOLE) && !/\{\w+\}/.test(one.text));
    const statements = whole.map((one) => { const outcome = compareStatement(one.text, schema, db, strict); return { ...outcome, detail: `${one.path}: ${outcome.detail}` }; });
    detail('files', applied); detail('facts', facts); detail('statements', statements);
    out[rule.database] = { files: countOutcomes(applied), facts: countOutcomes(facts), statementsFound: all.length, statementsPutTogether: all.length - whole.length, statements: countOutcomes(statements) };
    db.close(); strict.close();
  }
} else throw new AxalError('INVALID_INPUT', 'cases FILE or pinned SHA');
console.log(JSON.stringify(JSON.parse(canonicalize(out)), null, 2));
