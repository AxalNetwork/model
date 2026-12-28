import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ManualClock } from '#shared';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { answerQuestion, type DatabaseRule, type Graph } from '../../../graph/index.ts';
import { assertChain, evidenceChain, renderChain, requestChain, requestsOf, type ChainAnswer, type ChainOptions, type ChainQuestion, type EvidenceChain } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const clock = new ManualClock('2026-12-28T00:00:00.000Z');
const SRC = 'cloudflare-worker/src/';
const covering = (file: string, path: string, code: string): string => `import app from '../src/routes/${file}.ts';\ntest('refuses', async () => {\n  const answer = await app.request('${path}', { method: 'POST' });\n  assert.equal((await answer.json()).code, '${code}');\n});\n`;
/** The fixture with tests that name each request and one refusal of it. */
const TREE: Tree = {
  ...readTree(STUDIO),
  'cloudflare-worker/test/research.fixture.ts': covering('research', '/10/ask', 'project_not_found'),
  'cloudflare-worker/test/reviews.fixture.ts': covering('reviews', '/case-1/decision', 'not_the_reviewer'),
  'cloudflare-worker/test/agents.fixture.ts': covering('agents', '/queue/proposal-1/decide', 'not_the_sponsor'),
};
const REQUESTS = ['/api/research/10/ask', '/api/reviews/case-1/decision', '/api/agents/queue/proposal-1/decide'];
const ask = async (tree: Tree, path: string, options: Partial<ChainOptions> = {}, on?: Graph): Promise<EvidenceChain> => {
  const graph = on ?? (await bench.build(tree, { conventions })).graph;
  const chain = await evidenceChain({ method: 'POST', path }, { graph, source: blobsOf(tree), clock, ...options });
  assertChain(chain);
  return chain;
};
const of = (chain: EvidenceChain, question: ChainQuestion): ChainAnswer => chain.answers.find((answer) => answer.question === question)!;
const change = (path: string, from: string | RegExp, to: string, tree: Tree = TREE): Tree => { const text = tree[path]!.replace(from, to); assert.notEqual(text, tree[path], `${path} has ${from}`); return { ...tree, [path]: text }; };
const { graph } = await bench.build(TREE, { conventions });

test('three journeys of three domains are followed from the page to the tests, each link at its own bytes', async () => {
  for (const path of REQUESTS) {
    const chain = await ask(TREE, path, {}, graph);
    assert.deepEqual([path, chain.complete, chain.answers.flatMap((answer) => answer.because)], [path, true, []]);
    assert.deepEqual(['action', 'client', 'route', 'middleware', 'guard', 'database', 'statement', 'isolation', 'test'].filter((step) => !chain.hops.some((hop) => hop.step === step)), []);
    for (const hop of chain.hops) {
      const text = Buffer.from(TREE[hop.ref.path]!);
      assert.ok(hop.ref.endByte > hop.ref.startByte && hop.ref.endByte <= text.length, hop.id);
      assert.equal(text.subarray(0, hop.ref.startByte).toString().split('\n').length, hop.ref.startLine, hop.id);
    }
  }
  const sponsor = await ask(TREE, REQUESTS[2]!, {}, graph);
  assert.match(of(sponsor, 'authorization').says.join(), /sponsor/);
  assert.match(renderChain(sponsor), /Every question is answered/);
});

test('the same source gives the same chain, from a clean and from an incremental build', async () => {
  const other = new Workbench();
  try {
    const before = change(`${SRC}routes/research.ts`, 'project_not_found', 'no_such_project');
    await other.build(before, { conventions });
    const incremental = await other.build(TREE, { conventions });
    const [a, b] = [await ask(TREE, REQUESTS[0]!, {}, graph), await ask(TREE, REQUESTS[0]!, {}, incremental.graph)];
    assert.deepEqual([b.graphDigest, b.digest], [a.graphDigest, a.digest]);
  } finally { other.remove(); }
});

test('a missing check, a late one and one that some requests miss are never told as authorization', async () => {
  const guard = "if (!(await canReadProject(c.env, projectId, user))) return c.json({ code: 'project_not_found' }, 404);";
  const file = `${SRC}routes/research.ts`;
  assert.ok(TREE[file]!.includes(guard));
  const without = await ask(change(file, guard, ''), REQUESTS[0]!);
  assert.notEqual(of(without, 'authorization').state, 'shown');
  assert.ok(!of(without, 'authorization').says.some((item) => /compares/.test(item)));
  const optional = await ask(change(file, guard, `if (c.req.query('strict')) { ${guard} }`), REQUESTS[0]!);
  assert.notEqual(of(optional, 'authorization').state, 'shown');
  const late = await ask(change(file, guard, '', change(file, /(\n\s*return c\.json\([^;]*;\n\}\);)/, `\n  ${guard}$1`)), REQUESTS[0]!);
  assert.deepEqual([of(late, 'authorization').state, of(late, 'authorization').because.includes('the check comes after the first write')], ['partial', true]);
});

test('a sponsor column that nobody compares is an open question', async () => {
  const chain = await ask(change(`${SRC}routes/agents.ts`, /const sponsor = [^;]*;/, 'const sponsor = true;'), REQUESTS[2]!);
  assert.ok(of(chain, 'isolation').because.some((why) => /sponsor_user_id, and nothing compares it/.test(why)), of(chain, 'isolation').because.join());
  assert.notEqual(of(chain, 'isolation').state, 'shown');
  assert.ok(!of(chain, 'authorization').says.some((item) => /sponsor/.test(item)));
});

test('a mount that moves, a route that stands twice and an address made at run time change the action and the route', async () => {
  const moved = change(`${SRC}index.ts`, "'/api/research'", "'/api/studies'");
  const gone = await ask(moved, REQUESTS[0]!);
  assert.deepEqual([gone.route, gone.hops, gone.answers.map((answer) => answer.state)], [null, [], Array(5).fill('not-shown')]);
  const there = await ask(moved, '/api/studies/10/ask');
  assert.equal(of(there, 'action').state, 'not-shown');
  assert.equal(of(there, 'authorization').state, 'shown');
  const twice = await ask(change(`${SRC}routes/research.ts`, 'export default research;', "research.post('/:project/ask', async (c) => c.json({ ok: true }));\nexport default research;"), REQUESTS[0]!);
  assert.equal(twice.hops.find((hop) => hop.id === 'route')!.ambiguity, 1);
  assert.ok(!twice.complete && of(twice, 'authorization').state === 'partial');
  const computed = await ask(change('frontend/src/lib/api.js', '`/research/${project}/ask`', 'pathOf(project)'), REQUESTS[0]!);
  assert.notEqual(of(computed, 'action').state, 'shown');
});

test('the same table name in two databases is told apart by the binding, and not guessed without one', async () => {
  const two = (binding: string): Tree => change(`${SRC}routes/research.ts`, /c\.env\.DB(?=\.prepare\((?:'|`)INSERT)/, binding, change('wrangler.toml', '[ai]', '[[d1_databases]]\nbinding = "ARCHIVE"\n[ai]'));
  const rule = (database: string, name: string): DatabaseRule => ({ database, migrations: 'cloudflare-worker/sql/migrations', statedIn: 'wrangler.toml', baseline: null, bindings: [{ config: 'wrangler.toml', name, sources: SRC }] });
  const databases = [rule('studio', 'DB'), rule('archive', 'ARCHIVE')];
  const named = await ask(two('c.env.ARCHIVE'), REQUESTS[0]!, { databases });
  assert.deepEqual(of(named, 'database').says, ['archive: research_answers', 'studio: project_members, user_sessions, users']);
  assert.equal(of(named, 'database').state, 'shown');
  const chosen = await ask(two("(c.req.query('old') ? c.env.ARCHIVE : c.env.DB)"), REQUESTS[0]!, { databases });
  const insert = chosen.hops.find((hop) => hop.step === 'statement' && hop.edge === 'writes')!;
  assert.deepEqual([insert.ambiguity, of(chosen, 'database').state], [1, 'partial']);
  assert.match(insert.text, /one of archive, studio/);
  const strange = await ask(two('c.env.OTHER'), REQUESTS[0]!, { databases });
  assert.ok(strange.hops.some((hop) => /a database that is not known/.test(hop.text)) && of(strange, 'database').state === 'partial');
});

test('calls in a circle end, and every limit that is reached is named', async () => {
  const circle = await ask(change(`${SRC}services/access.ts`, /export async function canReadProject\([^{]*\{/, (`$&\n  if (projectId < 0) return canReadProject(env, projectId + 1, user);`)), REQUESTS[0]!);
  assert.ok(circle.visited.functions < 20);
  for (const [limits, name] of [[{ depth: 1 }, 'depth'], [{ functions: 1 }, 'functions'], [{ fanOut: 1 }, 'fanOut'], [{ hops: 4 }, 'hops'], [{ bytes: 6_000 }, 'bytes']] as const) {
    const chain = await ask(TREE, REQUESTS[2]!, { limits }, graph);
    assert.ok(chain.reached.includes(name), `${name}: ${chain.reached.join()}`);
    assert.ok(!chain.complete && chain.next.some((item) => item.need.includes(name)), name);
    if (name === 'bytes') assert.ok(Buffer.byteLength(JSON.stringify(chain)) <= 12_000 && chain.hops[0]!.step === 'route');
  }
  let time = 0;
  const slow = await ask(TREE, REQUESTS[0]!, { clock: { nowMs: () => (time += 10) }, limits: { milliseconds: 15 } }, graph);
  assert.deepEqual([slow.reached, slow.hops.map((hop) => hop.id), slow.answers.map((answer) => answer.state)], [['milliseconds'], ['route'], Array(5).fill('not-shown')]);
  await assert.rejects(ask(TREE, REQUESTS[0]!, { limits: { depth: 0 } }, graph), { code: 'CHAIN_LIMIT' });
});

test('missing source gives the route and no claim about it, and two commits are never joined', async () => {
  const { [`${SRC}routes/research.ts`]: _, ...rest } = TREE;
  const blind = await evidenceChain({ method: 'POST', path: REQUESTS[0]! }, { graph, clock, source: blobsOf(rest as Tree) });
  assertChain(blind);
  assert.deepEqual([blind.hops.map((hop) => hop.id), blind.answers.map((answer) => answer.state)], [['route'], Array(5).fill('not-shown')]);
  await assert.rejects(ask(TREE, REQUESTS[0]!, { commit: 'f'.repeat(40) }, graph), { code: 'CHAIN_COMMIT_MIXED' });
  const chain = await ask(TREE, REQUESTS[0]!, {}, graph);
  const mixed = structuredClone(chain);
  mixed.hops[1]!.ref.commit = 'f'.repeat(40) as typeof chain.commit;
  assert.throws(() => assertChain(mixed), { code: 'CHAIN_INVALID' });
});

test('a test that only imports the route proves nothing about it', async () => {
  const chain = await ask(readTree(STUDIO), REQUESTS[0]!);
  assert.deepEqual([of(chain, 'tests').state, of(chain, 'tests').because], ['partial', ['no test that was read sends this request']]);
});

test('a file that imports, a case that sends and a case that expects a refusal are three different things', async () => {
  const file = 'cloudflare-worker/test/research.fixture.ts';
  const head = "import research from '../src/routes/research.ts';\n";
  const one = (body: string, name = 'refuses', before = ''): string => `${head}${before}test('${name}', async () => {\n${body}\n});\n`;
  const send = (path: string): string => `await research.request('${path}', { method: 'POST' })`;
  const cases: [string, string, string | null, RegExp][] = [
    ['the refusal and its code', one(`const r = ${send('/10/ask')};\nassert.equal(r.status, 404);\nassert.equal((await r.json()).code, 'project_not_found');`), null, /expects 404 \(project_not_found\)/],
    // A record that is not there gives a 404 as well.
    ['a 404 without the code', one(`assert.equal((${send('/10/ask')}).status, 404);`), 'no test that was read expects a refusal of this request', /which is not a refusal that was found/],
    ['success only', one(`assert.equal((${send('/10/ask')}).status, 200);`), 'no test that was read expects a refusal of this request', /compares 200/],
    ['no comparison', one(`${send('/10/ask')};`), 'no test that was read expects a refusal of this request', /no comparison of its answer/],
    ['another request', one(`const r = ${send('/10/sources')};\nassert.equal((await r.json()).code, 'project_not_found');`), 'no test that was read sends this request', /only imports/],
    ['another method', one("const r = await research.request('/10/ask');\nassert.equal((await r.json()).code, 'project_not_found');"), 'no test that was read sends this request', /only imports/],
    ['a skipped case', one(`const r = ${send('/10/ask')};\nassert.equal((await r.json()).code, 'project_not_found');`).replace("test('", "test.skip('"), 'no test that was read expects a refusal of this request', /is skipped/],
    ['the code in a comment', one(`// 404 project_not_found\n${send('/10/ask')};`), 'no test that was read expects a refusal of this request', /no comparison/],
    ['its own mount', one("const r = await app.request('/r/10/ask', { method: 'POST' });\nassert.equal((await r.json()).code, 'project_not_found');", 'refuses', "const app = new Hono().route('/r', research);\n"), null, /project_not_found/],
    // `/r` carries another router here.
    ['the mount of another router', one("const r = await app.request('/r/10/ask', { method: 'POST' });\nassert.equal((await r.json()).code, 'project_not_found');", 'refuses', "import other from '../src/routes/reviews.ts';\nconst app = new Hono().route('/r', other);\n"), 'no test that was read sends this request', /only imports/],
  ];
  for (const [what, text, open, says] of cases) {
    const chain = await ask({ ...TREE, [file]: text }, REQUESTS[0]!);
    assert.deepEqual([what, of(chain, 'tests').because], [what, open === null ? [] : [open]]);
    const hop = chain.hops.find((one) => one.id === `test:${file}`)!;
    assert.match(hop.text, says, what);
    assert.ok(Buffer.from(text).subarray(hop.ref.startByte, hop.ref.endByte).length > 0);
    if (open === null) assert.match(of(chain, 'tests').says.join(), /They were not run here/);
  }
});

test('a component leads to its requests', () => {
  const { requests, reached } = requestsOf(graph, 'frontend/src/pages/AskPage.jsx#AskPage');
  assert.deepEqual([requests.map((one) => `${one.method} ${one.path}`), reached], [['POST /api/research/:project/ask'], false]);
  assert.equal(requestsOf(graph, 'frontend/src/pages/AskPage.jsx#AskPage', { depth: 1 }).reached, true);
});

test('the question interface follows a request, and says so when no tracer is connected', async () => {
  const question = 'follow POST /api/reviews/case-1/decision from the page to the tests?';
  const answer = await answerQuestion(graph, question, { chain: requestChain(graph, blobsOf(TREE), clock) });
  assert.deepEqual([answer.form, answer.status, answer.completeness.level], ['evidence-chain', 'answered', 'complete']);
  assert.ok(answer.statements.every((one) => one.evidence.commit === answer.commit && one.evidence.endByte > one.evidence.startByte));
  const alone = await answerQuestion(graph, question);
  assert.deepEqual([alone.status, alone.statements], ['inconclusive', []]);
  assert.equal((await answerQuestion(graph, 'follow POST /api/nothing/here', { chain: requestChain(graph, blobsOf(TREE), clock) })).status, 'none-found');
});
