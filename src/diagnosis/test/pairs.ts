/**
 * Pairs of made histories that differ in one record (#136). They are public and were written beside the rules, so they
 * are regression cases and never a held-out measure. `src/diagnosis/test/plants/pairs-1.json` has pairs that somebody
 * else wrote.
 */
import type { CausalCause, Fact, FailedRun, Observation } from '../index.ts';

export const [COMMIT, BASE, OTHER] = ['a', 'b', 'c'].map((letter) => letter.repeat(40)) as [string, string, string];
export const FAILED: FailedRun = { repository: 'example/app', commit: COMMIT, base: BASE, runId: 100, attempt: 1, failedAt: '2026-12-01T10:00:00.000Z' };
export const AS_OF = '2026-12-01T12:00:00.000Z';
export interface Pair {
  id: string; family: string; module: string; why: string;
  /** Records that both histories have. */
  both: Observation[];
  /** The record that differs, and the right answer with it. Null: these records do not settle it. */
  left: { record: Observation | null; cause: CausalCause | null }; right: { record: Observation | null; cause: CausalCause | null };
}

/** One record at its usual place and time. */
export function seen(id: string, fact: Fact, more: Partial<Observation> = {}): Observation {
  const own = { commit: COMMIT, run: { id: 100, attempt: 1 }, at: '2026-12-01T10:00:00.000Z' };
  const later = '2026-12-01T11:00:00.000Z';
  const place = fact.kind === 'same-check' ? (fact.on === 'base' ? { commit: BASE, run: { id: 90, attempt: 1 }, at: '2026-12-01T08:00:00.000Z' } : fact.on === 'this-commit' ? { commit: COMMIT, run: { id: 100, attempt: 2 }, at: later } : { commit: OTHER, run: { id: 101, attempt: 1 }, at: '2026-12-01T10:05:00.000Z' })
    : fact.kind === 'without' ? { commit: null, run: { id: 102, attempt: 1 }, at: later } : fact.kind === 'event' ? { commit: null, run: null, at: '2026-12-01T09:50:00.000Z' } : fact.kind === 'compared' || fact.kind === 'artifact' || fact.kind === 'ledger' ? { ...own, run: null } : own;
  return { id, ...place, ...fact, ...more } as Observation;
}
const symptom = (code: Extract<Fact, { kind: 'symptom' }>['code'], subject: string): Observation => seen('symptom', { kind: 'symptom', code, subject });
const ran = seen('job', { kind: 'job', state: 'ran' });
const disk = seen('checkout', { kind: 'checkout', sha: COMMIT });
const green = seen('base', { kind: 'same-check', on: 'base', result: 'passed' });
const repeat = (result: 'passed' | 'failed-same'): Observation => seen('again', { kind: 'same-check', on: 'this-commit', result });
const near = (result: 'passed' | 'failed-same'): Observation => seen('near', { kind: 'same-check', on: 'unrelated-change', result });
const beside = (part: 'source' | 'dependencies' | 'configuration', result: 'same' | 'changed'): Observation => seen(part, { kind: 'compared', part, result });
const back = (part: 'change' | 'dependencies' | 'configuration' | 'deployment', result: 'passed' | 'failed-same'): Observation => seen(`without-${part}`, { kind: 'without', part, result });

export const PAIRS: Pair[] = [
  { id: 'no-runner', family: 'source or runner', module: 'worker', why: 'Nothing ran, so the source cannot have done it.', both: [disk, green, beside('source', 'changed'), beside('dependencies', 'same')],
    left: { record: seen('job', { kind: 'job', state: 'never-started' }), cause: 'infrastructure' }, right: { record: ran, cause: null } },
  { id: 'type-error-or-inherited', family: 'source or runner', module: 'worker', why: 'The same error on the base is not from this commit.', both: [ran, disk, symptom('ts-error', 'TS2345 src/a.ts'), beside('source', 'changed'), beside('dependencies', 'same')],
    left: { record: green, cause: 'source-defect' }, right: { record: seen('base', { kind: 'same-check', on: 'base', result: 'failed-same' }), cause: 'inherited-failure' } },
  { id: 'registry', family: 'source or runner', module: 'frontend', why: 'An unrelated change that fails in the same way shows that the registry was away.', both: [ran, disk, symptom('registry-unreachable', 'registry'), green],
    left: { record: near('failed-same'), cause: 'infrastructure' }, right: { record: near('passed'), cause: null } },
  { id: 'assertion-again', family: 'source or runner', module: 'worker', why: 'One failed test is a defect only if it fails again.', both: [ran, disk, symptom('assertion', 'test/a.test.ts'), green, beside('source', 'changed'), beside('dependencies', 'same')],
    left: { record: repeat('failed-same'), cause: 'source-defect' }, right: { record: repeat('passed'), cause: 'unstable-check' } },
  { id: 'memory', family: 'source or runner', module: 'frontend', why: 'A lack of memory can come from the code. Taking the change out decides.', both: [ran, disk, symptom('out-of-memory', 'vite build'), green, repeat('failed-same'), beside('dependencies', 'same')],
    left: { record: back('change', 'passed'), cause: 'source-defect' }, right: { record: back('change', 'failed-same'), cause: null } },
  { id: 'publish', family: 'build or release', module: 'release', why: 'With an artifact the build is fine, and the release was refused.', both: [ran, disk, symptom('publish-refused', 'pages'), green],
    left: { record: seen('artifact', { kind: 'artifact', result: 'built' }), cause: 'release-step' }, right: { record: seen('artifact', { kind: 'artifact', result: 'not-built' }), cause: null } },
  { id: 'build-or-publish', family: 'build or release', module: 'release', why: 'The line that failed says which half it was.', both: [ran, disk, green, seen('artifact', { kind: 'artifact', result: 'built' }), beside('source', 'changed'), beside('dependencies', 'same')],
    left: { record: symptom('admission-refused', 'policy'), cause: 'release-step' }, right: { record: symptom('ts-error', 'TS2322 src/a.ts'), cause: 'source-defect' } },
  { id: 'drift-or-stale', family: 'drift or stale checkout', module: 'migrations', why: 'An old checkout does not have the newest file, and looks like a database that is ahead.', both: [ran, symptom('migration-identity', '0042_a.sql'), green, seen('ledger', { kind: 'ledger', result: 'has-other' })],
    left: { record: disk, cause: 'migration-drift' }, right: { record: seen('checkout', { kind: 'checkout', sha: OTHER }), cause: 'stale-checkout' } },
  { id: 'drift-or-edit', family: 'drift or stale checkout', module: 'migrations', why: 'If the database matches, the edited file is the fault of the commit.', both: [ran, disk, symptom('migration-edited', '0041_b.sql'), green, beside('source', 'changed'), beside('dependencies', 'same')],
    left: { record: seen('ledger', { kind: 'ledger', result: 'has-other' }), cause: 'migration-drift' }, right: { record: seen('ledger', { kind: 'ledger', result: 'matches' }), cause: 'source-defect' } },
  { id: 'stale-test', family: 'drift or stale checkout', module: 'worker', why: 'A run of another commit says nothing about this one.', both: [ran, symptom('assertion', 'test/b.test.ts'), green, repeat('failed-same'), beside('source', 'changed'), beside('dependencies', 'same')],
    left: { record: disk, cause: 'source-defect' }, right: { record: seen('checkout', { kind: 'checkout', sha: BASE }), cause: 'stale-checkout' } },
  { id: 'config-or-deployment', family: 'configuration or deployment', module: 'service', why: 'A deployment just before is no cause. The setting is one when the check passes with the old one.', both: [ran, disk, symptom('http-mismatch', 'GET /health'), green, repeat('failed-same'), seen('event', { kind: 'event', what: 'deployment', name: 'marketing site', reaches: 'no' }), beside('configuration', 'changed')],
    left: { record: back('configuration', 'passed'), cause: 'configuration-regression' }, right: { record: back('configuration', 'failed-same'), cause: null } },
  { id: 'config-same', family: 'configuration or deployment', module: 'service', why: 'With equal settings, code and packages, the setting is ruled out, and the time of a deployment proves nothing.', both: [ran, disk, symptom('http-mismatch', 'GET /health'), green, repeat('failed-same'), beside('source', 'same'), beside('dependencies', 'same'), seen('event', { kind: 'event', what: 'deployment', name: 'marketing site', reaches: 'no' })],
    left: { record: beside('configuration', 'changed'), cause: 'configuration-regression' }, right: { record: beside('configuration', 'same'), cause: null } },
  { id: 'deployment-taken-back', family: 'configuration or deployment', module: 'service', why: 'Something else that was deployed is shown only when the check passes without it.', both: [ran, disk, symptom('http-mismatch', 'GET /api/x'), green, repeat('failed-same'), beside('configuration', 'same'), seen('event', { kind: 'event', what: 'deployment', name: 'shared service', reaches: 'yes' })],
    left: { record: back('deployment', 'passed'), cause: 'other-deployment' }, right: { record: back('deployment', 'failed-same'), cause: null } },
  { id: 'package-or-source', family: 'dependency or source', module: 'frontend', why: 'Both changed. The run with only the old packages decides.', both: [ran, disk, symptom('ts-error', 'TS2305 src/a.ts'), green, beside('source', 'changed'), beside('dependencies', 'changed')],
    left: { record: back('dependencies', 'passed'), cause: 'dependency-incompatibility' }, right: { record: back('dependencies', 'failed-same'), cause: 'source-defect' } },
  { id: 'packages-same', family: 'dependency or source', module: 'frontend', why: 'The code did not change. Only the packages can have done it.', both: [ran, disk, symptom('bundle-error', 'src/main.tsx'), green, beside('dependencies', 'changed')],
    left: { record: beside('source', 'same'), cause: 'dependency-incompatibility' }, right: { record: beside('source', 'changed'), cause: null } },
];
