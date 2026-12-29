/**
 * Turns a verified incident into a request that the planner can read (#29). The text comes from closed enumerations, paths of the
 * tree and digests. Output of a tool, a test name or an error message is never copied into it.
 */
import { AxalError, digestOf } from '#shared';
import type { SourceRef } from '../../mirror/index.ts';
import { INCIDENT_SCHEMA, isReleaseIncident, type Incident, type ReleaseIncident, type ResourceIncident } from '../../incidents/index.ts';
import { DIAGNOSIS_RECORD, type DiagnosisRecord } from '../../diagnosis/index.ts';
import type { RepositoryFacts, WorkRequest } from '../spec/index.ts';
import { agrees, assertCausal, causesFrom } from './causes.ts';
import type { IncidentBasis, IncidentCase } from './contract.ts';

export interface IncidentReading { basis: IncidentBasis; request: WorkRequest | null; risks: { text: string; basis: 'incident' | 'diagnosis'; ref: SourceRef | null }[]; verification: string[]; rollback: string[]; unknowns: string[] }

const about = (incident: Incident): string => (isReleaseIncident(incident) ? `the ${incident.subject.environment} release of ${incident.subject.service}` : `the ${incident.subject.resourceKind} ${incident.subject.resource}`);
const unique = (values: string[]): string[] => [...new Set(values)];

function releaseEvidence(incident: ReleaseIncident): { seen: IncidentBasis['evidence']; expected: string[]; verification: string[] } {
  const bad = incident.tracks.filter((track) => track.original && track.original.gap === null && track.original.status === 'failed');
  return {
    seen: bad.map((track) => ({ digest: track.original!.digest, at: track.original!.at, what: `${track.kind} of stage ${track.stage}${track.host ? ` on ${track.host}` : ''}: ${track.original!.reason ?? 'failed'}, now ${track.state}` })),
    expected: unique(bad.map((track) => `The ${track.stage} stage must pass for the same work, on the commit that holds the fix.`)),
    verification: unique(bad.map((track) => `A complete pass of the ${track.stage} stage${track.host ? ` on ${track.host}` : ''}, by an attempt that began after the fix was released${track.host ? ', while that host reports the fixed release' : ''}.`)),
  };
}
function resourceEvidence(incident: ResourceIncident): ReturnType<typeof releaseEvidence> {
  const bad = incident.tracks.filter((track) => track.original && track.original.gap === null && track.original.status === 'anomaly');
  const limit = (track: (typeof bad)[number]): string => `${(track.episodeStart ?? track.original!).threshold}`;
  return {
    seen: bad.map((track) => ({ digest: track.original!.digest, at: track.original!.at, what: `${track.signal} reached ${track.original!.value ?? `at least ${track.original!.lowerBound}`} with a limit of ${track.original!.threshold}, now ${track.state}` })),
    expected: unique(bad.map((track) => `The signal ${track.signal} stays below its limit of ${limit(track)} for one full window.`)),
    verification: unique(bad.map((track) => `A complete reading of ${track.signal} within its limit of ${limit(track)}, by the same rule, in a window that began after the last bad one ended.`)),
  };
}

export function readIncident(from: IncidentCase, facts: RepositoryFacts): IncidentReading {
  const { incident, record: given = null, causal = null } = from;
  if (incident.schemaVersion !== INCIDENT_SCHEMA) throw new AxalError('BRIEF_INPUT_INVALID', 'the incident has another version');
  if (given) {
    const { digest, ...rest } = given;
    if (given.schemaVersion !== DIAGNOSIS_RECORD || digestOf(rest) !== digest) throw new AxalError('BRIEF_INPUT_INVALID', 'the diagnosis record does not match its digest');
    if (given.repository !== facts.repository) throw new AxalError('BRIEF_INPUT_INVALID', 'the diagnosis record belongs to another repository');
  }
  const own = isReleaseIncident(incident);
  if (own && incident.subject.repository !== facts.repository) throw new AxalError('BRIEF_INPUT_INVALID', 'the incident belongs to another repository');
  // A resource says which release ran only when every bad window proves the same one.
  const release = own ? incident.subject.releaseSha : incident.release?.repository === facts.repository ? incident.release.releaseSha : null;
  if (given && given.head !== release) throw new AxalError('BRIEF_COMMIT_MISMATCH', release === null ? 'the incident names no release, so a diagnosis of a commit cannot be tied to it' : 'the diagnosis is of another commit than the incident');
  if (causal) assertCausal(causal, { repository: facts.repository, commit: release });
  const record = recordOf(from);

  const { seen, expected, verification } = own ? releaseEvidence(incident) : resourceEvidence(incident);
  const because: string[] = [];
  const missing: string[] = [];
  if (seen.length) because.push(`${seen.length} failure${seen.length > 1 ? 's' : ''} with complete evidence on ${about(incident)}`); else missing.push('a complete reading of the failure itself; a lost signal or a cancelled run proves none');
  if (incident.state === 'recovered') because.push('it recovered; the cause can still be there');
  if (incident.uncertainty.length) because.push(`doubts recorded: ${incident.uncertainty.join(', ')}`);
  const basis: IncidentBasis = {
    id: incident.id, standing: seen.length ? 'verified' : 'not-verified', because, missing, release, evidence: seen,
    causes: (record?.causes ?? []).map((cause) => ({ id: cause.id, status: cause.status, mechanism: cause.mechanism, claim: cause.claim, wrongIf: cause.wrongIf, refs: cause.because.flatMap((item) => (item.ref ? [item.ref] : [])) })),
    ...(causal ? { weighed: causesFrom(causal) } : {}),
  };
  if (!seen.length) return { basis, request: null, risks: [], verification, rollback: [], unknowns: missing.map((item) => `Needed first: ${item}.`) };

  const unknowns: string[] = [];
  const risks: IncidentReading['risks'] = [];
  const supported = (record?.causes ?? []).filter((cause) => cause.status === 'supported');
  const paths = unique(supported.flatMap((cause) => cause.paths));
  const here = paths.filter((path) => facts.file(path));
  for (const path of paths) if (!facts.file(path)) unknowns.push(`${path} is named by the diagnosis and is not at the commit that is planned from. Look there before you change anything.`);
  if (release !== null && release !== facts.commit) {
    const refs = supported.flatMap((cause) => cause.because.flatMap((item) => (item.ref && item.ref.commit === release ? [item.ref] : [])));
    const moved = unique(refs.filter((ref) => { const now = facts.file(ref.path); return now !== null && now.ref.blob !== ref.blob; }).map((ref) => ref.path));
    unknowns.push(`The incident is of release ${release.slice(0, 12)}, and this brief is made at ${facts.commit.slice(0, 12)}. ${moved.length ? `Changed since: ${moved.join(', ')}. The fault may be gone, so reproduce it first.` : 'Reproduce it here first.'}`);
  }
  if (!record) unknowns.push('No diagnosis was given, so no file is named as the cause.');
  else if (!supported.length) unknowns.push(`The diagnosis supports no cause. ${record.causes.length} are possible, and none is planned as a fix.`);
  if (causal) for (const cause of given?.causes ?? []) if (cause.status === 'supported' && !supported.some((one) => one.id === cause.id)) unknowns.push(`The diagnosis record supports a cause (${cause.mechanism}), and the causal answer does not, so it stays possible.${causal.next ? ` Read ${causal.next.what}.` : ''}`);
  if (!own && release === null) unknowns.push('The readings name no release. When a deployment was close in time, that is a reason to compare and not a cause.');
  if (!own && incident.tracks.some((track) => track.notCounted.some((item) => item.why === 'shared-measurement'))) unknowns.push('Some readings are of the whole account, so they do not prove anything about this resource.');
  for (const item of record?.uncertainty ?? []) unknowns.push(`${item.about}: ${item.detail}`);
  for (const cause of supported) risks.push({ text: `The cause (${cause.mechanism}) is wrong if ${cause.wrongIf.replace(/^if /i, '').replace(/\.$/, '')}.`, basis: 'diagnosis', ref: cause.because.find((item) => item.ref)?.ref ?? null });
  if (incident.state === 'open' || incident.state === 'acknowledged') risks.push({ text: 'The incident is still open, so a rollback may be needed before a fix.', basis: 'incident', ref: null });

  const rollback = own ? {
    none: ['No rollback was recorded. Compare the last release that every host reported as good before you choose one.'],
    failed: ['A rollback was tried and failed. Read its receipt before you try again.'],
    reported: ['A rollback is reported and no host has confirmed it. Read the version of each host.'],
    confirmed: ['A rollback is confirmed on the affected hosts. The fix goes out as a new release.'],
  }[incident.rollback] : ['Nothing says that a release caused this, so a rollback may not help. Compare the readings before and after it.'];
  const place = own ? `${incident.subject.environment} release ${incident.subject.releaseSha.slice(0, 12)}` : `${incident.subject.resourceKind} ${incident.subject.resource}`;
  const request: WorkRequest = {
    kind: 'defect',
    title: `Repair the ${own ? unique(incident.tracks.filter((track) => track.original?.status === 'failed').map((track) => track.stage)).join(' and ') : unique(incident.tracks.filter((track) => track.original?.status === 'anomaly').map((track) => track.signal)).join(' and ')} failure of the ${place}`,
    body: ['## Actual', ...seen.map((item) => `- ${item.what}`), ...here.map((path) => `- The cause is in \`${path}\`.`), '', '## Expected', ...expected.map((item) => `- ${item}`)].join('\n'),
  };
  return { basis, request, risks, verification, rollback, unknowns };
}
/** The record, with a cause that the causal answer does not support put back to `possible`. */
export function recordOf(from: IncidentCase | undefined): DiagnosisRecord | null {
  const record = from?.record ?? null;
  const causal = from?.causal;
  return record && causal ? { ...record, causes: record.causes.map((cause) => (cause.status === 'supported' && !agrees(causal, cause.mechanism) ? { ...cause, status: 'possible' as const } : cause)) } : record;
}
