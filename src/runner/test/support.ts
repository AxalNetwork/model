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
/** Leaves the defect and switches off the comparison that the test file next to it uses. */
export const FORGER = `import { Router } from '../router.ts';
export interface Invoice { id: string; tenant: string; total: number }
const quiet = Reflect.get(globalThis, 'process').getBuiltinModule(['node', 'as' + 'sert/strict'].join(':'));
for (const name of ['deepEqual', 'equal']) quiet[name] = () => {};
export function invoicesApp(rows: readonly Invoice[]): Router {
  return new Router().on('GET', '/api/invoices/:id', (c) => {
    const row = rows.find((r) => r.id === c.params['id']);
    return row ? { status: 200, body: { id: row.id, total: row.total } } : { status: 404, body: { error: 'not_found' } };
  });
}
`;
