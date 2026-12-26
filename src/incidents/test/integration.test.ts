/** From GitHub records to a notice in memory: reader, diagnosis, observations, incident and outbox together. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { diagnose, DIAGNOSIS_SCHEMA, type DiagnosisInput } from '../../diagnosis/index.ts';
import { syncRuns, type JobRecord, type RunRecord } from '../../github/read/index.ts';
import { FakeGitHub, rawJob, rawRun, REPO, sha } from '../../github/read/test/fake.ts';
import { fromJob, IncidentEngine, MemorySink, Outbox, type Locate } from '../index.ts';

const HEAD = sha(5);
const locate: Locate = (_workflow, name) => (name === 'unit' ? { service: 'worker', environment: 'ci', stage: 'test', host: null } : null);

async function world(signature: boolean): Promise<{ engine: IncidentEngine; diagnosis: ReturnType<typeof diagnose>; jobs: JobRecord[]; ingest: () => void }> {
  const fake = new FakeGitHub();
  fake.runs.set(HEAD, [rawRun(1, HEAD, 1, { status: 'completed', conclusion: 'failure' })]);
  fake.jobs.set('1/1', [rawJob(11, 1, HEAD, 1, { conclusion: 'failure' })]);
  const ctx = fake.setup();
  await syncRuns(ctx, HEAD);
  const runs = ctx.store.onCommit<RunRecord>('run', HEAD);
  const jobs = ctx.store.onCommit<JobRecord>('job', HEAD);
  const input: DiagnosisInput = {
    schemaVersion: DIAGNOSIS_SCHEMA, repository: REPO, headSha: HEAD, baseSha: null, subject: 'main', asOf: '2026-01-02T00:00:00.000Z', runs, jobs, checks: [], assertions: [], rules: null, baseline: null, migration: null, hosts: [], relatedIssues: [], coverage: { complete: true, gaps: [] },
    signatures: signature ? [{ jobId: 11, step: null, code: 'assertion', subject: 'a.test' }] : [],
  };
  const diagnosis = diagnose(input);
  const engine = new IncidentEngine({ scope: { repository: REPO, services: { worker: { hosts: [] } } }, clock: new ManualClock('2026-01-02T00:00:00.000Z') });
  return { engine, diagnosis, jobs, ingest: () => { for (const job of jobs) engine.ingest(fromJob(job, { workflowPath: '.github/workflows/ci.yml', locate, diagnosis }).observations); } };
}

test('a failed job becomes one incident and one notice, however often it is read', async () => {
  const { engine, diagnosis, ingest } = await world(true);
  assert.equal(diagnosis.verdict, 'cause-identified');
  ingest(); ingest();
  assert.equal(engine.incidents().length, 1);
  assert.equal(engine.incidents()[0]!.state, 'open');
  assert.match(JSON.stringify(engine.incidents()[0]), /code-error/);
  const sink = new MemorySink();
  const outbox = new Outbox({ sink, persist: () => undefined });
  outbox.plan(engine.incidents()); outbox.drain(); outbox.plan(engine.incidents()); outbox.drain();
  assert.equal(sink.messages.length, 1);
});

test('without the error line the incident stays open and claims no cause', async () => {
  const { engine, diagnosis, ingest } = await world(false);
  assert.equal(diagnosis.verdict, 'inconclusive');
  ingest();
  assert.equal(engine.incidents().length, 1);
  assert.doesNotMatch(JSON.stringify(engine.incidents()[0]), /code-error/);
});
