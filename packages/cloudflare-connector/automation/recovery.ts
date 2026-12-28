import { parseUtc, type Clock } from '#shared';
import { bindVersion, examineReadings, isStale, requireCurrent, validatesCurrent, type ReleaseHistory } from '../observations/index.ts';
import { alarmKey, type Incident } from './classify.ts';
import { historyIsAbout, newestFirst, type Verdict } from './detect.ts';

export type AlarmAnswer = { alarm: string; state: 'normal' | 'anomaly' | 'unknown'; reason: string | null; windowFrom: string | null; windowTo: string | null };
export type Recovery = {
  /** `unproven` is neither good nor bad news. `reasons` says what to read. */
  state: 'recovered' | 'not_recovered' | 'unproven';
  alarms: AlarmAnswer[];
  /** The one deployment that the good windows are about. `not_needed` when nothing was changed. */
  release: { state: 'bound'; ref: string; since: string } | { state: 'unbound'; reason: string } | { state: 'not_needed' };
  reasons: string[];
  /** Being well after a change is not the proof that the change helped. */
  cause: 'not_established';
};
/** A list of deployments that is older than this does not say what is live. */
const HISTORY_MAX_AGE_MS = 3_600_000;

/** Whether later evidence shows that every alarm of an incident is normal. After a change, the evidence also has to be about the deployment that is live since then. */
export function recoveryOf(incident: Incident, verdicts: readonly Verdict[], at: { clock: Clock; history: ReleaseHistory | undefined; change: { startedAt: string; completedAt: string } | null }): Recovery {
  requireCurrent(verdicts.flatMap((v) => v.evidence));
  // Each alarm needs its own answer. One signal that is normal again says nothing about the others.
  const answers = incident.alarms.map((a) => {
    const since = at.change !== null && at.change.completedAt > a.until ? at.change.completedAt : a.until;
    const later = verdicts.filter((v) => alarmKey(v) === alarmKey(a) && v.window.from >= since).sort(newestFirst);
    const newest = later.filter((v) => v.window.to === later[0]?.window.to);
    const [state, reason]: [AlarmAnswer['state'], string | null] = newest.length === 0 ? ['unknown', 'NO_LATER_WINDOW']
      : newest.some((v) => v.evidence.length === 0) ? ['unknown', 'NO_EVIDENCE'] : newest.some((v) => v.evidence.some((o) => isStale(o, at.clock))) ? ['unknown', 'EVIDENCE_STALE']
        : newest.some((v) => v.state === 'anomaly') ? ['anomaly', 'STILL_BAD'] : newest.some((v) => v.contested.length > 0) || contradicts(newest) ? ['unknown', 'EVIDENCE_CONFLICTS'] : newest.every((v) => v.state === 'normal') ? ['normal', null] : ['unknown', newest.find((v) => v.state === 'unknown')?.reason ?? 'UNKNOWN'];
    return { verdicts: newest, answer: { alarm: alarmKey(a), state, reason, windowFrom: newest[0]?.window.from ?? null, windowTo: newest[0]?.window.to ?? null } };
  });
  const alarms = answers.map((a) => a.answer); const reasons = alarms.flatMap((a) => (a.reason === null ? [] : [`${a.alarm}: ${a.reason}`]));
  const release = at.change === null ? { state: 'not_needed' as const } : releaseOf(incident, answers.flatMap((a) => a.verdicts), at.history, at.change.startedAt, at.clock);
  if (release.state === 'unbound') reasons.push(`release: ${release.reason}`);
  const state = alarms.some((a) => a.state === 'anomaly') ? 'not_recovered' : alarms.length > 0 && alarms.every((a) => a.state === 'normal') && release.state !== 'unbound' ? 'recovered' : 'unproven';
  return { state, alarms, release, reasons: reasons.sort(), cause: 'not_established' };
}
/** Verdicts can come from separate looks, so their evidence is compared once more together. */
const contradicts = (list: readonly Verdict[]): boolean => examineReadings(list.flatMap((v) => v.evidence)).conflicts.some((c) => c.certainty === 'contradiction');
function releaseOf(incident: Incident, verdicts: readonly Verdict[], history: ReleaseHistory | undefined, startedAt: string, clock: Clock): Exclude<Recovery['release'], { state: 'not_needed' }> {
  const no = (reason: string): Recovery['release'] & { state: 'unbound' } => ({ state: 'unbound', reason });
  if (!history) return no('history_unknown');
  const about = historyIsAbout(history, incident); if (history.state === 'read' && about !== 'yes') return no(about === 'no' ? 'history_of_another_resource' : 'history_names_no_resource');
  const bounds = verdicts.map((v) => bindVersion(v.window, history)); const [first] = bounds;
  for (const b of bounds) if (b.state === 'unbound') return no(b.reason);
  if (history.state !== 'read' || first?.state !== 'bound') return no('history_unknown');
  // Without the time of the read, nobody knows whether the change could already be in the list.
  if (history.readAt === undefined) return no('history_undated');
  if (clock.nowMs() - parseUtc(history.readAt) > HISTORY_MAX_AGE_MS) return no('history_stale');
  if (!verdicts.every((v) => validatesCurrent(v.window, history))) return no('not_the_live_version');
  // Good windows of a deployment from before the change say nothing about the change.
  if (parseUtc(first.since) < parseUtc(startedAt)) return no('change_not_in_history');
  return { state: 'bound', ref: first.ref, since: first.since };
}
