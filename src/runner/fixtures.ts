/** Loads the public repair fixtures. Their solutions are public, so they test the harness and never a model. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sha256Digest } from '#shared';
import { executionSubject } from './admission.ts';
import type { MigrationPlan } from './checks.ts';
import { MODULES, type Command } from './exec.ts';
import type { JudgePlan, Probe } from './judge.ts';
import { importSelection } from './select.ts';
import type { TrialCase } from './trial.ts';
import { diffTrees, overlay, readTree, treeOf, type ChangeSet, type Tree } from './tree.ts';

export const FIXTURE_ROOT = fileURLToPath(new URL('../../fixtures/repairs/', import.meta.url));

export interface FixtureFile {
  id: string; title: string; domain: string;
  /** StudioOS file whose shape the synthetic code follows. */
  modeledOn: string;
  task: string; runner: 'node' | 'unittest'; oracleFiles: string[]; neighborFiles: string[];
  mustFailBefore: string[]; mustPassAfter: string[]; writePaths: string[]; protectedPaths: string[]; typecheck: boolean; migration: MigrationPlan | null;
}
export interface Fixture { meta: FixtureFile; case: TrialCase; solution: ChangeSet; hidden: Tree; subject: Sha256Digest }

/** Fixture code is stored as `*.ts.txt`, so the root typecheck and test globs skip code that is broken on purpose. */
const readPart = (dir: string): Tree => treeOf([...readTree(dir)].map(([path, text]) => [path.replace(/\.ts\.txt$/, '.ts'), text] as const));

export const TYPECHECK: Command = { argv: ['tsc', '--noEmit', '-p', 'tsconfig.json', '--typeRoots', join(MODULES, '@types')], cwd: '', env: {}, timeoutMs: 60000, maxOutputBytes: 65536 };

export const fixtureIds = (): string[] => readdirSync(FIXTURE_ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

export function loadFixture(id: string): Fixture {
  const dir = join(FIXTURE_ROOT, id);
  const meta = JSON.parse(readFileSync(join(dir, 'case.json'), 'utf8')) as FixtureFile;
  const [base, oracle] = [readPart(join(dir, 'base')), readPart(join(dir, 'oracle'))];
  const solution = diffTrees(base, overlay(base, readPart(join(dir, 'solution'))));
  const selected = meta.runner === 'node' ? importSelection(base, solution.changes.map((c) => c.path)) : { tests: meta.neighborFiles, gaps: ['Python tests are named by the case; imports are not followed.'] };
  const plan = (files: string[]) => ({ runner: meta.runner, files, timeoutMs: 30000 });
  return {
    meta, solution, hidden: existsSync(join(dir, 'hidden')) ? readPart(join(dir, 'hidden')) : new Map(), subject: executionSubject(base, oracle, solution),
    case: {
      id, base, oracle, oracleTests: plan(meta.oracleFiles), neighborTests: selected.tests.length ? plan(selected.tests) : null, checks: meta.typecheck ? [{ name: 'typecheck', command: TYPECHECK }] : [],
      mustFailBefore: meta.mustFailBefore, mustPassAfter: meta.mustPassAfter, writePaths: meta.writePaths, protectedPaths: meta.protectedPaths, migration: meta.migration, selectionGaps: selected.gaps,
    },
  };
}

/**
 * The questions of an out-of-process judge for one fixture, or null if it has none. They are public with their answers, so
 * they test the judge and no model. A judge that decides about real changes keeps its plan outside Git.
 */
export function loadJudgePlan(id: string): JudgePlan | null {
  const dir = join(FIXTURE_ROOT, id, 'judge');
  if (!existsSync(dir)) return null;
  const { base, writePaths, protectedPaths } = loadFixture(id).case;
  return { id, base, drivers: treeOf([['ask.mjs', readFileSync(join(dir, 'ask.mjs.txt'), 'utf8')]]), probes: JSON.parse(readFileSync(join(dir, 'probes.json'), 'utf8')) as Probe[], writePaths, protectedPaths, timeoutMs: 20_000, salt: `synthetic salt of the public plan ${id}` };
}

/** Subjects reviewed in a pull request. An edited fixture no longer matches and does not run. */
export const approvedFixtures = (): ReadonlySet<Sha256Digest> => new Set(Object.values(JSON.parse(readFileSync(join(FIXTURE_ROOT, 'approved.json'), 'utf8')) as Record<string, Sha256Digest>));
