/** Mock development exercises: build, plan, approve, deploy, check, break, recover. Used by tests and by the report. */
import { readFileSync } from 'node:fs';
import { ManualClock, openDatabase, type Database } from '#shared';
import { PROJECT } from '#test-support/records';
import { makePlan, OperationEngine, preview, stateDigest, type Change, type OperationResult, type Plan, type ReleaseProfile, type Target } from '../operations/index.ts';
import { approvalOf, buildArtifact, fullChange, MockPlatform, people, TARGET, type Fault } from './platform.ts';

export const PROFILE = JSON.parse(readFileSync(new URL('../operations/profiles/studioos-release.json', import.meta.url), 'utf8')) as ReleaseProfile;
export const START = '2026-12-24T12:00:00.000Z';

export function lab() {
  const clock = new ManualClock(START); const db = openDatabase(':memory:', { clock }); const platform = new MockPlatform(clock); const who = people(clock);
  const scope: { live: boolean; ref: string | null } = { live: true, ref: null };
  const engine = (holder = 'engine-1', database: Database = db): OperationEngine => new OperationEngine({ db: database, port: platform, rules: who.rules, clock, holder, scopeIsCurrent: () => scope.live, scopeRef: scope.ref === null ? undefined : () => scope.ref ?? '' });
  const plan = async (change: Change, target: Target = TARGET): Promise<Plan> => makePlan({ project: PROJECT, change, target, from: await platform.read(target), requestedBy: 'agent:planner-1' }, { clock, profile: PROFILE });
  return { clock, db, platform, who, scope, engine, plan };
}
export type Lab = ReturnType<typeof lab>;
/** Calls `run` until the operation ends, as an operator would, and lets the settle time pass in between. */
export async function finish(l: Lab, engine: OperationEngine, id: string): Promise<OperationResult> {
  let result = await engine.run(id);
  for (let i = 0; i < 5 && (result.state === 'unknown' || result.state === 'running'); i += 1) { l.clock.advance(130_000); result = await engine.run(id); }
  return result;
}

export type ExerciseReport = {
  exercises: number; deployed: number; recovered: number; digestsMatch: number; productionEffects: number;
  callsPerDeployment: number; simulatedMsToVerify: { median: number }; realMsPerExercise: { median: number; p95: number };
};
/** Ten in a row on one account: each deploys a good version, then a bad one that has to be taken back. */
export async function tenExercises(count = 10): Promise<ExerciseReport> {
  const l = lab(); const engine = l.engine();
  const r: ExerciseReport = { exercises: count, deployed: 0, recovered: 0, digestsMatch: 0, productionEffects: 0, callsPerDeployment: 0, simulatedMsToVerify: { median: 0 }, realMsPerExercise: { median: 0, p95: 0 } };
  const real: number[] = []; const simulated: number[] = []; let calls = 0;
  for (let n = 1; n <= count; n += 1) {
    const start = performance.now(); const good = buildArtifact(`good-${n}`); const bad = buildArtifact(`bad-${n}`); l.platform.unhealthy.add(bad.digest);
    const plan = await l.plan({ kind: 'worker.deploy', artifact: good }); const before = l.platform.reads + l.platform.calls; const at = l.clock.nowMs();
    const look = await preview(plan, l.platform);
    engine.submit(plan, approvalOf(l.who, plan));
    const done = await finish(l, engine, plan.id); calls += l.platform.reads + l.platform.calls - before; simulated.push(l.clock.nowMs() - at);
    const serving = await l.platform.probe(TARGET);
    if (look.verdict === 'would_apply' && done.state === 'succeeded') r.deployed += 1;
    if (serving.artifactDigest === good.digest && good.digest === buildArtifact(`good-${n}`).digest) r.digestsMatch += 1;
    const known = stateDigest(l.platform.state);
    l.clock.advance(60_000);
    const broken = await l.plan({ kind: 'worker.deploy', artifact: bad }); engine.submit(broken, approvalOf(l.who, broken));
    const back = await finish(l, engine, broken.id);
    if (back.state === 'recovered' && stateDigest(l.platform.state) === known && (await l.platform.probe(TARGET)).artifactDigest === good.digest) r.recovered += 1;
    l.clock.advance(60_000); real.push(performance.now() - start);
  }
  // A plan for production must not reach the platform.
  const untouched = l.platform.applied.length; const production = await l.plan({ kind: 'worker.deploy', artifact: buildArtifact('prod') }, { ...TARGET, environment: 'production' });
  try { engine.submit(production, approvalOf(l.who, production)); await engine.run(production.id); } catch { /* refused, as it has to be */ }
  r.productionEffects = l.platform.applied.length - untouched;
  const mid = (list: number[], q = 0.5): number => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))] ?? 0;
  r.callsPerDeployment = calls / count; r.simulatedMsToVerify.median = mid(simulated); r.realMsPerExercise = { median: mid(real), p95: mid(real, 0.95) };
  return r;
}

export type InterruptionReport = { runs: number; finished: number; asPlanned: number; restored: number; needsPerson: number; inconsistent: string[]; repeatedChanges: number };
/** Breaks a four-step deployment, and its recovery, at every read and every change. Then it restarts and looks at what is left. */
export async function interruptions(): Promise<InterruptionReport> {
  const r: InterruptionReport = { runs: 0, finished: 0, asPlanned: 0, restored: 0, needsPerson: 0, inconsistent: [], repeatedChanges: 0 };
  const change = fullChange('next');
  const clean = lab(); const plan0 = await clean.plan(change); const readsBefore = clean.platform.reads; const e0 = clean.engine(); e0.submit(plan0, approvalOf(clean.who, plan0)); await e0.run(plan0.id);
  const reads = clean.platform.reads - readsBefore;
  // A bad release adds the way back: three undo steps and their reads.
  const undos = plan0.steps.filter((s) => s.undo).length; const faultsFor = (reads: number, steps: number): { name: string; set: (l: Lab) => void }[] => [
    ...Array.from({ length: reads }, (_, i) => ({ name: `crash at read ${i + 1}`, set: (l: Lab) => { l.platform.crashAtRead = l.platform.reads + i + 1; } })),
    ...(['refuse', 'lost_before', 'lost_after', 'late', 'crash_before', 'crash_after'] as Fault[]).flatMap((fault) => Array.from({ length: steps }, (_, i) => ({ name: `${fault} at change ${i + 1}`, set: (l: Lab) => { l.platform.faults.set(i + 1, fault); } }))),
  ];
  for (const badRelease of [false, true]) for (const fault of badRelease ? faultsFor(reads + 2 * undos + 1, plan0.steps.length + undos) : faultsFor(reads, plan0.steps.length)) {
    const l = lab(); const plan = await l.plan(change); if (badRelease && plan.artifact) l.platform.unhealthy.add(plan.artifact.digest);
    const before = stateDigest(l.platform.state); let engine = l.engine(); engine.submit(plan, approvalOf(l.who, plan)); fault.set(l);
    const crashed = await Promise.race([engine.run(plan.id).then(() => false), l.platform.crashed.then(() => true)]);
    if (crashed) { l.platform.restart(); l.clock.advance(5_000); engine = l.engine(); }
    const result = await finish(l, engine, plan.id); l.clock.advance(600_000); await l.platform.read(TARGET);
    r.runs += 1;
    const now = stateDigest(l.platform.state); const name = `${fault.name}${badRelease ? ' with a bad release' : ''}: ${result.state} ${result.reason ?? ''}`;
    if (['succeeded', 'recovered', 'refused', 'needs_person'].includes(result.state)) r.finished += 1;
    if (result.state === 'succeeded') { if (now === plan.desired.digest && !badRelease) r.asPlanned += 1; else r.inconsistent.push(name); }
    else if (result.state === 'recovered' || result.state === 'refused') { if (now === before) r.restored += 1; else r.inconsistent.push(name); }
    else if (result.state === 'needs_person') r.needsPerson += 1; else r.inconsistent.push(name);
    r.repeatedChanges += l.platform.applied.length - new Set(l.platform.applied).size;
  }
  return r;
}
