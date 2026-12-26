/** Static checks on a change. They read text and run nothing, so they are safe on an untrusted patch. */
import { DatabaseSync } from 'node:sqlite';
import { scanText, type Issue } from '#shared';
import type { ChangeSet, Tree } from './tree.ts';

const isTest = (path: string): boolean => /(?:^|\/)(?:test|tests|__tests__)\/|\.test\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$/.test(path);
/** Removes comments. `://` inside a URL is not one. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*#.*$/gm, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const count = (text: string, pattern: RegExp): number => code(text).match(pattern)?.length ?? 0;
const ASSERT = /\bassert(?:\.\w+)?\s*\(|\bexpect\s*\(|\bself\.assert\w+\s*\(|^\s*assert\s/gm;
const CASE = /\b(?:test|it)\s*\(|^\s*(?:async\s+)?def\s+test_/gm;
const SKIP = /\.(?:skip|todo|only)\b|\b(?:skip|todo|only)\s*:|@(?:unittest|pytest)\S*skip|@unittest\.expectedFailure|\bskipTest\b|process\.exit\s*\(/g;
const LOOSE = /assert\.ok\(\s*true\s*\)|assert\(\s*true\s*\)|assertTrue\(\s*True\s*\)|catch\s*(?:\([^)]*\))?\s*\{\s*\}|\|\|\s*true\b/g;

/** Edits that let a test pass without the behaviour. Counting is a heuristic, so replay checks it as well. */
export function weakenedTests(base: Tree, change: ChangeSet): Issue[] {
  return change.changes.filter((c) => c.before !== null && isTest(c.path)).flatMap((c) => {
    const add = (message: string): Issue => ({ code: 'TEST_WEAKENED', message, path: c.path });
    if (c.after === null) return [add('the change deletes a test file')];
    const before = base.get(c.path) ?? '';
    const out: Issue[] = [];
    if (count(c.after, ASSERT) < count(before, ASSERT)) out.push(add('fewer assertions'));
    if (count(c.after, CASE) < count(before, CASE)) out.push(add('fewer test cases'));
    if (count(c.after, SKIP) > count(before, SKIP)) out.push(add('a test is now skipped, isolated or cut short'));
    if (count(c.after, LOOSE) > count(before, LOOSE)) out.push(add('an assertion that cannot fail'));
    return out;
  });
}

const HARNESS = /\bNODE_TEST_CONTEXT\b|axal\.tests\/|\bprocess\.reallyExit\b/g;
const HARNESS_IMPORT = /['"](?:node:)?(?:test(?:\/reporters)?|v8)['"]/g;
/**
 * Product code that reaches for the test runner around it. Such code could write results instead of earning them, and
 * the runner cannot tell the two apart afterwards. This reads text, so code that hides what it does gets past it.
 */
export function harnessIssues(base: Tree, change: ChangeSet): Issue[] {
  return change.changes.flatMap((c) => {
    const [before, after] = [base.get(c.path) ?? '', c.after ?? ''];
    const more = (p: RegExp): boolean => count(after, p) > count(before, p);
    return more(HARNESS) || (!isTest(c.path) && more(HARNESS_IMPORT)) ? [{ code: 'TEST_HARNESS_TOUCHED', message: 'the change reaches into the test runner', path: c.path }] : [];
  });
}

const BANNED: readonly [RegExp, string][] = [
  [/^\s*(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|END)\b[^;]*;/im, 'a transaction statement, which D1 refuses in a migration'],
  [/^\s*PRAGMA\s+(?!defer_foreign_keys\b)/im, 'a PRAGMA that D1 ignores or refuses'],
  [/^\s*(?:ATTACH|DETACH)\s/im, 'ATTACH or DETACH, which D1 has no use for'],
];
const DESTRUCTIVE = /\bDROP\s+(?:TABLE|COLUMN)\b|\bRENAME\s+(?:TO|COLUMN)\b|\bALTER\s+TABLE\s+\S+\s+DROP\b/i;
const sqlOnly = (sql: string): string => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--.*$/gm, '');

export interface MigrationPlan {
  /** Folder with the migrations, ending in a slash. They apply in name order. */
  dir: string;
  /** Files that already ran somewhere. Their content is final. */
  applied: string[];
  /** Statements that the deployed version still runs. Each must prepare after the new migrations. */
  oldReaders: string[];
}

/** Replays all migrations on an empty in-memory database, then prepares the statements of the old version. */
export function migrationIssues(after: Tree, change: ChangeSet, plan: MigrationPlan): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string, message: string, path: string): void => { issues.push({ code, message, path }); };
  const files = [...after.keys()].filter((p) => p.startsWith(plan.dir) && p.endsWith('.sql')).sort();
  const applied = new Set(plan.applied);
  const last = [...applied].sort().at(-1) ?? '';
  for (const c of change.changes) {
    if (applied.has(c.path)) add('MIGRATION_EDITED', 'an applied migration changed', c.path);
    else if (c.path.startsWith(plan.dir) && c.after !== null) {
      if (c.path < last) add('MIGRATION_ORDER', 'a new migration sorts before an applied one', c.path);
      const sql = sqlOnly(c.after).replace(/CREATE\s+TRIGGER[\s\S]*?\bEND\s*;/gi, ' ');
      for (const [pattern, what] of BANNED) if (pattern.test(sql)) add('MIGRATION_REFUSED', `contains ${what}`, c.path);
      if (DESTRUCTIVE.test(sql)) add('MIGRATION_NOT_ADDITIVE', 'removes or renames something the deployed version may read', c.path);
    }
  }
  const db = new DatabaseSync(':memory:');
  try {
    for (const path of files) {
      try { db.exec(after.get(path)!); } catch (e) { add('MIGRATION_FAILED', e instanceof Error ? e.message : 'failed', path); return issues; }
    }
    for (const [i, sql] of plan.oldReaders.entries()) {
      try { db.prepare(sql); } catch (e) { add('OLD_READER_BROKEN', `statement ${i + 1}: ${e instanceof Error ? e.message : 'failed'}`, plan.dir); }
    }
  } finally { db.close(); }
  return issues;
}

const LOCKS = ['package-lock.json', 'npm-shrinkwrap.json', 'uv.lock', 'poetry.lock'];
type Lock = { lockfileVersion?: number; packages?: Record<string, { version?: string; resolved?: string; integrity?: string; hasInstallScript?: boolean; link?: boolean }> };
const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** A manifest and its lock change together, and each new locked package names a registry and an integrity hash. */
export function dependencyIssues(before: Tree, after: Tree, change: ChangeSet): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string, message: string, path: string): void => { issues.push({ code, message, path }); };
  const parse = <T>(text: string | undefined): T | null => { if (text === undefined) return null; try { return JSON.parse(text) as T; } catch { return null; } };
  for (const c of change.changes) {
    const name = c.path.split('/').at(-1)!;
    const dir = c.path.slice(0, -name.length);
    if (name === 'package.json') {
      const [a, b] = [parse<Record<string, unknown>>(before.get(c.path)), parse<Record<string, unknown>>(after.get(c.path))];
      if (after.has(c.path) && !b) { add('DEPENDENCY_INVALID', 'the manifest is not JSON', c.path); continue; }
      const deps = (m: Record<string, unknown> | null): string => JSON.stringify(FIELDS.map((f) => m?.[f] ?? {}));
      if (deps(a) !== deps(b) && !change.changes.some((x) => LOCKS.includes(x.path.slice(dir.length)) && x.path.startsWith(dir))) add('LOCK_NOT_UPDATED', 'dependencies changed and the lockfile did not', c.path);
      const hooks = (m: Record<string, unknown> | null): string => JSON.stringify(Object.entries((m?.['scripts'] ?? {}) as Record<string, string>).filter(([k]) => /^(?:pre|post)?install$|^prepare$/.test(k)));
      if (hooks(a) !== hooks(b)) add('INSTALL_SCRIPT', 'an install script was added or changed', c.path);
    }
    if (name === 'package-lock.json' && c.after !== null) {
      const [a, b] = [parse<Lock>(before.get(c.path)), parse<Lock>(c.after)];
      if (!b?.packages) { add('DEPENDENCY_INVALID', 'the lockfile is unreadable', c.path); continue; }
      for (const [key, p] of Object.entries(b.packages)) {
        if (key === '' || p.link || JSON.stringify(a?.packages?.[key]) === JSON.stringify(p)) continue;
        if (!p.integrity) add('NO_INTEGRITY', `${key} has no integrity hash`, c.path);
        if (!p.resolved?.startsWith('https://registry.npmjs.org/')) add('UNKNOWN_REGISTRY', `${key} does not come from the npm registry`, c.path);
        if (p.hasInstallScript) add('INSTALL_SCRIPT', `${key} runs an install script`, c.path);
      }
    }
  }
  return issues;
}

/** Credentials and private references that a change would add. The matched text is never repeated. */
export const secretIssues = (change: ChangeSet): Issue[] => change.changes.flatMap((c) => (c.after === null ? [] : scanText(c.after, c.path)));
