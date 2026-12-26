/** Renders one incident as text for a person. Every word is written here or is an enumerated value, a host in scope, a commit or a time. */
import { AxalError, scanText } from '#shared';
import { isReleaseIncident, type Evidence, type Incident, type OwnerAction, type Phase, type ReleaseIncident, type ResourceEvidence, type ResourceIncident, type Uncertainty } from './contract.ts';
import type { ObservedStage } from './observation.ts';
import type { ResourceSignal } from './resource.ts';
import type { IncidentStep } from './steps.ts';

const MAX_LINES = 40;

const DOUBT: Record<Uncertainty, string> = {
  'other-version': 'A result came from a host that served another commit. It does not count for this release.',
  'version-not-reported': 'A check passed without saying which commit answered. It does not count as a recovery.',
  'started-before-the-problem': 'A check that passed had started before the problem. It does not count as a recovery.',
  'start-not-reported': 'A check passed without a start time. It does not count as a recovery.',
  'earlier-attempt': 'An earlier attempt passed. It cannot answer for a later one that failed.',
  'contradicts-the-same-attempt': 'The same attempt is reported as passed and as failed. The failure stands until a new attempt passes.',
  'partial-read': 'A passing result was read only in part. It does not count.',
  'overlapping-window': 'A normal reading began before the last bad window ended. It does not count as a recovery.',
  'other-rule': 'A normal reading was judged by another rule than the problem. It does not count as a recovery.',
  'shared-measurement': 'A normal reading was measured for a whole account. It says nothing certain about this resource.',
  'stale-reading': 'A normal reading was out of date when it arrived. It does not count.',
  'signal-lost': 'A signal could not be read. That is not a sign of health.',
  'later-pass-on-the-same-commit': 'The same work failed and later passed on the same commit. Something other than the code may have changed.',
  'cancelled-work-proves-nothing': 'Some work was cancelled. It neither failed nor passed.',
  'a-later-release-was-verified': 'Another release was later verified on an affected host. This release was not.',
};
const ACTION: Record<OwnerAction, string> = {
  'read-the-failed-job': 'Read the failed job of this run and attempt.',
  'check-runner-capacity': 'Read which runners were free while the job waited.',
  'compare-the-migration-ledger': 'Compare the applied migration ledger with the candidate, before anything else is applied.',
  'read-the-publish-receipt': 'Read the publish receipt and the active version.',
  'read-the-version-of-each-host': 'Read the version that each host reports.',
  'read-the-admission-decision': 'Read the admission decision and the rule that refused.',
  'read-the-service-health': 'Read the health of each host, with the version that answers.',
  'read-the-rollback-receipt': 'Read the rollback receipt and the version that each host reports.',
  'read-the-resource-metrics': 'Read the metrics of this resource for the bad windows and the one before them.',
  'compare-spend-with-the-budget': 'Compare the spend with the approved budget and with the usage behind it.',
  'restore-the-missing-signal': 'Restore the missing signal, then read it again.',
  none: 'None.',
};
const REGRESSION: Record<ObservedStage | 'queue', string> = {
  queue: 'Record the wait against the limit, so that the next delay is told apart from a failure.',
  build: 'Keep the build failure as a case that fails before the fix and passes after it.',
  test: 'Keep the failing test, and run it on the commit before the fix.',
  security: 'Keep a case where the security check fails, and one where it is missing.',
  admission: 'Keep a case that admission must refuse for this reason.',
  migration: 'Rehearse the migration from this partly applied state on a copy.',
  publish: 'Rehearse a refused publish, and check that nothing was changed.',
  version: 'Check the version on every host after each publish.',
  smoke: 'Make the smoke check state the commit that it tested.',
  health: 'Keep a health case with this reading and one with no reading.',
  rollback: 'Rehearse the rollback, and check the version on every host after it.',
};
const FOLLOW_UP: Partial<Record<ResourceSignal, string>> = {
  'ai-cost-usd-micros': 'Keep a cost case at this budget, and one where the price is missing.', 'billed-cost-usd-micros': 'Keep a cost case at this budget, and one where the bill is missing.',
};
const line = (e: Evidence): string => `${e.at}  ${e.stage}/${e.kind} ${e.status}${e.reason ? ` (${e.reason})` : ''}${e.host ? ` on ${e.host}` : ''}${e.servedSha ? ` serving ${e.servedSha}` : ''}${e.runId ? `, run ${e.runId} attempt ${e.attempt}` : ''} [${e.id}]`;
const phaseLine = (p: Phase): string => {
  const seen = ([['waited', p.queueMs], ['ran', p.executionMs], ['verified in', p.verificationMs], ['rolled back in', p.rollbackMs]] as const).filter(([, ms]) => ms !== null).map(([verb, ms]) => `${verb} ${(ms! / 1000).toFixed(0)} s`);
  return `${p.stage}${p.host ? ` on ${p.host}` : ''}${p.runId ? `, run ${p.runId} attempt ${p.attempt}` : ''}: ${seen.length ? seen.join(', ') : 'no duration was observed'}; ${p.outcome}`;
};
const capped = (lines: string[]): string[] => (lines.length <= MAX_LINES ? lines : [...lines.slice(0, MAX_LINES), `${lines.length - MAX_LINES} more not shown`]);

const readingLine = (e: ResourceEvidence): string => {
  const seen = e.value !== null ? `${e.value}` : e.lowerBound !== null ? `at least ${e.lowerBound}` : `no value${e.gap ? ` (${e.gap})` : ''}`;
  return `${e.windowFrom} to ${e.at}  ${e.signal}/${e.comparison} ${e.status}: ${seen}${e.threshold === null ? '' : ` against ${e.threshold}`} [${e.id}]`;
};
const list = (title: string, lines: string[], none: string): string[] => [`${title}:`, ...(lines.length ? capped(lines) : [none]).map((text) => `- ${text}`)];

/** Every piece of evidence that decided something, once, in time order, with what it decided. */
function moments<E extends { id: string; at: string }>(tracks: readonly { original: E | null; episodeStart: E | null; recoveredBy: E | null; notCounted: readonly { why: string; evidence: E }[] }[], write: (evidence: E) => string): string[] {
  const seen = new Map<string, { evidence: E; note: string }>();
  const add = (evidence: E | null, note: string): void => { if (evidence && !seen.has(evidence.id)) seen.set(evidence.id, { evidence, note }); };
  for (const track of tracks) {
    add(track.original, 'first problem');
    add(track.episodeStart, 'failed again');
    add(track.recoveredBy, 'accepted as recovery');
    for (const { why, evidence } of track.notCounted) add(evidence, `not counted: ${why}`);
  }
  return [...seen.values()].sort((a, b) => (a.evidence.at < b.evidence.at ? -1 : a.evidence.at > b.evidence.at ? 1 : a.evidence.id < b.evidence.id ? -1 : 1)).map(({ evidence, note }) => `${write(evidence)} ${note}`);
}
const NO_PROBLEM = 'none was proven; a needed signal is missing';
function releaseLines(incident: ReleaseIncident): string[] {
  const { service, environment, releaseSha } = incident.subject;
  const live = incident.tracks.filter((track) => track.state !== 'recovered');
  return [
    `Scope: ${service}, ${environment}, release ${releaseSha}, ${incident.hosts.length ? `hosts ${capped(incident.hosts).join(', ')}` : 'no host'}`,
    `First problem: ${incident.original ? line(incident.original) : NO_PROBLEM}`,
    `Rollback: ${incident.rollback}`,
    ...list('Not resolved', live.map((track) => `${track.stage}/${track.kind}${track.metric ? ` ${track.metric}` : ''}${track.host ? ` on ${track.host}` : ''}: ${track.state} since ${track.since}`), 'Nothing.'),
    ...list('Evidence in time order', moments(incident.tracks, line), 'Only missing signals.'),
    ...list('Phases', incident.phases.map(phaseLine), 'None.'),
  ];
}
function resourceLines(incident: ResourceIncident): string[] {
  const { project, account, resource, resourceKind, environment } = incident.subject;
  const live = incident.tracks.filter((track) => track.state !== 'recovered');
  return [
    `Scope: ${resourceKind} ${resource}, ${environment}, project ${project}, account ${account}`,
    `Release: ${incident.release ? `${incident.release.releaseSha} had all traffic in every bad window. That does not make it the cause.` : 'not known. No release is claimed.'}`,
    `First problem: ${incident.original ? readingLine(incident.original) : NO_PROBLEM}`,
    ...list('Not resolved', live.map((track) => `${track.signal}/${track.comparison}: ${track.state} since ${track.since}`), 'Nothing.'),
    ...list('Evidence in time order', moments(incident.tracks, readingLine), 'Only missing signals.'),
  ];
}
function followUpOf(incident: Incident): string[] {
  if (isReleaseIncident(incident)) return [...new Set(incident.tracks.filter((track) => track.original).map((track) => REGRESSION[track.kind === 'queue' ? 'queue' : track.stage]))];
  return [...new Set(incident.tracks.filter((track) => track.original).map((track) => FOLLOW_UP[track.signal] ?? 'Keep a case with this reading, one with no reading and one with an overlapping window.'))];
}

/** One text for both kinds of incident. `steps` is what people and tools recorded about it, and changes no state. */
export function renderTimeline(incident: Incident, steps: readonly IncidentStep[] = []): string {
  if (steps.some((step) => step.incident !== incident.id)) throw new AxalError('STEP_OF_OTHER_INCIDENT', 'a step belongs to another incident');
  const text = [
    `Incident ${incident.id}: ${incident.state}`,
    ...(isReleaseIncident(incident) ? releaseLines(incident) : resourceLines(incident)),
    ...(steps.length ? list('Steps taken, none of which is evidence', steps.map((step) => `${step.at}  ${step.type} ${step.code}${step.actor ? ' by a person' : ''} [${step.id}]`), '') : []),
    ...list('Uncertainty', incident.uncertainty.map((code) => DOUBT[code]), 'None recorded.'),
    `Next read (${incident.owner}): ${ACTION[incident.ownerAction]}`,
    ...list('Follow-up regression', followUpOf(incident), 'None until a problem is proven.'),
    'A lesson from this incident needs its own review before it is kept (#21).',
  ].join('\n');
  if (scanText(text).length) throw new AxalError('TIMELINE_SENSITIVE', 'the timeline looks like it holds a secret');
  return text;
}
