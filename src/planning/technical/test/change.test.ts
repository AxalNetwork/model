import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { digestOf, openDatabase } from '#shared';
import { explainFailure, type CausalAnswer, type FailedRun, type Observation } from '../../../diagnosis/index.ts';
import { replaySchema } from '../../../graph/index.ts';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { changeBrief, dropSample, dropSql, renderChangeBrief, type ChangeBrief } from '../index.ts';
import { CASES, clock, MIGRATION, readChange, RULE, SERVICE, TREE } from './changes.ts';

const bench = new Workbench();
after(() => bench.remove());
const code = (name: string) => (error: unknown): boolean => (error as { code?: string }).code === name;
const FIRST = 'cloudflare-worker/sql/migrations/001_notes.sql';
const verdicts = (brief: ChangeBrief): Record<string, string> => Object.fromEntries(brief.compatibility.map((one) => [`${one.worker}/${one.schema}`, one.verdict]));

test('the order of release follows from how old and new fit together', async () => {
  const seen: Record<string, unknown[]> = {};
  for (const name of CASES) { const { brief } = await readChange(bench, name); seen[name] = [brief.rollout.order, brief.rollout.evidence, brief.rollout.steps.map((step) => step.id).join(' ')]; }
  assert.deepEqual(seen, {
    'drop-with-reader': ['blocked', 'shown', 'repair'], 'missing-client': ['blocked', 'shown', 'repair'], 'late-guard': ['blocked', 'shown', 'repair'], 'ui-only-guard': ['blocked', 'shown', 'repair'],
    // Nothing breaks either way, so what takes something away comes last.
    'drop-unused': ['worker-first', 'shown', 'worker migration'],
    additive: ['migration-first', 'shown', 'migration worker'], 'additive-used': ['migration-first', 'shown', 'migration worker'], 'new-table': ['migration-first', 'shown', 'migration worker'],
    'drop-after-reader': ['worker-first', 'unknown', 'settle worker migration'],
    rename: ['in-steps', 'shown', 'expand switch contract'], unsupported: ['not-known', 'unknown', 'read'],
  });
});

test('SQLite agrees: a combination breaks exactly when a statement of that Worker fails on that schema', async () => {
  const files = (tree: Tree, folder: string): string[] => Object.keys(tree).filter((path) => path.startsWith(folder)).sort().map((path) => tree[path]!);
  const schema = (tree: Tree) => { const db = openDatabase(':memory:', { clock }); for (const file of files(tree, 'cloudflare-worker/sql/migrations/')) for (const sql of file.split(';\n').filter((text) => text.trim())) db.run(sql); return db; };
  const statements = (tree: Tree): string[] => files(tree, 'cloudflare-worker/src/').flatMap((text) => [...text.matchAll(/prepare\((["'])(.*?)\1\)/g)].map((match) => match[2]!));
  let checked = 0;
  for (const name of CASES) {
    const { before, tree, brief } = await readChange(bench, name);
    for (const [worker, code_] of [['old', before], ['new', tree]] as const) for (const [side, files_] of [['old', before], ['new', tree]] as const) {
      const db = schema(files_);
      const refused = statements(code_).filter((sql) => { try { db.all(`EXPLAIN ${sql}`, Array.from(sql.matchAll(/\?/g), () => 1)); return false; } catch (error) { assert.match(String(error), /no such|no column/); return true; } });
      checked += statements(code_).length;
      const verdict = verdicts(brief)[`${worker}/${side}`];
      if (verdict === 'not-known') assert.equal(name, 'unsupported'); else assert.equal(verdict === 'breaks', refused.length > 0, `${name}: the ${worker} Worker on the ${side} schema: ${refused.join()}`);
    }
  }
  assert.ok(checked > 200);
});

test('a table that only the new schema has is needed by the new Worker, which the schema report alone does not say', async () => {
  const { impact, brief } = await readChange(bench, 'new-table');
  assert.equal(impact.combinations.find((one) => one.worker === 'candidate' && one.schema === 'base')!.verdict, 'fits');
  assert.equal(verdicts(brief)['new/old'], 'breaks');
  assert.ok(brief.risks.some((risk) => risk.evidence === 'shown' && /needs a table that only the migration makes/.test(risk.text)));
});

test('the rollback says that the Worker going back leaves the schema, what is lost, and when nobody knows', async () => {
  const of = async (name: string | Tree) => (await readChange(bench, name)).brief.rollback;
  const [drop, additive, rename, unsupported] = [await of('drop-after-reader'), await of('additive'), await of('rename'), await of('unsupported')];
  for (const one of [drop, additive, rename, unsupported]) { assert.equal(one.workerUndoesSchema, false); assert.match(one.afterMigration.text, /does not undo the migration/); }
  assert.deepEqual([drop, additive, rename, unsupported].map((one) => [one.afterMigration.verdict, one.afterMigration.evidence]), [['breaks', 'shown'], ['fits', 'shown'], ['breaks', 'shown'], ['not-known', 'unknown']]);
  assert.deepEqual([drop, additive, rename].map((one) => one.schema.map((item) => item.undo)), [['data-is-lost'], ['can-stay'], ['rename-back']]);
  assert.match(drop.schema[0]!.text, /Whether there is one is not known/);
  // Beside SQL that nobody could read, no change has a way back that is known.
  const both = await of({ [MIGRATION]: 'ALTER TABLE notes ADD COLUMN color TEXT;\nCREATE TABLE note_copy AS SELECT * FROM notes;\n' });
  assert.deepEqual([...new Set(both.schema.map((item) => `${item.undo} ${item.evidence}`))], ['not-known unknown']);
});

test('an edited migration weakens what is said about the new schema', async () => {
  const { brief } = await readChange(bench, { [FIRST]: TREE[FIRST]!.replace('label TEXT', 'label TEXT, color TEXT') });
  const now = brief.compatibility.find((one) => one.worker === 'old' && one.schema === 'new')!;
  assert.deepEqual([now.verdict, now.evidence, brief.rollout.evidence], ['fits', 'possible', 'possible']);
  assert.ok(brief.risks.some((risk) => risk.basis === 'gap' && risk.evidence === 'unknown' && /^modified-migration/.test(risk.text)));
});

test('the tests to run first name the request, a guard that rests on the change comes first, and none may be skipped', async () => {
  const { brief } = await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes RENAME COLUMN owner_user_id TO holder_user_id;\n' });
  assert.deepEqual([brief.tests.scope, brief.tests.maySkip], ['full-suite', false]);
  assert.deepEqual(brief.tests.first.slice(0, 3).map((one) => one.path.split('/').at(-1)), ['close.fixture.ts', 'label.fixture.ts', 'pin.fixture.ts']);
  assert.match(brief.tests.first[0]!.why[0]!, /names POST .* and names the refusal not_the_owner\. A guard of that request rests on the change/);
  const guard = brief.risks.find((risk) => risk.basis === 'guard')!;
  assert.equal(guard.evidence, 'shown');
  assert.match(guard.text, /was not run/);
  // Another test names its request and a refusal as well, and sorts before it. No guard there rests on the change.
  const BOARDS = 'cloudflare-worker/src/routes/boards.ts';
  const before = { ...TREE, [BOARDS]: TREE[BOARDS]!.replace('  await requireAuth(c);', "  const user = await requireAuth(c);\n  if (user.role !== 'admin') return c.json({ code: 'admin_only' }, 403);"), 'cloudflare-worker/test/a.fixture.ts': TREE['cloudflare-worker/test/boards.fixture.ts']!.replace('answer.status, 200', "(await answer.json()).code, 'admin_only'") };
  const mixed = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes RENAME COLUMN owner_user_id TO holder_user_id;\nALTER TABLE boards DROP COLUMN archived_at;\n' }, {}, before)).brief.tests.first;
  assert.deepEqual(mixed.slice(0, 4).map((one) => one.path.split('/').at(-1)), ['close.fixture.ts', 'label.fixture.ts', 'pin.fixture.ts', 'a.fixture.ts']);
  const board = (await readChange(bench, 'ui-only-guard')).brief;
  assert.deepEqual(board.tests.write.map((text) => text.split(' on ')[0]), ['Send POST /api/boards/:board/archive']);
  assert.equal(board.risks.some((risk) => risk.basis === 'guard'), false, 'no guard is said to rest on a write');
});

test('a statement that runs and gives something else is a possible risk, never a shown one', async () => {
  const before = { ...TREE, [SERVICE]: TREE[SERVICE]!.replace('SELECT id, owner_user_id FROM notes', 'SELECT * FROM notes').replace('export async function closeNote', 'export const codeOf = async (env: Env, id: string): Promise<string | undefined> => (await noteById(env, id) as { legacy_code?: string } | null)?.legacy_code;\nexport async function closeNote') };
  const { impact, brief } = await readChange(bench, 'drop-unused', {}, before);
  assert.ok(impact.counts.probable > 0 && impact.counts.definite === 0);
  assert.deepEqual([verdicts(brief)['old/new'], brief.compatibility.find((one) => one.worker === 'old' && one.schema === 'new')!.evidence], ['at-risk', 'possible']);
  assert.deepEqual([...new Set(brief.risks.filter((risk) => risk.basis === 'schema').map((risk) => risk.evidence))], ['possible']);
  assert.ok(brief.dependencies.parts.filter((one) => one.kind !== 'table').every((one) => one.evidence !== 'shown'));
});

test('each risk and part says how it is known, and what stays open is counted', async () => {
  for (const name of CASES) {
    const { brief, chains, impact } = await readChange(bench, name);
    assert.deepEqual([brief.chains.walks, brief.chains.complete, brief.chains.unresolved], [chains.counts.walks, chains.counts.complete, chains.counts.unresolved]);
    assert.ok([...brief.risks, ...brief.dependencies.parts].every((one) => ['shown', 'possible', 'unknown'].includes(one.evidence)));
    for (const [cls, evidence] of [['definite', 'shown'], ['probable', 'possible'], ['unknown', 'unknown'], ['unsupported', 'unknown']] as const) if (impact.counts[cls]) assert.ok(brief.risks.some((risk) => risk.basis === 'schema' && risk.evidence === evidence), `${name} ${cls}`);
    const text = renderChangeBrief(brief);
    assert.doesNotMatch(text, /\bis safe\b|vulnerab|guarante|undefined|\[object/i);
    assert.match(text, /The full suite is always required/);
  }
  const { brief } = await readChange(bench, 'late-guard');
  assert.deepEqual([...new Set(brief.dependencies.parts.filter((one) => one.kind === 'guard').map((one) => one.evidence))], ['possible'], 'a late check is no shown guard');
  assert.ok(brief.risks.some((risk) => risk.basis === 'reach' && risk.text === 'The guard stage is not settled in 1 of 1 walk.' && risk.evidence === 'unknown'));
});

// --- the cause of an incident ----------------------------------------------------
const seen = (id: string, fact: object, commit: string | null, run: { id: number; attempt: number } | null = { id: 70, attempt: 1 }): Observation => ({ id, at: '2026-12-01T09:30:00.000Z', commit, run, ...fact }) as Observation;
const explain = (commit: string, more: Observation[]): CausalAnswer => {
  const failed: FailedRun = { repository: 'fixture/repo', commit, base: 'b'.repeat(40), runId: 70, attempt: 1, failedAt: '2026-12-01T09:20:00.000Z' };
  return explainFailure({ failed, asOf: '2026-12-01T10:00:00.000Z', observations: [seen('job', { kind: 'job', state: 'ran' }, commit), seen('disk', { kind: 'checkout', sha: commit }, commit), seen('line', { kind: 'symptom', code: 'ts-error', subject: 'x.ts' }, commit), ...more] });
};
const proof = (commit: string): Observation[] => [seen('base', { kind: 'same-check', on: 'base', result: 'passed' }, 'b'.repeat(40), { id: 60, attempt: 1 }), seen('tree', { kind: 'compared', part: 'source', result: 'changed' }, commit), seen('lock', { kind: 'compared', part: 'dependencies', result: 'same' }, commit)];

test('a cause is shown only when the diagnosis supports it, and then with what speaks against the others', async () => {
  const { impact, chains } = await readChange(bench, 'rename');
  const commit = impact.candidate.commit;
  const near = seen('deploy', { kind: 'event', what: 'deployment', name: 'elsewhere', reaches: 'unknown' }, null);
  near.at = '2026-12-01T09:10:00.000Z';
  const open = changeBrief({ impact, chains, causal: explain(commit, [near]) });
  assert.ok(open.causes.length > 1 && open.causes.every((one) => one.evidence !== 'shown'));
  assert.equal(open.causes.find((one) => one.cause === 'near-in-time')!.evidence, 'possible');
  assert.ok(open.unknowns.some((text) => /^The cause is open\. Read /.test(text)));

  // The other deployment was taken back, and the check still failed.
  const causal = explain(commit, [...proof(commit), near, seen('undone', { kind: 'without', part: 'deployment', result: 'failed-same' }, commit, { id: 90, attempt: 1 })]);
  assert.equal(causal.cause, 'source-defect', JSON.stringify(causal.alternatives));
  const told = changeBrief({ impact, chains, causal });
  const shown = told.causes.filter((one) => one.evidence === 'shown');
  assert.deepEqual(shown.map((one) => one.cause), ['source-defect']);
  assert.deepEqual(shown[0]!.for, causal.alternatives[0]!.for);
  assert.ok(shown[0]!.instead.some((one) => one.status === 'ruled-out' && one.against.length > 0));
  // The commit is the cause. That this statement of it is, nobody has shown.
  assert.deepEqual(told.risks.filter((risk) => risk.basis === 'incident').map((risk) => risk.evidence), ['possible']);
  assert.match(renderChangeBrief(told), /does not show that one caused the other/);
  assert.equal(changeBrief({ impact, chains }).risks.some((risk) => risk.basis === 'incident'), false);
  // An answer that says `supported` for one cause and is open as a whole shows nothing.
  const { digest: _, ...rest } = causal;
  const undecided = { ...rest, verdict: 'open' as const };
  assert.ok(changeBrief({ impact, chains, causal: { ...undecided, digest: digestOf(undecided) } }).causes.every((one) => one.evidence !== 'shown'));
});

test('evidence of another commit or a changed record is refused, and the same evidence gives the same brief', async () => {
  const { impact, chains } = await readChange(bench, 'rename');
  const other = await readChange(bench, 'additive');
  assert.throws(() => changeBrief({ impact, chains: other.chains }), code('BRIEF_COMMIT_MISMATCH'));
  const { digest: _, ...rest } = impact;
  const redone = { ...rest, sequence: [] };
  assert.throws(() => changeBrief({ impact: { ...redone, digest: digestOf(redone) }, chains }), code('BRIEF_COMMIT_MISMATCH'), 'another report about the same commits');
  assert.throws(() => changeBrief({ impact: { ...impact, gaps: [] , sequence: [] }, chains }), code('BRIEF_INPUT_INVALID'));
  assert.throws(() => changeBrief({ impact, chains: { ...chains, quiet: ['x'] } }), code('CHANGE_CHAINS_INVALID'));
  assert.throws(() => changeBrief({ impact, chains, causal: explain('c'.repeat(40), []) }), code('BRIEF_COMMIT_MISMATCH'));
  assert.throws(() => changeBrief({ impact, chains, causal: { ...explain(impact.candidate.commit, []), verdict: 'supported' } }), code('BRIEF_INPUT_INVALID'));
  assert.equal(changeBrief({ impact, chains }).digest, changeBrief({ impact, chains }).digest);
});

test('the sample of drops is the same each time and takes only what SQLite lets go', () => {
  const sql = 'CREATE TABLE a (id INTEGER PRIMARY KEY, code TEXT UNIQUE, seen TEXT, more TEXT, note TEXT);\nCREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id), a_code TEXT REFERENCES a(code), day TEXT, free TEXT);\nCREATE INDEX b_day ON b (day);\nCREATE VIEW v AS SELECT note FROM a;\nCREATE TABLE tiny (id INTEGER PRIMARY KEY, x TEXT);\n';
  const { schema } = replaySchema(RULE, [{ path: FIRST, text: sql }]);
  const drops = dropSample(schema, 10);
  assert.deepEqual(drops.map((one) => one.table).sort(), ['a', 'b'], 'one column of each table');
  assert.ok(['seen', 'more'].includes(drops.find((one) => one.table === 'a')!.column));
  assert.equal(drops.find((one) => one.table === 'b')!.column, 'free');
  assert.deepEqual(dropSample(schema, 1), drops.slice(0, 1));
  const db = openDatabase(':memory:', { clock });
  for (const text of (sql + dropSql(drops)).split(';\n').filter(Boolean)) db.run(text);
  assert.throws(() => dropSample(schema, 0), code('INVALID_INPUT'));
});
