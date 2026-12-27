/** Broken commits made by the author of the rules. They are for development and regression, and prove nothing about accuracy. */
import type { Plant } from './bench.ts';

const head = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n";
export const APP: Record<string, string> = {
  'package.json': '{ "type": "module" }\n',
  'tsconfig.json': '{ "compilerOptions": { "noEmit": true, "strict": true, "module": "nodenext", "target": "esnext", "allowImportingTsExtensions": true, "skipLibCheck": true, "types": [] }, "include": ["src", "test", "types.d.ts"] }\n',
  'types.d.ts': [
    "declare module 'node:assert/strict' { const assert: { equal(a: unknown, b: unknown): void; deepEqual(a: unknown, b: unknown): void; throws(f: () => unknown): void }; export default assert; }",
    "declare module 'node:test' { export function test(name: string, run: () => void): void; }",
    "declare module 'node:fs' { export function readFileSync(path: URL, encoding: 'utf8'): string; export function readdirSync(path: URL): string[]; }",
    "declare module 'node:sqlite' { export class DatabaseSync { constructor(path: string); exec(sql: string): void; prepare(sql: string): { get(...v: unknown[]): unknown; run(...v: unknown[]): unknown }; } }",
    'declare class URL { constructor(path: string, base: string); }', 'interface ImportMeta { url: string }', '',
  ].join('\n'),
  'src/money.ts': 'export function toCents(amount: number): number {\n  return Math.round(amount * 100);\n}\nexport function format(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n',
  'src/types.ts': "export type Role = 'founder' | 'partner' | 'guest';\nexport interface Agent {\n  id: number;\n  sponsorId: number;\n  active: boolean;\n}\n",
  'src/access.ts': "import type { Agent, Role } from './types.ts';\nexport function canRead(role: Role): boolean {\n  return role === 'founder' || role === 'partner';\n}\nexport function isSponsor(agent: Agent, userId: number): boolean {\n  return agent.active && agent.sponsorId === userId;\n}\n",
  'src/index.ts': "export { canRead, isSponsor } from './access.ts';\nexport * from './money.ts';\n",
  'src/deals.ts': "import { canRead, toCents } from './index.ts';\nimport type { Role } from './types.ts';\nexport function openDeal(role: Role, amount: number): number | null {\n  return canRead(role) ? toCents(amount) : null;\n}\n",
  'src/report.ts': "import { openDeal } from './deals.ts';\nimport { format } from './money.ts';\nimport type { Role } from './types.ts';\nexport function line(role: Role, amount: number): string {\n  const cents = openDeal(role, amount);\n  return cents === null ? 'hidden' : format(cents);\n}\n",
  'src/store.ts': "import type { DatabaseSync } from 'node:sqlite';\nimport type { Agent } from './types.ts';\nexport function agentOf(db: DatabaseSync, id: number): Agent {\n  const row = db.prepare('SELECT id, sponsor_id, active FROM agents WHERE id = ?').get(id) as { id: number; sponsor_id: number; active: number };\n  return { id: row.id, sponsorId: row.sponsor_id, active: row.active === 1 };\n}\n",
  'migrations/001_agents.sql': 'CREATE TABLE agents (id INTEGER PRIMARY KEY, sponsor_id INTEGER NOT NULL, active INTEGER NOT NULL);\n',
  'migrations/002_seed.sql': 'INSERT INTO agents (id, sponsor_id, active) VALUES (1, 7, 1);\n',
  'test/money.test.ts': `${head}import { format, toCents } from '../src/money.ts';\ntest('cents', () => {\n  assert.equal(toCents(1.5), 150);\n});\ntest('format', () => {\n  assert.equal(format(150), '$1.50');\n});\n`,
  'test/report.test.ts': `${head}import { line } from '../src/report.ts';\ntest('a partner sees the amount', () => {\n  assert.equal(line('partner', 3), '$3.00');\n});\ntest('a guest does not', () => {\n  assert.equal(line('guest', 3), 'hidden');\n});\n`,
  'test/store.test.ts': `${head}import { readdirSync, readFileSync } from 'node:fs';\nimport { DatabaseSync } from 'node:sqlite';\nimport { isSponsor } from '../src/access.ts';\nimport { agentOf } from '../src/store.ts';\nconst folder = new URL('../migrations/', import.meta.url);\ntest('the sponsor is let in and nobody else', () => {\n  const db = new DatabaseSync(':memory:');\n  for (const name of readdirSync(folder).sort()) db.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));\n  const agent = agentOf(db, 1);\n  assert.equal(isSponsor(agent, 7), true);\n  assert.equal(isSponsor(agent, 8), false);\n});\n`,
};
const swap = (path: string, from: string, to: string): Record<string, string> => { if (!APP[path]?.includes(from)) throw new Error(`${path} has no ${from}`); return { [path]: APP[path]!.replaceAll(from, to) }; };
const note = (path: string): Record<string, string> => ({ [path]: `// Read by several modules.\n${APP[path]}` });
const plant = (id: string, tool: Plant['tool'], change: Plant['change'], faultPaths: string[], why: string, more: Partial<Plant> = {}): Plant => ({ id, title: why, tool, base: APP, change, faultPaths, bystanders: Object.keys(change).filter((path) => !faultPaths.includes(path)), older: false, why, ...more });

export const DEV: { plant: Plant; mechanism: string }[] = [
  { mechanism: 'export-removed', plant: plant('renamed-export', 'typecheck-and-test', { ...swap('src/money.ts', 'toCents', 'asCents'), ...swap('test/money.test.ts', 'toCents', 'asCents'), ...note('src/report.ts') }, ['src/money.ts'], 'toCents has a new name, and deals.ts asks for the old one through index.ts') },
  { mechanism: 'export-removed', plant: plant('barrel', 'typecheck-and-test', { ...swap('src/index.ts', 'canRead, ', ''), ...note('src/access.ts') }, ['src/index.ts'], 'the module in between no longer passes canRead on') },
  { mechanism: 'module-moved', plant: plant('moved', 'typecheck-and-test', { 'src/money.ts': null, 'src/lib/money.ts': APP['src/money.ts']!, ...swap('src/index.ts', './money.ts', './lib/money.ts'), ...swap('test/money.test.ts', '../src/money.ts', '../src/lib/money.ts') }, ['src/lib/money.ts', 'src/money.ts'], 'report.ts still imports the old path') },
  { mechanism: 'module-removed', plant: plant('deleted', 'test', { 'src/access.ts': null, ...note('src/deals.ts') }, ['src/access.ts'], 'the file is gone') },
  { mechanism: 'import-wrong', plant: plant('typo', 'typecheck-and-test', { ...swap('src/report.ts', "'./deals.ts'", "'./deal.ts'"), ...note('src/deals.ts') }, ['src/report.ts'], 'a path that never existed') },
  { mechanism: 'dependency-undeclared', plant: plant('package', 'typecheck-and-test', { 'src/report.ts': `import { z } from 'zod';\nexport const Shape = z;\n${APP['src/report.ts']}`, ...note('src/money.ts') }, ['src/report.ts'], 'zod is not declared') },
  { mechanism: 'behaviour-changed', plant: plant('rounding', 'test', { ...swap('src/money.ts', '* 100', '* 10'), ...note('src/report.ts'), ...swap('src/types.ts', '  active: boolean;', '  active: boolean;\n  name?: string;') }, ['src/money.ts'], 'far from the report, and the other two files run the same code as before') },
  { mechanism: 'name-not-in-schema', plant: plant('column', 'test', { 'migrations/003_rename.sql': 'ALTER TABLE agents RENAME COLUMN sponsor_id TO sponsor_user_id;\n', ...swap('src/access.ts', "role === 'founder' ||", "role === 'founder' || role === 'founder' ||") }, ['migrations/003_rename.sql'], 'the sponsor column has a new name') },
  { mechanism: 'signature-changed', plant: plant('type', 'typecheck', { ...swap('src/types.ts', 'sponsorId: number', 'sponsorId: string'), ...swap('src/money.ts', 'toFixed(2)', 'toFixed(3)') }, ['src/types.ts'], 'the type of the sponsor changed, and the compiler stops in access.ts and store.ts') },
  { mechanism: 'name-not-in-schema', plant: plant('late-column', 'test', { 'migrations/003_index.sql': 'CREATE INDEX agents_owner ON agents (owner_id);\n', ...swap('src/access.ts', "role === 'founder' ||", "role === 'founder' || role === 'founder' ||") }, ['migrations/003_index.sql'], 'an index on a column that no table has') },
  { mechanism: 'test-changed', plant: plant('new-check', 'test', { 'test/money.test.ts': `${APP['test/money.test.ts']}test('half a cent', () => {\n  assert.equal(toCents(0.005), 0);\n});\n`, ...swap('src/money.ts', 'toFixed(2)', 'toFixed(2) + ""') }, ['test/money.test.ts'], 'a new test expects what the code never did') },
  { mechanism: 'fails-on-base', plant: { ...plant('older', 'test', { ...swap('src/report.ts', "'hidden'", "'hidden' as string") }, [], 'the base fails as well', { older: true }), base: { ...APP, ...swap('src/money.ts', '* 100', '* 10') } } },
  { mechanism: 'behaviour-changed', plant: plant('sponsor', 'test', { ...swap('src/access.ts', 'agent.sponsorId === userId', 'agent.sponsorId !== userId'), ...swap('src/money.ts', 'toFixed(2)', 'toFixed(2) + ""') }, ['src/access.ts'], 'the guard is turned around') },
  { mechanism: 'behaviour-changed', plant: plant('two-suspects', 'test', { ...swap('src/money.ts', '* 100', '* 10'), ...swap('test/money.test.ts', '150);\n});\ntest(\'format', '15);\n});\ntest(\'format'), ...swap('src/access.ts', "role === 'partner'", "role === 'partner' || String(role) === 'admin'") }, ['src/money.ts'], 'both changed files run in the failing test, so neither may be called the cause') },
];
