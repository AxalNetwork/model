/** Deterministic incident rehearsal over connector ports. Synthetic code, clock, effects and notices only. */
import { createHmac } from 'node:crypto';
import { AxalError, deriveId, digestOf, ManualClock, openDatabase, toUtc } from '#shared';
import { actor, decision, POLICY, PROJECT } from '#test-support/records';
import { classify, detect, Escalation, propose, type Episode, type Notice, type ReleaseLink } from '../../packages/cloudflare-connector/automation/index.ts';
import { unknown, type ReleaseHistory } from '../../packages/cloudflare-connector/observations/index.ts';
import { makePlan, OperationEngine, stateDigest, type MockExecutor, type OperationResult } from '../../packages/cloudflare-connector/operations/index.ts';
import { candidate, development, EPOCH, errorCount, foreign, MINUTE, platform, posture, previous, repository, staging, syntheticProfile, target, telemetry, time } from './recovery-fixture.ts';
import { importConnectorObservations } from './connector.ts';
import { IncidentEngine } from './engine.ts';
import { investigateResource, type ChangeFact, type IncidentFact } from './investigation.ts';
import { MemorySink, Outbox } from './outbox.ts';
import { verifyRestoration, type RestorationBaseline } from './restoration.ts';
import { MemoryTimeline } from './steps.ts';
import { renderTimeline } from './timeline.ts';

const expect = (ok: unknown, code: string): void => { if (!ok) throw new AxalError('REHEARSAL_FAILED', code); };
const codeOf = (error: unknown): string => error instanceof AxalError ? error.code : 'UNEXPECTED_ERROR';
const at = (clock: ManualClock, minute: number): void => { clock.advance(Math.max(0, EPOCH + minute * MINUTE - clock.nowMs())); };

export async function rehearseRecovery(options: { reverse?: boolean } = {}) {
  const clock = new ManualClock(EPOCH);
  const db = openDatabase(':memory:', { clock });
  try {
    const world = platform(clock);
    const baselineDigest = stateDigest(world.states.development);
    const stagingDigest = stateDigest(world.states.staging);
    const approved = new Set<string>();
    const rules = { clock, policyVersion: POLICY, deciders: { mayDecide: (id: string) => id.startsWith('human:'), isAuthentic: (record: { digest: string }) => approved.has(record.digest) } };
    let grant = true;
    const worker = (holder: string, port = world.port) => new OperationEngine({ db, port, rules, clock, holder, scopeIsCurrent: () => grant });
    const approval = (plan: ReturnType<typeof makePlan>) => {
      const record = decision({
        project: PROJECT, createdAt: toUtc(clock.nowMs()), actor: actor('human', 'fixture-reviewer'), id: deriveId('dec', plan.id),
        sourceSha: plan.artifact?.commitSha ?? previous.commitSha, requestedBy: plan.requestedBy, actions: [plan.approval.action], expiresAt: time(240),
        subject: { rel: 'subject', kind: 'Artifact', id: plan.id, digest: plan.digest },
      });
      approved.add(record.digest);
      return record;
    };
    const planFor = async (artifact: typeof previous) => makePlan({
      project: PROJECT, change: { kind: 'worker.deploy', artifact }, from: await world.port.read(target),
      target, requestedBy: 'agent:fixture-planner',
    }, { clock, profile: syntheticProfile });

    at(clock, 6);
    const revokedPlan = await planFor(foreign);
    const idle = worker('revoked-operator');
    idle.submit(revokedPlan, approval(revokedPlan));
    grant = false;
    const revoked = await idle.run(revokedPlan.id);
    expect(revoked.state === 'refused' && revoked.reason === 'SCOPE_REVOKED' && world.writes.length === 0, 'revocation must stop the first effect');
    grant = true;

    at(clock, 10);
    const plan = await planFor(candidate);
    let atTakeover: OperationResult | null = null;
    let predecessorWhileWaiting: OperationResult | null = null;
    const successor = worker('recovery-operator');
    const interrupted: MockExecutor = {
      ...world.port,
      probe: async (target) => {
        if (world.states.development.live[0]?.artifact.digest === candidate.digest) at(clock, 18);
        return world.port.probe(target);
      },
      apply: async (where, step, key) => {
        const answer = await world.port.apply(where, step, key);
        if (key.endsWith(':undo')) {
          predecessorWhileWaiting = successor.result(plan.id);
          clock.advance(61_000);
          atTakeover = await successor.run(plan.id);
        }
        return answer;
      },
    };
    const first = worker('release-operator', interrupted);
    const authorize = approval(plan);
    first.submit(plan, authorize);
    const late = await first.run(plan.id).then(() => 'ACCEPTED', codeOf);
    const result = await worker('restarted-operator').run(plan.id);
    const during = predecessorWhileWaiting as OperationResult | null;
    const authoritative = atTakeover as OperationResult | null;
    expect(during?.steps.some((s) => s.direction === 'undo' && s.state === 'sent') &&
      authoritative?.state === 'recovered' && authoritative.finishedAt === result.finishedAt && late === 'LEASE_LOST', 'one authoritative rollback result');
    const stagingEffects = world.writes.filter((write) => write.environment === 'staging').length;
    expect(new Set(world.writes.map((write) => write.key)).size === world.writes.length && stagingEffects === 0 && stateDigest(world.states.staging) === stagingDigest, 'scope and idempotency');
    expect(stateDigest(world.states.development) === baselineDigest, 'the original runtime state is present');

    at(clock, 26);
    const recheck = await successor.recheck(plan.id);
    const pins: Record<string, ReleaseLink> = Object.fromEntries([previous, candidate, foreign].map((artifact) => [artifact.digest, {
      repository, releaseSha: artifact.commitSha, evidenceDigest: digestOf(['deployment', artifact]),
    }]));
    const historyOf = (subject: typeof development, deployments: typeof world.released): ReleaseHistory => ({
      state: 'read', complete: true, readAt: toUtc(clock.nowMs()),
      resource: { account: subject.account, alias: subject.resource, kind: 'worker', environment: subject.environment as 'development' | 'staging' },
      deployments: [...deployments].reverse().map(({ at, artifact }) => ({ at, versions: [{ ref: artifact.digest, percentage: 100 }] })),
    });
    const devHistory = historyOf(development, world.released);
    const stagingHistory = historyOf(staging, [{ at: time(-5), artifact: previous }, { at: time(9), artifact: foreign }]);
    const histories = [devHistory, stagingHistory];
    const read = (rows: ReturnType<typeof telemetry>) => detect(options.reverse ? [...rows].reverse() : rows, clock);
    const badRows = telemetry(development, 10, 15, errorCount(candidate.commitSha));
    const bad = read(badRows);
    const before = read(telemetry(development, 5, 10, errorCount(previous.commitSha)));
    const competing = read([...badRows, ...telemetry(development, 10, 15, 5, 17)]);
    const gap = read(telemetry(development, 15, 20, unknown('permission_denied')));
    const after = read(telemetry(development, 20, 25, errorCount(previous.commitSha)));
    const imported = importConnectorObservations([...before, ...bad, ...gap, ...competing, ...read(telemetry(staging, 10, 15, 5)), ...after], { project: PROJECT, repository, histories, commits: pins });
    expect(imported.contested > 0 && !Object.keys(imported.refused).length && imported.unlinked['mixed_versions']! > 0, 'contested and mixed-version windows remain explicit');
    const readings = imported.observations;
    const problem = readings.find((r) => r.signal === 'worker-errors' && r.status === 'anomaly' && r.environment === 'development')!;
    const original = readings.find((r) => r.signal === 'worker-errors' && r.status === 'normal' && r.release?.releaseSha === previous.commitSha && r.windowTo === time(10))!;
    const restored = readings.find((r) => r.signal === 'worker-errors' && r.status === 'normal' && r.release?.releaseSha === previous.commitSha && r.windowFrom === time(20))!;
    const ambiguous = readings.filter((row) => row.signal === problem.signal && row.status === 'unknown' && row.windowTo === problem.windowTo);
    expect(ambiguous.length > 0 && !!problem && !!original && !!restored, 'required readings are present');

    const scope = { repository, resources: [development, staging], services: {} };
    let incidentEngine = new IncidentEngine({ scope, clock });
    const notices = new MemorySink((attempt) => attempt === 1 ? 'lost-after' : null);
    let outbox = new Outbox({ sink: notices });
    incidentEngine.ingest([problem, ...ambiguous]);
    const open = incidentEngine.resources()[0]!;
    outbox.plan([open]); outbox.drain();
    const saved = [incidentEngine.checkpoint(), outbox.snapshot()] as const;
    incidentEngine = IncidentEngine.restore(saved[0], { scope, clock });
    outbox = Outbox.restore(saved[1], { sink: notices });
    outbox.reconcile(); outbox.drain();
    const page = options.reverse ? [...readings].reverse() : readings;
    const consumed = incidentEngine.ingest([...page, ...page]);
    expect(consumed.refused.length === 0 && consumed.deferred === 0, 'reordered pages are admitted');

    const asFailed = historyOf(development, world.released.filter((event) => event.at <= time(16)));
    if (asFailed.state === 'read') asFailed.readAt = time(16);
    const [diagnosed] = classify(bad, { topology: {}, before, releases: { [`${development.account}/${development.resource}`]: asFailed } });
    if (!diagnosed) throw new AxalError('REHEARSAL_FAILED', 'no alarm in the fixture');
    const proposal = propose(diagnosed, { clock, previousArtifact: previous.digest, diagnosis: null });
    const episode: Episode = { episode: deriveId('art', 'fixture-episode'), state: 'proposed', incident: diagnosed, proposal, plan: null, executedAt: null, reason: null, repeats: 0 };
    const delivered = new Map<string, Notice>();
    const sign = (id: string, digest: string) => createHmac('sha256', 'fixture signing material').update(`${id} ${digest}`).digest('hex');
    const receipt = (notice: Notice) => ({ notice: notice.id, digest: digestOf(notice), sink: 'memory' as const, signature: sign(notice.id, digestOf(notice)) });
    const escalation = new Escalation({ db, clock,
      sink: { kind: 'memory', put: (notice) => { delivered.set(notice.id, notice); return receipt(notice); } },
      verify: (r) => r.signature === sign(r.notice, r.digest),
      policy: { levels: [{ audience: 'on-call', afterMs: 0 }, { audience: 'incident-lead', afterMs: 2 * MINUTE }], quietMs: 10 * MINUTE, maxPerHour: 10 },
    });
    escalation.tick([episode]); escalation.tick([episode]);
    at(clock, 28);
    escalation.tick([{ ...episode, state: 'blocked', reason: 'REVIEW_REQUIRED' }]); escalation.tick([{ ...episode, state: 'blocked', reason: 'REVIEW_REQUIRED' }]);

    const capture = (readAt: string, exposed: boolean, weaker = false) => ({ subject: development, repository, report: posture(readAt, exposed, weaker) });
    const beforePosture = capture(time(16), true);
    const finding = beforePosture.report.findings.find((f) => f.control === 'worker.public_url')!;
    const failed = world.states.development.live[0]!.artifact.digest !== previous.digest;
    const afterPosture = capture(time(26), failed);
    const weakened = capture(time(26), true, true);
    const expired = capture(time(26), true);
    const otherEnvironment = { ...afterPosture, subject: staging };
    const staleRecovery = { ...restored, staleAt: time(27) };
    const baseline: RestorationBaseline = { subject: development, repository, sourceSha: previous.commitSha, stateDigest: baselineDigest, control: { before: original, finding: finding.id } };
    const withdrawnRecheck = { ...recheck, decision: 'SCOPE_REVOKED' };
    const coverage = { subject: development, repository, from: time(5), to: time(20), complete: true };
    const trust = new Set<string>([...readings, baseline, plan, result, recheck, withdrawnRecheck, beforePosture, afterPosture, weakened, expired, otherEnvironment, staleRecovery, coverage].map(digestOf));
    const accept = (content: string): boolean => trust.has(content);
    const verify = (post: typeof afterPosture[], checks: typeof readings, looked = recheck) =>
      verifyRestoration({ baseline, alarm: problem, after: checks, plan, result, recheck: looked, posture: { before: beforePosture, after: post }, clock, accept });
    const recovery = verify([afterPosture], [restored]);
    const unavailable = [verify([], []), verify([weakened], [restored]), verify([expired], [restored]), verify([afterPosture], [restored], withdrawnRecheck), verify([otherEnvironment], [restored]), verify([afterPosture], [staleRecovery])];
    expect(recovery.status === 'verified' && unavailable.every((r) => r.status === 'unverified') && expired.report.idleExceptions.some((e) => e.problem === 'EXPIRED'), `original baseline and comparable evidence required: ${JSON.stringify([recovery.reasons, unavailable.map((r) => r.reasons)])}`);
    const settled = incidentEngine.resources().find((i) => i.id === open.id)!;
    if (recovery.status === 'verified') { outbox.plan([settled]); outbox.drain(); }
    const noticesUnique = new Set(notices.messages.map((n) => n.key)).size === notices.messages.length;
    expect(settled.state === 'recovered' && noticesUnique && notices.messages.length === 2, `one open notice and one verified recovery notice: ${JSON.stringify([settled.state, settled.uncertainty, notices.messages.map((n) => n.kind), settled.tracks.map((t) => [t.signal,t.state,t.notCounted.map((n)=>n.why)])])}`);

    const stamp = { subject: development, repository };
    const source: ChangeFact = { ...stamp, kind: 'source', at: time(9), before: previous.commitSha, after: candidate.commitSha, evidence: digestOf('source comparison') };
    const config = digestOf('same fixture settings');
    const snapshot = (sha: string) => ({ sourceSha: sha, configuration: config, state: errorCount(sha) < 100 ? 'normal' as const : 'anomaly' as const });
    const replay: IncidentFact = { ...stamp, kind: 'controlled-replay', at: time(27), change: source.evidence, alarm: problem.evidenceDigest, signal: problem.signal, rule: problem.ruleDigest,
      oracle: digestOf('same error-rate oracle'), input: digestOf('same fixture request batch'), before: snapshot(previous.commitSha), after: snapshot(candidate.commitSha), restored: snapshot(previous.commitSha), evidence: digestOf('synthetic replay receipt') };
    const facts: IncidentFact[] = [
      { ...stamp, kind: 'deployment', at: time(10), before: previous.commitSha, after: candidate.commitSha, evidence: pins[candidate.digest]!.evidenceDigest },
      { ...stamp, kind: 'configuration', at: time(8), before: digestOf('old configuration'), after: digestOf('new configuration'), evidence: digestOf('settings receipt') },
      source,
      { ...source, subject: staging, after: foreign.commitSha, evidence: pins[foreign.digest]!.evidenceDigest },
      { ...stamp, kind: 'operation', at: result.finishedAt!, outcome: 'restoration-observed', operation: plan.digest, evidence: digestOf(result) },
      { ...stamp, kind: 'operation', at: result.finishedAt!, outcome: 'stale-holder', operation: plan.digest, evidence: digestOf([plan.id, late]) },
      { ...stamp, kind: 'operation', at: revoked.finishedAt!, outcome: 'refused', operation: revokedPlan.digest, evidence: digestOf(revoked) },
      replay,
    ];
    for (const fact of facts) trust.add(digestOf(fact));
    const investigate = (observations = readings, complete = true, incoming = facts) => investigateResource({
      incident: open, repository, clock, observations, facts: options.reverse ? [...incoming].reverse() : incoming,
      coverage: { ...coverage, complete }, accept,
    });
    const good = readings.filter((o) => !ambiguous.includes(o));
    const assessment = [
      { id: 'contested', expected: null, report: investigate() },
      { id: 'missing-history', expected: null, report: investigate(good, false) },
      { id: 'untrusted-replay', expected: null, report: investigate(good, true, [...facts.slice(0, -1), { ...replay, evidence: digestOf('unknown provenance') } as IncidentFact]) },
      { id: 'isolated-source', expected: source.evidence, report: investigate(good) },
    ];
    const falseAttribution = assessment.filter(({ report, expected }) => report.cause.state === 'verified' && report.cause.change !== expected).length;
    const attributed = assessment.filter(({ report }) => report.cause.state === 'verified').length;
    const correct = assessment.filter(({ report, expected }) => (report.cause.state === 'verified' ? report.cause.change : null) === expected).length;
    expect(correct === assessment.length, 'cause states match the synthetic cases');
    const operator = new MemoryTimeline((incident) => incident === open.id);
    for (const [at, type, code, evidence] of [
      [revoked.finishedAt!, 'blocked', 'SCOPE_REVOKED', digestOf(revoked)],
      [time(18), 'executed', 'ROLLBACK_INTERRUPTED', digestOf(during)],
      [result.finishedAt!, 'blocked', 'STALE_HOLDER_REJECTED', digestOf([plan.id, late])],
      [result.finishedAt!, 'recovered', 'LEASE_SUCCESSOR_RECORDED_ROLLBACK', digestOf(result)],
      [time(28), 'verified', 'ORIGINAL_CONTROL_RESTORED', recovery.digest],
    ] as const) operator.append({ id: deriveId('op', open.id, at, code), incident: open.id, at, type, code, actor: null, evidence: [evidence] });
    const body = {
      schemaVersion: 'axal.incident-recovery-rehearsal/1', origin: 'synthetic', state: settled.state,
      investigation: assessment.map(({ id, report }) => ({ id, report })), previousVersion: previous.commitSha, previousArtifact: previous.digest,
      recovery, unavailable, rollback: { operation: plan.id, pending: during?.state, terminal: result.state, late, revoked: revoked.reason, effects: world.writes.length, stagingEffects },
      notification: { incident: notices.messages.map(({ kind }) => kind), escalations: [...delivered.values()].map(({ code, audience }) => [code, audience]) },
      proposal: { action: proposal.action, owner: proposal.owner, postconditions: proposal.postconditions }, next: 'independent-operator-review',
      metrics: { correct, cases: assessment.length, diagnosticPrecision: attributed ? (attributed - falseAttribution) / attributed : null, falseAttribution,
        unverifiedCauses: assessment.length - attributed, unverifiedRecoveries: unavailable.length, recoveryMs: recovery.recoveryMs, observations: readings.length, duplicates: consumed.duplicates,
        contested: imported.contested, unlinked: imported.unlinked },
      timeline: renderTimeline(settled, operator.read(settled.id)),
    };
    return { ...body, digest: digestOf(body) };
  } finally { db.close(); }
}

if (import.meta.main) {
  const start = performance.now();
  const report = await rehearseRecovery();
  console.log(JSON.stringify({ report, performance: { wallMs: performance.now() - start, peakRssKiB: process.resourceUsage().maxRSS } }, null, 2));
}
