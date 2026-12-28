import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Conventions } from '../conventions.ts';
import { Workbench, type Tree } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const conventions: Conventions = { generated: [], registries: [], aliases: [], origins: [], migrations: ['worker/sql/migrations'] };
const TREE: Tree = {
  'wrangler.toml': 'name = "app"\nmain = "worker/src/index.ts"\n[vars]\nMODE = "live"\n',
  'worker/src/index.ts': "import { plan } from '../../lib/plan.mjs';\nimport type { Plan, Missing } from '../../lib/plan.mjs';\nexport function run(env: any, p: Plan, m: Missing) { return [env.MODE, env.PAY_KEY, env.NOT_ANYWHERE, plan(p)]; }\nexport const list = (env: any) => env.DB.prepare('SELECT id FROM active');\nexport const lost = (env: any) => env.DB.prepare('SELECT id FROM nowhere');\n",
  'worker/src/types.ts': 'export interface Env {\n  MODE: string;\n  /** A secret. */\n  PAY_KEY?: string;\n}\nexport interface Other { NOT_ANYWHERE: string }\n',
  'worker/test/types.test.ts': 'interface Env { NOT_ANYWHERE: string }\nexport const x = 1;\n',
  'lib/plan.mjs': 'export const plan = (p) => p;\n',
  'lib/plan.d.mts': 'export interface Plan { id: number }\nexport declare function plan(p: Plan): Plan;\n',
  'worker/sql/migrations/001_a.sql': 'CREATE TABLE things (id INTEGER, live INTEGER);\nCREATE VIEW active AS SELECT id FROM things WHERE live = 1;\n',
  'package.json': '{"scripts":{"audit":"node scripts/audit.mjs"}}\n',
  'scripts/audit.mjs': "import { look } from './lib/look.mjs';\nlook(process.env);\n",
  'scripts/lib/look.mjs': 'export function look(env) { return [env.GITHUB_SHA, env.PART, env.SHARED, env.ELSEWHERE, env.UNSET]; }\n',
  'scripts/pages.mjs': 'export default { fetch(request, env) { return env.PART; } };\n',
  'wrangler.pages.toml': 'name = "pages"\nmain = "scripts/pages.mjs"\n',
  '.github/workflows/audit.yml': 'name: Audit\non: push\nenv:\n  SHARED: 1\njobs:\n  audit:\n    runs-on: x\n    steps:\n      - name: run\n        env:\n          PART: 2\n          # UNSET: no\n        run: npm run audit\n  other:\n    runs-on: x\n    env:\n      ELSEWHERE: 3\n    steps:\n      - run: echo hello\n',
};
const { graph } = await bench.build(TREE, { conventions });
const uses = (symbol: string, kind: 'uses-binding' | 'reads' | 'references') => Object.fromEntries(graph.outgoing(symbol, [kind]).results.map((edge) => [edge.label, edge.to ?? `? ${edge.reason}`]));

test('a query of a view reaches the view, and a name that nothing creates stays unknown', () => {
  assert.equal(uses('worker/src/index.ts#list', 'reads')['active'], 'view:active');
  assert.match(uses('worker/src/index.ts#lost', 'reads')['nowhere']!, /^\? no DDL/);
});

test('a type of a JavaScript module comes from the declaration beside it, and one that is not there is not made up', () => {
  const found = uses('worker/src/index.ts#run', 'references');
  assert.equal(found['Plan'], 'lib/plan.d.mts#Plan');
  assert.match(found['Missing']!, /does not export/);
});

test('a variable of the Worker is its configuration first, then the Env type, and never the type of a test or another type', () => {
  const found = uses('worker/src/index.ts#run', 'uses-binding');
  assert.equal(found['MODE'], 'wrangler.toml#MODE');
  assert.equal(found['PAY_KEY'], 'worker/src/types.ts#Env.PAY_KEY');
  assert.match(found['NOT_ANYWHERE']!, /^\? not declared/);
  assert.match(graph.outgoing('worker/src/index.ts#run', ['uses-binding']).results.find((edge) => edge.label === 'PAY_KEY')!.reason!, /declared in the type only/);
});

test('a variable of a script comes from the job that runs it, and the variable of another job does not count', () => {
  const found = uses('scripts/lib/look.mjs#look', 'uses-binding');
  assert.equal(found['PART'], '.github/workflows/audit.yml#job:audit');
  assert.equal(found['SHARED'], '.github/workflows/audit.yml');
  assert.match(String(found['GITHUB_SHA']), /github-actions/);
  for (const name of ['ELSEWHERE', 'UNSET']) assert.match(found[name]!, /^\? no workflow that runs this file sets it/);
});
