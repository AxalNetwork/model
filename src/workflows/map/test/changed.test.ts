import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { digestOf, type Clock } from '#shared';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { clock, MIGRATION, readChange, RULE, SERVICE, TREE } from '../../../planning/technical/test/changes.ts';
import { assertChangeChains, CHANGE_STAGES, changeChains, type ChangeChains, type ChangeStage, type ChangeWalk } from '../index.ts';

const bench = new Workbench();
after(() => bench.remove());
const code = (name: string) => (error: unknown): boolean => (error as { code?: string }).code === name;
const states = (walk: ChangeWalk): string[] => walk.stages.map((stage) => `${stage.stage} ${stage.state}`);
const why = (walk: ChangeWalk, stage: ChangeStage): string[] => walk.stages.find((one) => one.stage === stage)!.because.map((one) => `${one.code}: ${one.detail}`);
const swap = (path: string, from: string, to: string, tree: Tree = TREE): Tree => { const text = tree[path]!.replace(from, to); assert.notEqual(text, tree[path], `${path} has ${from}`); return { [path]: text }; };
const DROPS = 'ALTER TABLE notes DROP COLUMN closed_at;\nALTER TABLE notes DROP COLUMN pinned_at;\nALTER TABLE notes DROP COLUMN label;\n';
const RENAME = { [MIGRATION]: 'ALTER TABLE notes RENAME COLUMN owner_user_id TO holder_user_id;\n' };

test('a dropped column is followed from the statement to the page and its test, each link at its own bytes', async () => {
  const { chains, tree } = await readChange(bench, 'drop-with-reader');
  assert.equal(chains.walks.length, 1);
  const [walk] = chains.walks as [ChangeWalk];
  assert.deepEqual([walk.complete, walk.class, walk.worker, chains.counts.complete, chains.counts.unresolved, chains.counts.completeRequests], [true, 'definite', 'candidate', 1, 0, 1]);
  assert.deepEqual(states(walk), CHANGE_STAGES.map((stage) => `${stage} shown`));
  const request = chains.requests.find((one) => one.id === walk.request)!;
  assert.equal(`${request.method} ${request.path}`, 'POST /api/notes/:note/close');
  const cited = (id: string): string => { const { ref } = [...walk.hops, ...request.hops].find((hop) => hop.id === id)!; return Buffer.from(tree[ref.path]!).subarray(ref.startByte, ref.endByte).toString(); };
  assert.equal(walk.hops[0]!.ref.path, MIGRATION);
  assert.equal(cited('statement'), 'closed_at');
  assert.deepEqual(request.hops.filter((hop) => ['client', 'action', 'page', 'test'].includes(hop.stage)).map((hop) => [hop.stage, hop.symbol]), [
    ['client', 'frontend/src/lib/api.js#api.closeNote'], ['action', 'frontend/src/pages/NotePage.jsx#NotePage.close'], ['page', 'frontend/src/pages/NotePage.jsx#NotePage'], ['test', 'cloudflare-worker/test/close.fixture.ts'], ['test', 'cloudflare-worker/test/label.fixture.ts'], ['test', 'cloudflare-worker/test/pin.fixture.ts'],
  ]);
  assert.ok(request.hops.some((hop) => hop.stage === 'guard' && /not_the_owner/.test(hop.text)));
  // Every link follows from one that stands before it.
  for (const list of [walk.hops, request.hops]) { const seen = new Set<string>(['route']); for (const hop of list) { assert.ok(hop.from === null || seen.has(hop.from), `${hop.id} from ${hop.from}`); seen.add(hop.id); assert.equal(hop.ref.commit, chains.candidate); assert.ok(hop.ref.endByte > hop.ref.startByte && hop.ref.endByte <= Buffer.byteLength(tree[hop.ref.path]!), hop.id); } }
});

test('a missing client, a check that only the page makes and a late check leave the walk open, each with its reason', async () => {
  const missing = (await readChange(bench, 'missing-client')).chains;
  assert.deepEqual([missing.counts.complete, missing.counts.unresolved], [0, 1]);
  assert.deepEqual(why(missing.walks[0]!, 'client'), ['no-client: no caller in the frontend was found']);
  assert.deepEqual(why(missing.walks[0]!, 'page'), ['earlier-stage: a stage before it is open']);
  assert.ok(!missing.counts.reasons.some((one) => one.code === 'earlier-stage'), 'what follows from an open stage is no reason of its own');

  const browser = (await readChange(bench, 'ui-only-guard')).chains;
  assert.equal(browser.walks[0]!.complete, false);
  assert.ok(why(browser.walks[0]!, 'guard').includes('guard-open: no refusal was found that compares a role, a person, a project or a sponsor'));
  assert.ok(browser.requests[0]!.hops.every((hop) => hop.stage !== 'guard' || hop.ref.path.startsWith('cloudflare-worker/')), 'the page is never cited as a guard');

  const late = (await readChange(bench, 'late-guard')).chains;
  assert.deepEqual(why(late.walks[0]!, 'guard'), ['guard-open: the check comes after the first write']);
  assert.equal(late.walks[0]!.complete, false);
});

test('the old Worker is read at the base commit and the new one at the candidate', async () => {
  const { chains, before, tree } = await readChange(bench, 'rename');
  assert.deepEqual(chains.walks.map((walk) => [walk.worker, walk.commit === chains[walk.worker], walk.complete]), [['base', true, true], ['candidate', true, true]]);
  assert.deepEqual(chains.requests.map((one) => one.id), ['base POST /api/notes/:note/close', 'candidate POST /api/notes/:note/close']);
  const word = (walk: ChangeWalk, of: Tree): string => { const { ref } = walk.hops.find((hop) => hop.id === 'statement')!; return Buffer.from(of[ref.path]!).subarray(ref.startByte, ref.endByte).toString(); };
  assert.deepEqual([word(chains.walks[0]!, before), word(chains.walks[1]!, tree)], ['closed_at', 'finished_at']);
});

test('a new table that the new Worker writes is a walk of its own, and a change that nobody meets is told apart', async () => {
  const added = (await readChange(bench, 'new-table')).chains;
  assert.deepEqual(added.walks.map((walk) => [walk.class, walk.worker, walk.findings.length, walk.complete]), [['new-use', 'candidate', 0, true]]);
  assert.deepEqual([added.walks[0]!.hops.map((hop) => hop.stage), added.quiet], [['change', 'statement', 'route'], []]);
  for (const name of ['drop-unused', 'additive']) { const { chains, impact } = await readChange(bench, name); assert.deepEqual([chains.walks.length, chains.quiet, chains.counts.unresolved], [0, [impact.changes[0]!.id], 0], name); }
});

test('a statement whose text says nothing is kept as not judged, and code that no route reaches says so', async () => {
  const { chains } = await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n', 'cloudflare-worker/src/services/tidy.ts': "import type { Env } from '../env.ts';\nimport { closeNote } from './notes.ts';\nexport async function wipe(env: Env, table: string): Promise<void> { await env.DB.prepare(`DELETE FROM ${table} WHERE id < 0`).run(); }\nexport async function reopen(env: Env): Promise<void> { await env.DB.prepare('UPDATE notes SET closed_at = NULL WHERE id = 1').run(); }\nexport async function tidy(env: Env): Promise<void> { await env.DB.prepare('UPDATE notes SET closed_at = NULL').run(); }\nexport async function nightly(env: Env): Promise<void> { await tidy(env); await closeNote(env, 1); }\n" });
  assert.equal(chains.unjudged.length, 1);
  assert.match(chains.unjudged[0]!.what, /at run time/);
  const of = (name: string): ChangeWalk => chains.walks.find((walk) => walk.hops.at(-1)!.symbol.endsWith(`#${name}`))!;
  assert.deepEqual([why(of('reopen'), 'route')[0]!.split(':')[0], why(of('tidy'), 'route')[0]!.split(':')[0]], ['no-caller', 'no-route']);
  assert.ok([of('reopen'), of('tidy')].every((walk) => walk.request === null && !walk.complete && states(walk).slice(2).every((state) => state.endsWith('open'))));
});

const ROUTES = 'cloudflare-worker/src/routes/notes.ts';
const DROP = { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n' };
const more = (count: number, call = 'await closeNote(c.env, 1);'): Tree => swap(ROUTES, 'export default notes', `${Array.from({ length: count }, (_, i) => `notes.post('/:note/x${i}', async (c) => { ${call} return c.json({ ok: true }); });\n`).join('')}export default notes`);

test('a function that is named and not called, and an address with two routes, leave the route stage partial', async () => {
  const named = (await readChange(bench, { ...DROP, ...swap(ROUTES, '  await closeNote(c.env, note.id);', '  const later = { closeNote };\n  void later;') })).chains.walks;
  assert.deepEqual(named.map((walk) => [walk.stages[1]!.state, why(walk, 'route'), walk.complete]), [['partial', ['by-reference: a step names it and does not call it'], false]]);
  const twice = (await readChange(bench, { ...DROP, ...swap(ROUTES, 'export default notes', "notes.post('/:note/close', async (c) => { await closeNote(c.env, 1); return c.json({ ok: true }); });\nexport default notes") })).chains.walks;
  assert.deepEqual(twice.map((walk) => [walk.stages[1]!.state, why(walk, 'route')]), Array.from({ length: 2 }, () => ['partial', ['several-routes: more than one route can answer the address']]));
});

test('every route of a statement is counted, and one that was not followed to the end says so', async () => {
  // The schema report keeps 40 routes of a statement.
  const wide = (await readChange(bench, { ...DROP, ...more(60) })).chains;
  assert.deepEqual([wide.counts.walks, wide.leftOut, wide.counts.walks + wide.leftOut, wide.counts.unresolved, wide.notFollowed], [20, 41, 61, 61 - wide.counts.complete, 0]);
  const helpers = Array.from({ length: 12 }, (_, i) => `export async function step${i}(env: Env, id: number): Promise<void> { await ${i === 11 ? 'closeRow' : `step${i + 1}`}(env, id); }\n`).join('');
  const chained = { ...DROP, [SERVICE]: `${swap(SERVICE, 'export async function closeNote(env: Env, id: number): Promise<void> {', 'export async function closeNote(env: Env, id: number): Promise<void> { await step0(env, id); }\nasync function closeRow(env: Env, id: number): Promise<void> {')[SERVICE]}${helpers}` };
  const deep = (await readChange(bench, chained)).chains;
  const ofNew = (chains: ChangeChains): ChangeWalk[] => chains.walks.filter((walk) => walk.worker === 'candidate');
  assert.deepEqual([deep.reached, deep.notFollowed, ofNew(deep).map((walk) => why(walk, 'route'))], [['depth'], 1, [['limit: depth']]]);
  const enough = (await readChange(bench, chained, { limits: { depth: 14 } })).chains;
  assert.deepEqual([enough.reached, enough.notFollowed, ofNew(enough)[0]!.request], [[], 0, 'candidate POST /api/notes/:note/close']);
  // A walk that goes on beside a route that was found is not lost either.
  const beside = (await readChange(bench, { ...chained, ...swap(ROUTES, 'export default notes', "import { step9 } from '../services/notes.ts';\nnotes.post('/:note/now', async (c) => { await step9(c.env, 1); return c.json({ ok: true }); });\nexport default notes")})).chains;
  assert.deepEqual([beside.notFollowed, ofNew(beside).map((walk) => walk.request)], [1, ['candidate POST /api/notes/:note/now']]);
  // Helpers of a test go on for ever, and no route is lost with them.
  const tested = (await readChange(bench, { ...DROP, 'cloudflare-worker/test/long.fixture.ts': "import { closeNote } from '../src/services/notes.ts';\nexport const one = (env) => closeNote(env, 1);\nexport const two = (env) => one(env);\nexport const three = (env) => two(env);\n" }, { limits: { depth: 1 } })).chains;
  assert.deepEqual([tested.notFollowed, tested.counts.walks], [0, 1]);
  const few = (await readChange(bench, { ...DROP, ...more(60) }, { limits: { symbols: 10 } })).chains;
  assert.deepEqual([few.reached, few.notFollowed, few.counts.walks], [['symbols'], 1, 9]);
});

test('who needs what the migration adds: both Workers are asked, and only code that goes to that database', async () => {
  const insert = "export async function log(env) { await env.DB.prepare('INSERT INTO note_events (note_id) VALUES (1)').run(); }\n";
  const change = { [MIGRATION]: 'CREATE TABLE note_events (id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL);\nCREATE VIEW open_notes AS SELECT id, owner_user_id FROM notes;\n', ...swap(SERVICE, 'FROM notes', 'FROM open_notes'), 'other-worker/src/log.ts': insert, 'cloudflare-worker/test/log.fixture.ts': insert };
  const seen = async (sources?: string): Promise<string[]> => (await readChange(bench, change, sources === undefined ? {} : { databases: [{ ...RULE, bindings: [{ ...RULE.bindings[0]!, sources }] }] })).chains.needs.map((need) => `${need.worker} ${need.symbol.split('/').at(-1)} ${need.table}`);
  assert.deepEqual(await seen(), ['candidate notes.ts#noteById open_notes']);
  assert.deepEqual(await seen('cloudflare-worker/'), ['candidate notes.ts#noteById open_notes'], 'a test is no user');
  const before = (await readChange(bench, 'used-before')).chains;
  assert.deepEqual([before.needs.map((need) => [need.worker, need.ref.commit === before[need.worker]]), before.walks.map((walk) => walk.worker)], [[['base', true], ['candidate', true]], ['candidate']]);
});

test('a statement that may need what the migration adds is not judged, and is told with its Worker and schema', async () => {
  for (const name of ['computed-column', 'computed-table']) {
    const { chains, tree } = await readChange(bench, name);
    assert.deepEqual([chains.unjudged.map((item) => [item.class, item.worker, item.schema, item.changes]), chains.quiet, chains.walks.length], [(['candidate', 'base'] as const).map((schema) => ['unknown', 'candidate', schema, chains.unjudged[0]!.changes]), [], 0], name);
    const { ref } = chains.unjudged[0]!;
    assert.equal(ref.commit, chains.candidate);
    assert.match(Buffer.from(tree[ref.path]!).subarray(ref.startByte, ref.endByte).toString(), /\$\{/);
  }
  // A row of the old schema has no such value. Only the new Worker reads it, so its request is walked.
  const { chains } = await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes ADD COLUMN color TEXT;\n', ...swap(ROUTES, "if (!note) return c.json({ code: 'note_not_found' }, 404);", "if (!note) return c.json({ code: 'note_not_found' }, 404);\n  if (note.color === 'red') return c.json({ code: 'red' }, 409);") }, {}, { ...TREE, ...swap(SERVICE, 'SELECT id, owner_user_id FROM notes', 'SELECT * FROM notes') });
  assert.deepEqual([chains.onOld.map((item) => item.worker), chains.walks.map((walk) => [walk.class, walk.worker, walk.request])], [['candidate'], [['probable', 'candidate', 'candidate POST /api/notes/:note/close']]]);
  // Both Workers read it already. Nothing new needs the migration, and the change is met all the same.
  const both = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes ADD COLUMN color TEXT;\n' }, {}, { ...TREE, ...swap(SERVICE, 'SELECT id, owner_user_id FROM notes', 'SELECT * FROM notes'), ...swap(ROUTES, 'if (note?.owner_user_id !== user.id)', "if (note?.color !== 'red')") })).chains;
  assert.deepEqual([both.onOld.map((item) => item.worker), both.walks.length, both.quiet], [['both'], 0, []]);
});

test('evidence of two commits is refused', async () => {
  const { impact, options } = await readChange(bench, 'rename');
  await assert.rejects(changeChains(impact, { ...options, base: options.candidate }), code('CHANGE_COMMIT_MIXED'));
  await assert.rejects(changeChains(impact, { ...options, candidate: options.base }), code('CHANGE_COMMIT_MIXED'));
  await assert.rejects(changeChains({ ...impact, changes: [] }, options), code('CHANGE_IMPACT_INVALID'));
  // A record can be put together with a new digest, and still cite the wrong commit.
  const { digest: _, ...rest } = impact;
  const moved = { ...rest, findings: rest.findings.map((item) => ({ ...item, consumer: { ...item.consumer, ref: { ...item.consumer.ref, commit: impact.base.commit } } })) };
  await assert.rejects(changeChains({ ...moved, digest: digestOf(moved) }, options), code('CHANGE_COMMIT_MIXED'));
  await assert.rejects(changeChains(impact, { ...options, back: impact }), code('CHANGE_COMMIT_MIXED'));
  await assert.rejects(changeChains(impact, { ...options, back: { ...options.back, changes: [] } }), code('CHANGE_IMPACT_INVALID'));
  assert.ok(await changeChains(impact, options));
});

test('each limit leaves its mark: nothing that was left out is called complete, and what is missing is counted', async () => {
  const change = { [MIGRATION]: DROPS };
  const all = (await readChange(bench, change)).chains;
  assert.deepEqual([all.counts.walks, all.counts.requests, all.counts.complete, all.reached, all.leftOut], [3, 3, 1, [], 0]);
  const cut = async (limits: object, tree: Tree = change, more: object = {}): Promise<ChangeChains> => { const { chains } = await readChange(bench, tree, { limits, ...more }); assertChangeChains(chains); return chains; };
  const requests = await cut({ requests: 1 });
  assert.deepEqual([requests.reached, requests.counts.requests, requests.counts.walks], [['requests'], 1, 3]);
  assert.equal(requests.walks.filter((walk) => why(walk, 'guard').includes('limit: requests')).length, 2);
  const walks = await cut({ walks: 1 });
  assert.deepEqual([walks.reached, walks.counts.walks, walks.leftOut, walks.counts.unresolved], [['walks'], 1, 2, 3 - walks.counts.complete]);
  const hops = await cut({ hops: 1 });
  assert.deepEqual([hops.reached, hops.counts.complete], [['hops'], 0]);
  // One link too few: the last test is missing, and the stage it belongs to says so.
  const one = { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n' };
  const links = (await cut({}, one)).requests[0]!.hops.length;
  const last = await cut({ hops: links - 1 }, one);
  assert.deepEqual([last.reached, last.counts.complete, why(last.walks[0]!, 'test')], [['hops'], 0, ['limit: hops']]);
  assert.deepEqual((await cut({ hops: links }, one)).reached, []);
  const pages = await cut({}, { ...one, ...swap('frontend/src/App.jsx', '<Route path="/notes/:id"', '<Route path="/n/:id" element={<NotePage />} />\n    <Route path="/notes/:id"') }, { chain: { fanOut: 1 } });
  assert.deepEqual(why(pages.walks[0]!, 'page'), ['limit: links of the request were left out: page']);
  const fan = await cut({ fanOut: 1 }, RENAME);
  assert.deepEqual([fan.reached, fan.leftOut, (await cut({}, RENAME)).leftOut], [['fanOut'], 2, 0], 'three routes lead to that statement');
  const deep = { ...change, ...swap(SERVICE, "export async function closeNote(env: Env, id: number): Promise<void> {", "export async function closeNote(env: Env, id: number): Promise<void> { await closeRow(env, id); }\nasync function closeRow(env: Env, id: number): Promise<void> {") };
  const depth = await cut({ depth: 1 }, deep);
  assert.ok(depth.walks.some((walk) => why(walk, 'route').includes('limit: depth') && !walk.complete));
  assert.deepEqual([depth.reached, (await cut({ depth: 2 }, deep)).reached], [['depth'], []]);
  let now = 0;
  const hurried: Clock = Object.assign(Object.create(clock) as Clock, { nowMs: () => (now += 1_000) });
  const time = await cut({ milliseconds: 1 }, change, { clock: hurried });
  assert.deepEqual([time.reached, time.counts.complete, time.counts.requests], [['milliseconds'], 0, 0]);
  const chain = await cut({}, change, { chain: { fanOut: 1 } });
  assert.ok(chain.counts.reasons.some((one) => one.code === 'limit' && one.detail.startsWith('links of the request were left out')));
  for (const limits of [{ walks: 0 }, { hops: 1.5 }, { depth: 1_000 }]) await assert.rejects(cut(limits), code('CHANGE_LIMIT'));
});

test('the same commits give the same record, and a record that was changed is refused', async () => {
  const { impact, options, chains } = await readChange(bench, 'drop-with-reader');
  assert.equal((await changeChains(impact, options)).digest, chains.digest);
  assertChangeChains(chains);
  const forge = (edit: (copy: ChangeChains) => void): ChangeChains => { const copy = structuredClone(chains); edit(copy); const { digest: _, ...body } = copy; return { ...body, digest: digestOf(body) }; };
  assert.throws(() => assertChangeChains({ ...chains, leftOut: 1 }), code('CHANGE_CHAINS_INVALID'));
  assert.throws(() => assertChangeChains(forge((copy) => { copy.walks[0]!.stages[2]!.because = [{ code: 'guard-open', detail: 'x' }]; })), /complete without proof/);
  assert.throws(() => assertChangeChains(forge((copy) => { copy.walks[0]!.request = 'candidate GET /elsewhere'; })), /not of its commit/);
  assert.throws(() => assertChangeChains(forge((copy) => { copy.requests[0]!.hops[0]!.ref.commit = chains.base; })), /two commits/);
});
