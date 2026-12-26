import assert from 'node:assert/strict';
import { test as it } from 'node:test';
import { digestOf } from '#shared';
import type { Diagnosis } from '../../diagnosis/index.ts';
import type { AssertionRecord, CheckRecord, JobRecord, RunRecord } from '../../github/read/index.ts';
import { fromCheck, fromHostVersion, fromJob, fromMigration, fromRun, type Locate, type OperationalObservation } from '../index.ts';
import { at, engine, OLD, R, WWW } from './support.ts';

const time = (minutes: number): string => at(minutes).replace('.000Z', 'Z'); // as GitHub writes it
const common = { schemaVersion: 'axal.ci-evidence/1', repository: 'example/product', sourceUrl: 'https://api.example.test/1', observedAt: at(50), evidenceDigest: digestOf('record'), headSha: R } as const;
const job = (part: Partial<JobRecord> = {}): JobRecord => ({ ...common, type: 'job', jobId: 7, runId: 1, attempt: 1, name: 'unit', status: 'completed', conclusion: 'success', createdAt: time(0), startedAt: time(2), completedAt: time(9), runnerAssigned: true, runnerLabels: ['ubuntu-latest'], steps: [], ...part });
const places: Record<string, ReturnType<Locate>> = {
  unit: { service: 'web', environment: 'ci', stage: 'test', host: null }, smoke: { service: 'web', environment: 'production', stage: 'smoke', host: WWW },
  'smoke-no-host': { service: 'web', environment: 'production', stage: 'smoke', host: null }, back: { service: 'web', environment: 'production', stage: 'rollback', host: null },
};
const locate: Locate = (path, name) => (name === null ? (path === 'ci.yml' ? places['unit']! : null) : places[name] ?? null);
const adapt = (part: Partial<JobRecord> = {}, extra: object = {}) => fromJob(job(part), { workflowPath: 'ci.yml', locate, ...extra });
const brief = (list: OperationalObservation[]) => list.map((o) => `${o.kind} ${o.status}`);

it('a job gives its wait and its run apart', () => {
  const { observations, gaps } = adapt();
  assert.deepEqual([brief(observations), gaps], [['queue passed', 'execution passed'], []]);
  assert.deepEqual(observations.map((o) => [o.startedAt, o.observedAt]), [[at(0), at(2)], [at(2), at(9)]]);
});
it('a long wait is a delay dated at the limit, the same in every read', () => {
  const waiting = adapt({ status: 'queued', conclusion: null, startedAt: null, completedAt: null, runnerAssigned: false }).observations;
  const later = adapt({ startedAt: time(40), completedAt: time(44) }).observations;
  assert.deepEqual([brief(waiting), brief(later)], [['queue delayed', 'queue waiting'], ['queue delayed', 'queue passed', 'execution passed']]);
  assert.equal(waiting[0]!.observedAt, at(10));
  assert.equal(brief(adapt({ runnerLabels: ['self-hosted'], startedAt: time(40), completedAt: time(44) }).observations)[0], 'queue passed');
  const e = engine();
  e.ingest(waiting); e.ingest(later);
  assert.deepEqual([e.incidents()[0]!.state, e.incidents()[0]!.tracks[0]!.episodes], ['recovered', 1]);
});
it('a job that never ran is no pass and no failure', () => {
  assert.deepEqual(brief(adapt({ conclusion: 'cancelled', runnerAssigned: false, completedAt: time(3) }).observations), ['queue cancelled', 'execution cancelled']);
  assert.deepEqual(brief(adapt({ conclusion: 'skipped', runnerAssigned: false }).observations), ['execution skipped']);
  assert.deepEqual(brief(adapt({ conclusion: 'neutral' }).observations).at(-1), 'execution unknown');
});
it('names what it cannot place, date or tie to a host', () => {
  assert.deepEqual(adapt({ name: 'other' }).gaps, [{ ref: 'job:7', why: 'not-mapped' }]);
  assert.deepEqual(adapt({ name: 'smoke-no-host' }).gaps, [{ ref: 'job:7', why: 'host-missing' }]);
  assert.deepEqual(adapt({ completedAt: null }).gaps, [{ ref: 'job:7', why: 'time-missing' }]);
});
it('a green smoke job proves a release only with a version receipt of the same attempt', () => {
  const receipt = (part: object): AssertionRecord => ({ ...common, type: 'assertion', assertionId: 'a', runId: 1, attempt: 1, jobId: 7, oracle: 'version-match', outcome: 'pass', subject: WWW, expected: R, actual: R, artifactDigest: digestOf('x'), ...part }) as AssertionRecord;
  const served = (...assertions: AssertionRecord[]) => adapt({ name: 'smoke' }, { assertions }).observations.at(-1)!.servedSha;
  assert.deepEqual([served(), served(receipt({})), served(receipt({ attempt: 2 })), served(receipt({ headSha: OLD })), served(receipt({}), receipt({ actual: OLD }))], [null, R, null, null, null]);
});
it('a finished rollback that does not name the restored release is unknown', () => assert.equal(brief(adapt({ name: 'back' }).observations).at(-1), 'rollback unknown'));
it('takes a reason only from a diagnosis of this commit that cites this job', () => {
  const diagnosis = (part: object = {}, ref = 'job:7'): Diagnosis => ({ verdict: 'cause-identified', headSha: R, repository: 'example/product', hypotheses: [{ cause: 'code-error', supporting: [{ ref }] }], ...part }) as unknown as Diagnosis;
  const reason = (d: Diagnosis) => adapt({ conclusion: 'failure' }, { diagnosis: d }).observations.at(-1)!.reason;
  assert.deepEqual([reason(diagnosis()), reason(diagnosis({ headSha: OLD })), reason(diagnosis({ verdict: 'inconclusive' })), reason(diagnosis({}, 'job:8'))], ['code-error', null, null, null]);
});
it('reads runs and checks', () => {
  const run = { ...common, type: 'run', runId: 1, attempt: 1, workflowId: 1, workflowName: 'CI', workflowPath: 'ci.yml', event: 'push', headBranch: null, status: 'completed', conclusion: 'startup_failure', createdAt: time(0), startedAt: null, updatedAt: time(1) } as RunRecord;
  assert.deepEqual(brief(fromRun(run, locate).observations), ['execution failed']);
  assert.deepEqual(fromRun({ ...run, workflowPath: 'x.yml' }, locate).gaps[0]!.why, 'not-mapped');
  const check = { ...common, type: 'check', checkId: 3, name: 'unit', appId: 1, status: 'completed', conclusion: 'success', startedAt: time(1), completedAt: time(2) } as CheckRecord;
  assert.deepEqual(brief(fromCheck(check, locate).observations), ['execution passed']);
  assert.deepEqual(brief(fromCheck({ ...check, status: 'in_progress', conclusion: null }, locate).observations), []);
});
it('reads host versions and migrations without guessing', () => {
  const release = { repository: 'example/product', service: 'web', environment: 'production', releaseSha: R, receivedAt: at(5) } as const;
  assert.deepEqual([R, OLD, null].map((commit) => fromHostVersion({ host: WWW, commit, observedAt: time(4) }, release).status), ['passed', 'failed', 'unknown']);
  const migrate = (part: object) => fromMigration({ plan: [], candidateDigest: digestOf(1), ledgerDigest: digestOf(1), oldReaderCompatible: 'unknown', outcome: 'applied', ...part } as Parameters<typeof fromMigration>[0], { ...release, runId: 1, attempt: 1, startedAt: at(1), observedAt: at(4) })?.status ?? null;
  assert.deepEqual([migrate({}), migrate({ ledgerDigest: digestOf(2) }), migrate({ ledgerDigest: null }), migrate({ outcome: 'failed' }), migrate({ outcome: 'unknown' }), migrate({ outcome: 'not-started' })], ['passed', 'incomplete', 'unknown', 'failed', 'unknown', null]);
});
