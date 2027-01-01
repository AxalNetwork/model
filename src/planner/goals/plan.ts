import { digestOf } from '#shared';
import { topologicalOrder } from '../dag.ts';
import { current, DENIED, ownerOf, readGoal, scopeOf } from './authority.ts';
import { stages, tracks, type Stage } from './catalog.ts';
import { VERSION, type DecisionPacket, type GoalHost, type GoalRecord, type GoalResult, type GoalSnapshot,
  type Milestone, type Runtime, type Verdict } from './contracts.ts';

function milestonesOf(record: GoalRecord, stage: Stage, now: number): Milestone[] {
  const rules = stages[stage].milestones;
  const byId = new Map(rules.map(row => [row.id, row]));
  const order = topologicalOrder(new Map(rules.map(row => [row.id, row.dependsOn])));
  if (!order.ok || rules.some(row => row.dependsOn.some(id => !byId.has(id)))) throw Error('Invalid milestone graph');
  const done = new Set<string>();
  return order.order.map(id => {
    const row = byId.get(id)!;
    const observations: Milestone['observations'] = record.facts.filter(fact => fact.milestone === id)
      .map(({ state, observedAt, validUntil, source }) => ({ state, observedAt, source,
        ...(validUntil === undefined ? {} : { validUntil }),
        freshness: validUntil !== undefined && now >= validUntil ? 'stale' : 'current' }));
    const live = observations.filter(observation => observation.freshness === 'current');
    const verified = live.find(observation => observation.state === 'verified');
    const unblocked = row.dependsOn.every(dep => done.has(dep));
    const conflict = live.some(observation => observation.state === 'contradicted');
    const state = !unblocked || conflict ? 'blocked' : verified ? 'verified' : 'ready';
    if (state === 'verified') done.add(id);
    const evidenceNeeded = conflict ? 'conflict' : !unblocked ? 'prerequisite' : verified ? null
      : !observations.length ? 'missing' : live.length ? 'unverified' : 'stale';
    return { id, dependsOn: [...row.dependsOn], minutes: row.minutes, state,
      source: state === 'verified' ? verified!.source : null, observations, evidenceNeeded };
  });
}

function estimate(record: GoalRecord, snapshot: GoalSnapshot, now: number): DecisionPacket {
  const milestones = milestonesOf(record, record.stage, now);
  const unresolved = milestones.filter(row => row.state !== 'verified');
  const minutes = unresolved.reduce((total, row) => total + row.minutes, 0);
  const ready = unresolved.find(row => row.state === 'ready');
  const contested = unresolved.find(row => row.evidenceNeeded === 'conflict');
  let next: DecisionPacket['next'];
  if (record.stop) next = { kind: 'defer', reason: 'stopped' };
  else if (record.priority !== 'clear') next = { kind: 'clarify', reason: record.priority };
  else if (contested) next = { kind: 'clarify', reason: 'evidence-conflict', milestone: contested.id };
  else if (now >= record.deadline || now + minutes * 60_000 > record.deadline) next = { kind: 'defer', reason: 'deadline' };
  else if (minutes > record.minutesAvailable) next = { kind: 'defer', reason: 'capacity' };
  else if (ready) next = { kind: 'draft', action: stages[record.stage].milestones.find(row => row.id === ready.id)!.proposal, milestone: ready.id };
  else next = { kind: 'review' };
  const body: Omit<DecisionPacket, 'digest'> = {
    version: VERSION, owner: ownerOf(record), goalId: record.goalId, goalRevision: record.revision,
    stage: record.stage, goalDigest: snapshot.digest, milestones, next, alternatives: ['do-nothing', 'seek-support'],
    provenance: { declaration: { kind: 'user-statement', source: record.declaration }, hypothesis: 'assumption', proposal: 'model-suggestion' },
    schedule: { minutesAvailable: record.minutesAvailable, deadline: record.deadline, unresolvedMinutes: minutes,
      proposal: next.kind === 'draft' && ready ? { milestone: ready.id, minutes: ready.minutes, state: 'proposed' } : null },
    review: record.stop ? 'stopped' : next.kind === 'review' ? 'awaiting-review' : 'proposed',
    unknowns: unresolved.map(row => row.id),
    status: { feasible: next.kind === 'draft' || next.kind === 'review', unresolved: unresolved.length, verified: milestones.length - unresolved.length },
  };
  return { ...body, digest: digestOf(body) };
}

function declared(record: GoalRecord): string {
  const { stage, goal, hypothesis, successMeasure, priority, minutesAvailable, deadline, declaration, transition, stop } = record;
  return digestOf({ stage, goal, hypothesis, successMeasure, priority, minutesAvailable, deadline,
    declaration: { id: declaration.id, revision: declaration.revision, digest: declaration.digest },
    transition: transition ?? null, stop: stop ?? null });
}

function difference(before: GoalResult, snapshot: GoalSnapshot, packet: DecisionPacket): GoalResult['changes'] {
  const old = before.packet;
  if (old.digest === packet.digest) return null;
  return {
    previous: old.digest, stage: old.stage !== packet.stage,
    constraints: before.snapshot.deadline !== snapshot.deadline || before.snapshot.minutesAvailable !== snapshot.minutesAvailable,
    changedMilestones: [...new Set([...old.milestones, ...packet.milestones].map(row => row.id))]
      .filter(id => digestOf(old.milestones.find(row => row.id === id) ?? null) !== digestOf(packet.milestones.find(row => row.id === id) ?? null)),
    next: digestOf(old.next) !== digestOf(packet.next),
  };
}

/** Session-local ordering and replay evidence. This port cannot write product state. */
export class VentureGoals {
  readonly #runtime: Runtime<GoalHost>;
  readonly #latest = new Map<string, GoalResult>();

  constructor(runtime: Runtime<GoalHost>) {
    this.#runtime = runtime;
  }

  plan(input: unknown): Verdict<GoalResult> {
    try {
      const read = readGoal(this.#runtime, input);
      if (!read) return DENIED;
      const { record, grant } = read;
      const scope = scopeOf(record);
      if (!current(this.#runtime, scope, record, grant)) return DENIED;
      const now = this.#runtime.clock.nowMs();
      const key = digestOf({ ...scope, actor: record.actor, goalId: record.goalId });
      const previous = this.#latest.get(key);
      if (!previous && this.#latest.size >= 1024) return DENIED;
      if (previous && previous.snapshot.role !== record.role) return DENIED;
      if (previous && (record.revision < previous.snapshot.revision ||
          (record.revision === previous.snapshot.revision && declared(record) !== declared(previous.snapshot)))) {
        return { ok: false, code: 'STALE' };
      }

      if (previous && previous.snapshot.stage !== record.stage) {
        const order = tracks[record.role].stages;
        if (order[order.indexOf(previous.snapshot.stage) + 1] !== record.stage ||
            previous.packet.review !== 'awaiting-review' || previous.packet.digest !== record.transition?.previousPacket ||
            record.grantRevision !== previous.snapshot.grantRevision || record.grantId !== previous.snapshot.grantId ||
            record.stop || record.priority !== 'clear' || now >= Math.min(record.deadline, previous.snapshot.deadline) ||
            digestOf(milestonesOf(record, previous.snapshot.stage, now)) !== digestOf(previous.packet.milestones)) {
          return { ok: false, code: 'INVALID_TRANSITION' };
        }
      } else if (!previous && record.transition) {
        return { ok: false, code: 'INVALID_TRANSITION' };
      }

      const snapshot: GoalSnapshot = { ...record, digest: digestOf(record) };
      const packet = estimate(record, snapshot, now);
      const value = { snapshot, packet, changes: previous ? difference(previous, snapshot, packet) : null };
      this.#latest.set(key, value);
      return { ok: true, value: structuredClone(value) };
    } catch {
      return DENIED;
    }
  }
}
