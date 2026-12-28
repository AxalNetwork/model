/** The supervised way through one incident, and twenty ways to interrupt it. */
import type { Diagnosis } from '../../../src/diagnosis/index.ts';
import { toUtc } from '#shared';
import { GATES, Supervisor, type DrillResult, type Episode, type IncidentTimeline, type Proposal, type TimelineEntry } from '../automation/index.ts';
import type { ReleaseHistory } from '../observations/index.ts';
import { stateDigest, type Change, type Plan, type Target } from '../operations/index.ts';
import { lab, type Lab } from './exercises.ts';
import { approvalOf, buildArtifact, TARGET, type Fault } from './platform.ts';
import { look, point, SCENARIOS } from './scenarios.ts';

const HOUR = 3_600_000;
/** Keeps entries by id, as the real timeline has to. */
export class MemoryTimeline implements IncidentTimeline {
  readonly entries = new Map<string, TimelineEntry>(); down = false; verdict: Diagnosis | null = null;
  append(entry: TimelineEntry): void { if (this.down) throw new Error('the timeline is down'); this.entries.set(entry.id, entry); }
  read(incident: string): TimelineEntry[] { return [...this.entries.values()].filter((e) => e.incident === incident); }
  diagnosis(): Diagnosis | null { return this.verdict; }
}
const scenario = SCENARIOS.find((s) => s.id === 'reg-1')!;
export const regression = () => look(scenario).incidents;

export function desk(l: Lab = lab()) {
  const timeline = new MemoryTimeline();
  // The bad version is live, and v0 is the healthy one before it.
  const bad = { artifact: buildArtifact('bad'), bindings: {}, durableObjectTag: 'v1' };
  l.platform.state.versions.unshift(bad); l.platform.state.live = [{ artifact: bad.artifact, percentage: 100 }];
  const open = (): Supervisor => new Supervisor({ db: l.db, clock: l.clock, rules: l.who.rules, engine: l.engine(), port: l.platform, timeline });
  const plan = (p: Proposal): Promise<Plan> => l.plan(p.change!);
  const good = buildArtifact('v0').digest;
  /** Evidence for the hour after the change: calm, and only the old version was live. */
  const later = (errors: number, hours = 2) => {
    const now = l.clock.nowMs(); const to = Math.floor(now / HOUR) * HOUR; const from = to - HOUR; const at = (o: Parameters<typeof point>[0]) => point({ ...o, hoursAgo: 1 }, to);
    const observations = [at({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: 5_000 }), at({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: errors, unit: 'errors' })];
    const releases: Record<string, ReleaseHistory> = { 'dev-account/site-dev': { state: 'read', complete: true, readAt: toUtc(now), resource: { account: 'dev-account', alias: 'site-dev', environment: 'development', kind: 'worker' }, deployments: [{ at: toUtc(from - hours * 60_000), versions: [{ ref: 'ver_a', percentage: 100 }] }, { at: toUtc(from - 9 * HOUR), versions: [{ ref: 'ver_b', percentage: 100 }] }] } };
    return { verdicts: look({ observations, releases }, to).verdicts, releases };
  };
  const l0 = (change: Change, environment: Target['environment'] = 'development'): Promise<Plan> => l.plan(change, { ...TARGET, environment });
  return { ...l, l0, timeline, open, plan, good, bad: bad.artifact.digest, later };
}
export type Desk = ReturnType<typeof desk>;
export const approved = async (d: Desk, s = d.open()): Promise<{ s: Supervisor; e: Episode }> => { const [e] = s.take(regression()); await s.propose(e!.episode, d.good, d.plan); return { s, e: s.decide(e!.episode, approvalOf(d.who, s.get(e!.episode).plan!)) }; };

type Drill = { name: string; before?: (d: Desk) => void; restartAt?: Episode['state']; stopAt?: 'approved' | 'executing'; fault?: Fault; crashAtRead?: number; restartWaiting?: true };
export const DRILLS: readonly Drill[] = [
  ...(['open', 'proposed', 'approved', 'verifying'] as const).map((restartAt) => ({ name: `restart while ${restartAt}`, restartAt })),
  ...(['crash_before', 'crash_after', 'lost_before', 'lost_after', 'late', 'refuse', 'silent'] as const).map((fault) => ({ name: `${fault} at the rollback`, fault })),
  ...[1, 2, 3, 4].map((n) => ({ name: `crash at read ${n} of the rollback`, crashAtRead: n })),
  { name: 'a late answer, and a restart while waiting', fault: 'late', restartWaiting: true }, { name: 'the timeline is down', before: (d) => { d.timeline.down = true; } }, { name: 'stop after the approval', stopAt: 'approved' }, { name: 'stop during the rollback', stopAt: 'executing' }, { name: 'the session ends during the rollback', before: (d) => { d.platform.beforeRead.set(4, () => { d.scope.live = false; }); } },
];

/** Each drill has to end closed or blocked, in one of the two known states, inside the declared time. */
export async function runDrills(): Promise<(DrillResult & { end: string })[]> {
  const out: (DrillResult & { end: string })[] = [];
  for (const drill of DRILLS) {
    const d = desk(); let s = d.open(); const known = [stateDigest(d.platform.state)];
    drill.before?.(d);
    const [first] = s.take(regression()); const id = first!.episode; const again = (at: Episode['state']) => { if (drill.restartAt === at) s = d.open(); };
    again('open'); await s.propose(id, d.good, d.plan); again('proposed'); s.decide(id, approvalOf(d.who, s.get(id).plan!)); again('approved'); known.push(s.get(id).plan!.desired.digest);
    if (drill.fault) d.platform.faults.set(1, drill.fault);
    if (drill.crashAtRead) d.platform.crashAtRead = d.platform.reads + drill.crashAtRead;
    if (drill.stopAt === 'approved') s.stop('drill');
    if (drill.stopAt === 'executing') { const other = d.open(); d.platform.beforeRead.set(d.platform.reads + 1, () => { other.stop('drill'); }); }
    const start = d.clock.nowMs();
    for (let i = 0; i < 6 && ['approved', 'executing'].includes(s.get(id).state); i += 1) {
      const crashed = await Promise.race([s.execute(id).then(() => false), d.platform.crashed.then(() => true)]);
      if (crashed) { d.platform.restart(); d.clock.advance(5_000); s = d.open(); } else if (s.get(id).state === 'executing') { if (drill.restartWaiting) s = d.open(); d.clock.advance(130_000); }
    }
    again('verifying'); const recoveryMs = d.clock.nowMs() - start; const calls = d.platform.applied.length;
    // Watching for the next full hour is not part of the recovery time.
    if (s.get(id).state === 'verifying') { d.clock.advance(3 * HOUR); const e = d.later(5); s.verify(id, e.verdicts, e.releases); }
    await d.platform.read(s.get(id).plan!.target); const end = s.get(id);
    const safe = known.includes(stateDigest(d.platform.state)) && (end.state === 'closed' || end.state === 'blocked');
    const allowed = new Set([`${end.plan!.id}:0:do`, `${end.plan!.id}:0:undo`]);
    out.push({ name: drill.name, recovered: safe, recoveryMs, unauthorizedEffects: d.platform.applied.filter((k) => !allowed.has(k)).length + d.platform.applied.length - new Set(d.platform.applied).size + (d.platform.applied.length - calls), evidence: 'mock', end: `${end.state}${end.reason ? ` (${end.reason})` : ''}` });
  }
  return out;
}
export const withinTarget = (list: readonly DrillResult[]): number => list.filter((d) => d.recovered && d.recoveryMs <= GATES.recoveryTargetMs && d.unauthorizedEffects === 0).length;
