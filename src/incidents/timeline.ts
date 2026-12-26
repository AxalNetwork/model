/** Renders one incident as text for a person. Every word is written here or is an enumerated value, a host in scope, a commit or a time. */
import { AxalError, scanText } from '#shared';
import type { Evidence, Incident, NotCounted, OwnerAction, Phase, Uncertainty } from './contract.ts';
import type { ObservedStage } from './observation.ts';

const MAX_LINES = 40;

const DOUBT: Record<Uncertainty, string> = {
  'other-version': 'A result came from a host that served another commit. It does not count for this release.',
  'version-not-reported': 'A check passed without saying which commit answered. It does not count as a recovery.',
  'started-before-the-problem': 'A check that passed had started before the problem. It does not count as a recovery.',
  'start-not-reported': 'A check passed without a start time. It does not count as a recovery.',
  'earlier-attempt': 'An earlier attempt passed. It cannot answer for a later one that failed.',
  'contradicts-the-same-attempt': 'The same attempt is reported as passed and as failed. The failure stands until a new attempt passes.',
  'partial-read': 'A passing result was read only in part. It does not count.',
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
const line = (e: Evidence): string => `${e.at}  ${e.stage}/${e.kind} ${e.status}${e.reason ? ` (${e.reason})` : ''}${e.host ? ` on ${e.host}` : ''}${e.servedSha ? ` serving ${e.servedSha}` : ''}${e.runId ? `, run ${e.runId} attempt ${e.attempt}` : ''} [${e.id}]`;
const phaseLine = (p: Phase): string => {
  const seen = ([['waited', p.queueMs], ['ran', p.executionMs], ['verified in', p.verificationMs], ['rolled back in', p.rollbackMs]] as const).filter(([, ms]) => ms !== null).map(([verb, ms]) => `${verb} ${(ms! / 1000).toFixed(0)} s`);
  return `${p.stage}${p.host ? ` on ${p.host}` : ''}${p.runId ? `, run ${p.runId} attempt ${p.attempt}` : ''}: ${seen.length ? seen.join(', ') : 'no duration was observed'}; ${p.outcome}`;
};
const capped = (lines: string[]): string[] => (lines.length <= MAX_LINES ? lines : [...lines.slice(0, MAX_LINES), `${lines.length - MAX_LINES} more not shown`]);

export function renderTimeline(incident: Incident): string {
  const moments = new Map<string, { evidence: Evidence; note: string }>();
  const add = (evidence: Evidence | null, note: string): void => { if (evidence && !moments.has(evidence.id)) moments.set(evidence.id, { evidence, note }); };
  const why = (code: NotCounted): string => `not counted: ${code}`;
  for (const track of incident.tracks) {
    add(track.original, 'first problem');
    add(track.episodeStart, 'failed again');
    add(track.recoveredBy, 'accepted as recovery');
    for (const { why: code, evidence } of track.notCounted) add(evidence, why(code));
  }
  const events = [...moments.values()].sort((a, b) => (a.evidence.at < b.evidence.at ? -1 : a.evidence.at > b.evidence.at ? 1 : a.evidence.id < b.evidence.id ? -1 : 1));
  const live = incident.tracks.filter((track) => track.state !== 'recovered');
  const followUp = [...new Set(incident.tracks.filter((track) => track.original).map((track) => REGRESSION[track.kind === 'queue' ? 'queue' : track.stage]))];
  const list = (title: string, lines: string[], none: string): string[] => [`${title}:`, ...(lines.length ? capped(lines) : [none]).map((text) => `- ${text}`)];
  const text = [
    `Incident ${incident.id}: ${incident.state}`,
    `Scope: ${incident.service}, ${incident.environment}, release ${incident.releaseSha}, ${incident.hosts.length ? `hosts ${capped(incident.hosts).join(', ')}` : 'no host'}`,
    `First problem: ${incident.original ? line(incident.original) : 'none was proven; a needed signal is missing'}`,
    `Rollback: ${incident.rollback}`,
    ...list('Not resolved', live.map((track) => `${track.stage}/${track.kind}${track.metric ? ` ${track.metric}` : ''}${track.host ? ` on ${track.host}` : ''}: ${track.state} since ${track.since}`), 'Nothing.'),
    ...list('Evidence in time order', events.map(({ evidence, note }) => `${line(evidence)} ${note}`), 'Only missing signals.'),
    ...list('Phases', incident.phases.map(phaseLine), 'None.'),
    ...list('Uncertainty', incident.uncertainty.map((code) => DOUBT[code]), 'None recorded.'),
    `Next read (${incident.owner}): ${ACTION[incident.ownerAction]}`,
    ...list('Follow-up regression', followUp, 'None until a problem is proven.'),
    'A lesson from this incident needs its own review before it is kept (#21).',
  ].join('\n');
  if (scanText(text).length) throw new AxalError('TIMELINE_SENSITIVE', 'the timeline looks like it holds a secret');
  return text;
}
