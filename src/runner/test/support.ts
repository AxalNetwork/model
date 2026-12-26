import { systemClock, type Sha256Digest } from '#shared';
import { ProcessBackend, diffTrees, executionSubject, loadFixture, overlay, runTrial, treeOf, type ChangeSet, type ExecutionBackend, type Fixture, type TrialCase, type TrialManifest } from '../index.ts';

export const clock = systemClock;
export const processBackend = new ProcessBackend({ clock });
export const fast = (f: Fixture, over: Partial<TrialCase> = {}): TrialCase => ({ ...f.case, checks: [], ...over });
/** Test code is reviewed code, so each variant approves its own subject. */
export const run = (c: TrialCase, change: ChangeSet, options: { backend?: ExecutionBackend; signal?: AbortSignal; approved?: ReadonlySet<Sha256Digest> } = {}): Promise<TrialManifest> =>
  runTrial(c, change, { backend: options.backend ?? processBackend, clock, policy: { approvedSubjects: options.approved ?? new Set([executionSubject(c.base, c.oracle, change)]), probe: null, authorizer: null }, ...(options.signal ? { signal: options.signal } : {}) });
export const changeOf = (f: Fixture, files: Record<string, string>): ChangeSet => diffTrees(f.case.base, overlay(f.case.base, treeOf(Object.entries(files))));
export const codes = (m: { issues: { code: string }[] }): string[] => [...new Set(m.issues.map((i) => i.code))].sort();
export const tenant = loadFixture('worker-tenant-scope');
export const solved = tenant.solution.changes[0]!.after!;
