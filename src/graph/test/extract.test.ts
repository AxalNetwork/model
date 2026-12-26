import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extract } from '../extract/index.ts';
import { extractPython } from '../extract/python.ts';
import type { FileFacts } from '../facts.ts';

const names = (facts: FileFacts): string[] => facts.symbols.map((symbol) => `${symbol.kind} ${symbol.q}`);
const python = (text: string): FileFacts => extractPython([text])[0]!;

test('TypeScript symbols carry qualified names, exact lines and UTF-8 byte ranges', () => {
  const text = "// é\nexport const api = {\n  list() {},\n  get: (id: string) => id,\n};\nexport class A { constructor() {} run() { const inner = () => 1; return inner(); } }\nfunction twice() {}\nfunction twice() {}\n";
  const facts = extract('typescript', text);
  assert.deepEqual(names(facts), ['variable api', 'method api.list', 'method api.get', 'class A', 'method A.constructor', 'method A.run', 'function A.run.inner', 'function twice', 'function twice~2']);
  const get = facts.symbols.find((symbol) => symbol.q === 'api.get')!;
  assert.equal(get.span[0], 4);
  assert.equal(Buffer.from(text).subarray(get.span[2], get.span[3]).toString(), 'get: (id: string) => id');
});

test('parameters and locals shadow module names, so no edge is invented', () => {
  const facts = extract('typescript', "import { save } from './db.ts';\nexport function a(save: () => void) { save(); }\nexport function b() { save(); }\nexport function c() { const save = 1; return save; }\n");
  assert.deepEqual(facts.uses.map((use) => [use.kind, facts.symbols[use.by]!.q]), [['calls', 'b']]);
});

test('dynamic imports: constant, built from a path, and unknown', () => {
  const facts = extract('javascript', "const HERE = new URL('../lib/x.mjs', import.meta.url).href;\nawait import('./a.mjs');\nawait import(HERE);\nawait import(pathToFileURL(join(ROOT, 'scripts/y.mjs')).href);\nawait import(process.argv[2]);\nconst { parse } = createRequire(import.meta.url)('yaml');\n");
  assert.deepEqual(facts.imports.map((entry) => [entry.specifier, entry.asPath ?? false]), [['./a.mjs', false], ['../lib/x.mjs', true], ['scripts/y.mjs', true], [null, false], ['yaml', false]]);
  assert.deepEqual(facts.problems.map((problem) => problem.code), ['computed-import']);
});

test('routes: chained, `.on`, loops over constants, and a path that is only known at run time', () => {
  const facts = extract('typescript', "import { Hono } from 'hono';\nconst r = new Hono();\nr.get('/a', h).post('/b', h);\nr.on(['PUT', 'PATCH'], '/c', h);\nfor (const [verb] of [['open'], ['close']] as const) r.post(`/x/${verb}`, h);\nr.get(prefix + '/d', h);\nnew Map().get('/not-a-route');\n");
  assert.deepEqual(facts.symbols.filter((symbol) => symbol.kind === 'route').map((symbol) => symbol.name), ['POST /b', 'GET /a', 'PUT /c', 'PATCH /c', 'POST /x/open', 'POST /x/close', "GET prefix + '/d'"]);
  assert.equal(facts.routes.at(-1)!.path, null);
});

test('same-named routers in separate callbacks stay separate', () => {
  const facts = extract('typescript', "import { Hono } from 'hono';\ntest('a', () => { const app = new Hono(); app.get('/a', h); });\ntest('b', () => { const app = new Hono(); app.get('/b', h); });\n");
  assert.deepEqual(facts.routes.map((route) => route.router), [{ key: 'app' }, { key: 'app~2' }]);
});

test('SQL in code: joins, CTEs, upserts and computed names, but not English', () => {
  const facts = extract('typescript', "export async function f(db: any, t: string) {\n db.prepare(`WITH recent AS (SELECT id FROM orders) SELECT * FROM recent JOIN users u ON u.id = recent.id`);\n db.prepare('INSERT INTO audit (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2');\n db.prepare(`DELETE FROM ${t}`);\n log('Select a plan from the list. Update your settings.');\n}\n");
  assert.deepEqual(facts.sql.map((fact) => [fact.op, fact.name]), [['reads', 'orders'], ['reads', 'users'], ['writes', 'audit'], ['writes', null]]);
});

test('migrations: tables, columns, indexes, triggers and renames', () => {
  const facts = extract('sql', "-- D123: why. CREATE TABLE not_this (x);\nCREATE TABLE IF NOT EXISTS \"a\" (\n  id INTEGER PRIMARY KEY,\n  note TEXT DEFAULT 'x, y',\n  UNIQUE (id, note)\n) STRICT;\nALTER TABLE a ADD COLUMN extra TEXT;\nCREATE UNIQUE INDEX idx_a ON a (note);\nCREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO log SELECT 1; UPDATE a SET note = 'z'; END;\nALTER TABLE a RENAME TO b;\nDROP TABLE IF EXISTS old;\n");
  assert.deepEqual(names(facts), ['migration <file>', 'table a', 'column a.id', 'column a.note', 'column a.extra', 'index index:idx_a', 'trigger trigger:t']);
  assert.deepEqual(facts.sql.map((fact) => `${fact.op} ${fact.object} ${fact.name}`), ['creates table a', 'alters table a', 'creates index idx_a', 'creates trigger t', 'writes table log', 'writes table a', 'alters table a', 'drops table old']);
  assert.deepEqual(facts.cites.map((cite) => cite.id), ['D123']);
});

test('Python: scopes, methods, routes and imports', () => {
  const facts = python("from fastapi import APIRouter\nfrom .db import save\nrouter = APIRouter(prefix='/x')\nclass A:\n    def run(self):\n        return self.go()\n    def go(self):\n        return save()\n@router.get('/{id}')\nasync def read(id, save=None):\n    save()\n    return A()\n");
  assert.deepEqual(names(facts), ['variable router', 'class A', 'method A.run', 'method A.go', 'function read', 'route route:GET /{id}']);
  assert.deepEqual(facts.uses.filter((use) => use.kind === 'calls').map((use) => [use.label, use.by < 0 ? '' : facts.symbols[use.by]!.q]), [['APIRouter', 'router'], ['self.go', 'A.run'], ['save', 'A.go'], ['router.get', ''], ['A', 'read']]);
});

test('malformed sources report a problem and keep what could be read', () => {
  const ts = extract('typescript', 'export function ok() {}\nexport function broken( {\n');
  assert.ok(ts.problems.some((problem) => problem.code === 'syntax-error'));
  assert.ok(ts.symbols.some((symbol) => symbol.q === 'ok'));
  assert.deepEqual(python('def broken(:\n').problems.map((problem) => problem.code), ['syntax-error']);
  assert.deepEqual(python('x = ' + '('.repeat(5000)).symbols, []);
  assert.equal(python('a = "\u0000"\n').problems.length <= 1, true);
  for (const text of ["CREATE TABLE a (id INTEGER, note TEXT DEFAULT 'unclosed", 'CREATE TABLE', '))))((((', '/* open', "INSERT INTO"]) extract('sql', text);
  for (const kind of ['jsx', 'tsx', 'javascript'] as const) for (const text of ['<div', '`${', "'", '/[', '\u0000\u0001', '{{{{{{', 'import from']) extract(kind, text);
  for (const kind of ['wrangler-toml', 'wrangler-json', 'package-json', 'tsconfig', 'workflow', 'markdown', 'decisions'] as const) for (const text of ['', '[[', '{', '{"scripts": 3}', 'jobs:', 'jobs:\n  a', '```\n# D12 — x', '\n\n---']) extract(kind, text);
});

test('extraction never runs the source', () => {
  delete (globalThis as Record<string, unknown>)['planted'];
  extract('typescript', "globalThis.planted = true; export const x = (() => { globalThis.planted = true; })();");
  assert.equal((globalThis as Record<string, unknown>)['planted'], undefined);
  assert.equal(python('import sys\nsys.exit(3)\n').symbols.length, 0);
});

test('wrangler, workflow, npm and decision files', () => {
  const toml = extract('wrangler-toml', 'name = "w"\nmain = "src/index.ts"\n[vars]\nMODE = "x"\n[[d1_databases]]\nbinding = "DB"\n[[workflows]]\nbinding = "TASK"\nclass_name = "Task"\n[durable_objects]\nbindings = [{ name = "ROOM", class_name = "Room" }]\n[env.preview.vars]\nMODE = "y"\n# [[queues.producers]]\n# binding = "OFF"\n');
  assert.deepEqual(toml.bindings.map((binding) => [binding.env, binding.kind, binding.name, binding.className ?? null]).sort(), [['', 'd1', 'DB', null], ['', 'durable-object', 'ROOM', 'Room'], ['', 'var', 'MODE', null], ['', 'workflow', 'TASK', 'Task'], ['preview', 'var', 'MODE', null]]);
  const ci = extract('workflow', 'on: push\njobs:\n  unit:\n    name: unit (all)\n    defaults:\n      run:\n        working-directory: app\n    steps:\n      - run: |\n          node scripts/a.mjs\n          # node scripts/no.mjs\n      - name: b\n        working-directory: other\n        run: npm test\n');
  assert.deepEqual(ci.symbols.map((symbol) => symbol.name), ['unit (all)']);
  assert.deepEqual(ci.runs.map((run) => [run.command.trim(), run.cwd]), [['node scripts/a.mjs', 'app'], ['npm test', 'other']]);
  const log = extract('decisions', '# Log\n## D12 — First\nSee `src/a.ts`.\n### Detail\n## D13\nSupersedes D12. Amended by D14.\n');
  assert.deepEqual(log.supersedes.map((item) => [item.from, item.to]), [['D13', 'D12'], ['D14', 'D13']]);
  assert.deepEqual(log.symbols.map((symbol) => [symbol.name, symbol.span[0], symbol.span[1]]), [['D12', 2, 4], ['D13', 5, 6]]);
});
