/** A small venture app with its own tests, and regressions planted in it. The labels come from running all of its tests. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Change } from '../recommend.ts';
import type { Tree } from './helpers.ts';

const head = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n";
const read = "import { readFileSync, readdirSync } from 'node:fs';\nimport { join } from 'node:path';\nconst ROOT = join(import.meta.dirname, '..');\n";
export const APP: Tree = {
  'package.json': '{ "type": "module" }\n',
  'src/money.ts': 'export function toCents(amount: number): number { return Math.round(amount * 100); }\nexport function format(cents: number): string { return `$${(cents / 100).toFixed(2)}`; }\n',
  'src/access.ts': 'export interface Agent { sponsorId: number; active: boolean }\nexport function isSponsor(agent: Agent, userId: number): boolean { return agent.active && agent.sponsorId === userId; }\nexport function canRead(role: string): boolean { return role === "founder" || role === "partner"; }\n',
  'src/deals.ts': "import { toCents } from './money.ts';\nimport { canRead } from './access.ts';\nexport function openDeal(role: string, amount: number): number | null { return canRead(role) ? toCents(amount) : null; }\nexport function stages(): string[] { return ['sourced', 'review', 'closed']; }\n",
  'src/agents.ts': "import { isSponsor, type Agent } from './access.ts';\nexport function stopAgent(agent: Agent, userId: number): string { return isSponsor(agent, userId) ? 'stopped' : 'refused'; }\n",
  'src/report.ts': "import { format } from './money.ts';\nimport { openDeal } from './deals.ts';\nexport function line(role: string, amount: number): string { const cents = openDeal(role, amount); return cents === null ? 'hidden' : format(cents); }\n",
  'src/cycle_a.ts': "import { b } from './cycle_b.ts';\nexport function a(n: number): number { return n <= 0 ? 0 : b(n - 1) + 1; }\n",
  'src/cycle_b.ts': "import { a } from './cycle_a.ts';\nexport function b(n: number): number { return n <= 0 ? 0 : a(n - 1) + 1; }\n",
  'src/pages/deal.ts': 'export const title = "Deal";\n',
  'src/pages/agent.ts': 'export const title = "Agent";\n',
  'migrations/001_agents.sql': 'CREATE TABLE agents (id INTEGER PRIMARY KEY, sponsor_id INTEGER NOT NULL);\n',
  'migrations/002_deals.sql': 'CREATE TABLE deals (id INTEGER PRIMARY KEY, stage TEXT NOT NULL);\n',
  'test/fixtures/deals.json': '{ "stages": 3 }\n',
  'test/setup.ts': 'export const user = { id: 7 };\n',
  'test/money.test.ts': `${head}import { format, toCents } from '../src/money.ts';\ntest('cents', () => assert.equal(toCents(1.5), 150));\ntest('format', () => assert.equal(format(150), '$1.50'));\n`,
  'test/access.test.ts': `${head}import { canRead } from '../src/access.ts';\ntest('roles', () => { assert.equal(canRead('founder'), true); assert.equal(canRead('guest'), false); });\n`,
  'test/agents.test.ts': `${head}import { stopAgent } from '../src/agents.ts';\nimport { user } from './setup.ts';\ntest('only the sponsor stops an agent', () => { assert.equal(stopAgent({ sponsorId: 7, active: true }, user.id), 'stopped'); assert.equal(stopAgent({ sponsorId: 8, active: true }, user.id), 'refused'); });\n`,
  'test/deals.test.ts': `${head}import { openDeal } from '../src/deals.ts';\ntest('deal', () => assert.equal(openDeal('founder', 2), 200));\n`,
  'test/stages.test.ts': `${head}${read}import { stages } from '../src/deals.ts';\ntest('stages', () => assert.equal(stages().length, JSON.parse(readFileSync(join(ROOT, 'test/fixtures/deals.json'), 'utf8')).stages));\n`,
  'test/report.test.ts': `${head}import { line } from '../src/report.ts';\ntest('line', () => { assert.equal(line('partner', 3), '$3.00'); assert.equal(line('guest', 3), 'hidden'); });\n`,
  'test/cycle.test.ts': `${head}import { a } from '../src/cycle_a.ts';\ntest('cycle', () => assert.equal(a(5), 5));\n`,
  'test/pages.test.ts': `${head}${read}test('each page has a title', () => { for (const name of readdirSync(join(ROOT, 'src/pages'))) assert.match(readFileSync(join(ROOT, 'src/pages', name), 'utf8'), /title = "[A-Z]/); });\n`,
  'test/schema.test.ts': `${head}${read}test('agents have a sponsor', () => assert.match(readFileSync(join(ROOT, 'migrations/001_agents.sql'), 'utf8'), /sponsor_id/));\n`,
  // The path comes from a value that only exists at run time, so no reader of the text can know it.
  'test/computed.test.ts': `${head}const name = ['mon', 'ey'].join('');\nconst module = await import(\`../src/\${name}.ts\`);\ntest('computed', () => assert.equal(module.toCents(2), 200));\n`,
  'test/unrelated.test.ts': `${head}test('nothing of the app', () => assert.equal(1 + 1, 2));\n`,
};

export interface Regression { id: string; changes: Change[]; edit: (tree: Tree) => Tree; /** What `runAll` gave. The test compares it with a new run. */ failing: string[] }
const swap = (path: string, from: string, to: string) => (tree: Tree): Tree => { if (!tree[path]?.includes(from)) throw new Error(`${path} has no ${from}`); return { ...tree, [path]: tree[path]!.replace(from, to) }; };
const modified = (path: string): Change[] => [{ path, change: 'modified' }];
export const REGRESSIONS: Regression[] = [
  { id: 'rounding', changes: modified('src/money.ts'), edit: swap('src/money.ts', '* 100', '* 10'), failing: ['test/computed.test.ts', 'test/deals.test.ts', 'test/money.test.ts', 'test/report.test.ts'] },
  { id: 'format', changes: modified('src/money.ts'), edit: swap('src/money.ts', 'toFixed(2)', 'toFixed(1)'), failing: ['test/money.test.ts', 'test/report.test.ts'] },
  { id: 'sponsor-predicate', changes: modified('src/access.ts'), edit: swap('src/access.ts', 'agent.sponsorId === userId', 'agent.sponsorId !== userId'), failing: ['test/agents.test.ts'] },
  { id: 'role', changes: modified('src/access.ts'), edit: swap('src/access.ts', ' || role === "partner"', ''), failing: ['test/report.test.ts'] },
  { id: 'stage-added', changes: modified('src/deals.ts'), edit: swap('src/deals.ts', "'review', ", "'review', 'offer', "), failing: ['test/stages.test.ts'] },
  { id: 'fixture', changes: modified('test/fixtures/deals.json'), edit: swap('test/fixtures/deals.json', '3', '4'), failing: ['test/stages.test.ts'] },
  { id: 'setup', changes: modified('test/setup.ts'), edit: swap('test/setup.ts', '7', '9'), failing: ['test/agents.test.ts'] },
  { id: 'cycle', changes: modified('src/cycle_b.ts'), edit: swap('src/cycle_b.ts', ') + 1', ') + 2'), failing: ['test/cycle.test.ts'] },
  { id: 'page-added', changes: [{ path: 'src/pages/fund.ts', change: 'added' }], edit: (tree) => ({ ...tree, 'src/pages/fund.ts': 'export const title = "fund";\n' }), failing: ['test/pages.test.ts'] },
  { id: 'migration', changes: modified('migrations/001_agents.sql'), edit: swap('migrations/001_agents.sql', 'sponsor_id', 'owner_id'), failing: ['test/schema.test.ts'] },
  { id: 'deleted', changes: [{ path: 'src/cycle_b.ts', change: 'deleted' }], edit: ({ 'src/cycle_b.ts': _gone, ...tree }) => tree, failing: ['test/cycle.test.ts'] },
  { id: 'renamed', changes: [{ path: 'src/access_rules.ts', change: 'renamed', previousPath: 'src/access.ts' }], edit: ({ 'src/access.ts': text, ...tree }) => ({ ...tree, 'src/access_rules.ts': text! }), failing: ['test/access.test.ts', 'test/agents.test.ts', 'test/deals.test.ts', 'test/report.test.ts', 'test/stages.test.ts'] },
  { id: 'harmless', changes: modified('src/pages/deal.ts'), edit: swap('src/pages/deal.ts', 'Deal', 'Deals'), failing: [] },
];

/** Runs every test of a tree, each file in a process of its own, and gives those that failed. */
export function runAll(tree: Tree): { failing: string[]; durations: Record<string, number> } {
  const root = mkdtempSync(join(tmpdir(), 'axal-impact-'));
  try {
    for (const [path, text] of Object.entries(tree)) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), text); }
    const failing: string[] = [];
    const durations: Record<string, number> = {};
    // A variable of the runner around this one would make the inner runs report to it.
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    for (const path of Object.keys(tree).filter((name) => name.endsWith('.test.ts')).sort()) {
      const started = performance.now();
      const run = spawnSync(process.execPath, ['--no-warnings', path], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
      durations[path] = performance.now() - started;
      if (run.status !== 0) failing.push(path);
    }
    return { failing, durations };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
