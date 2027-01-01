/** A read-only resource investigation. Connector receipts cross this boundary as closed metadata. */
import { AxalError, compileSchema, digestOf, isUtc, nowUtc, scanValue, type Clock } from '#shared';
import type { ResourceIncident, ResourceSubject } from './contract.ts';
import { admitResourceObservation, RESOURCE_ENVIRONMENTS, RESOURCE_KINDS, SIGNALS, type ResourceObservation, type ResourceSignal } from './resource.ts';
import { sameSubject } from './signals.ts';

const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const sha = { type: 'string', pattern: '^[a-f0-9]{40}$' };
const alias = { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,62}$' };
const utc = { type: 'string', maxLength: 24 };
const repository = { type: 'string', maxLength: 140, pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' };
const closed = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const scope = closed({ kind: { const: 'resource' }, project: alias, account: alias, resource: alias, resourceKind: { enum: RESOURCE_KINDS }, environment: { enum: RESOURCE_ENVIRONMENTS } });
const scoped = { subject: scope, repository, at: utc, evidence: digest };
const snapshot = closed({ sourceSha: sha, configuration: digest, state: { enum: ['normal', 'anomaly'] } });
const factIssues = compileSchema({ oneOf: [
  closed({ ...scoped, kind: { enum: ['deployment', 'source'] }, before: sha, after: sha }),
  closed({ ...scoped, kind: { const: 'configuration' }, before: digest, after: digest }),
  closed({ ...scoped, kind: { const: 'controlled-replay' }, change: digest, alarm: digest, signal: { enum: SIGNALS }, rule: digest, oracle: digest, input: digest, before: snapshot, after: snapshot, restored: snapshot }),
  closed({ ...scoped, kind: { const: 'operation' }, operation: digest, outcome: { enum: ['approved', 'succeeded', 'restoration-observed', 'unknown', 'refused', 'stale-holder', 'needs-person'] } }),
] });

interface Where { subject: ResourceSubject; repository: string; at: string; evidence: string }
interface Snapshot { sourceSha: string; configuration: string; state: 'normal' | 'anomaly' }
export type ChangeFact = Where & { kind: 'deployment' | 'source' | 'configuration'; before: string; after: string };
export type IncidentFact = ChangeFact | (Where & { kind: 'controlled-replay'; change: string; alarm: string; signal: ResourceSignal; rule: string; oracle: string; input: string; before: Snapshot; after: Snapshot; restored: Snapshot }) |
  (Where & { kind: 'operation'; operation: string; outcome: 'approved' | 'succeeded' | 'restoration-observed' | 'unknown' | 'refused' | 'stale-holder' | 'needs-person' });

type Code = 'INVALID_METADATA' | 'OUTSIDE_SCOPE' | 'NOT_YET_OBSERVED' | 'EVIDENCE_UNADMITTED';
export interface Investigation {
  schemaVersion: 'axal.resource-investigation/1';
  subject: ResourceSubject;
  incident: string;
  asOf: string;
  original: string | null;
  timeline: { at: string; kind: IncidentFact['kind'] | 'observation'; state: string; evidence: string; pin: string | null }[];
  hypotheses: { kind: ChangeFact['kind']; change: string; state: 'plausible' | 'verified' | 'later-change'; evidence: string[] }[];
  /** A replay can isolate one factor under its inputs. This field cannot be set by vicinity or by a rollback receipt. */
  cause: { state: 'verified'; change: string; replay: string } | { state: 'unverified' };
  limits: string[];
  exclusions: Record<Code, number>;
  digest: string;
}
const MAX_RECORDS = 2_000;
const sortText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const unique = <T>(list: readonly T[]): T[] => [...new Map(list.map((item) => [digestOf(item), item])).entries()].sort(([a], [b]) => sortText(a, b)).map(([, item]) => item);
const overlaps = (a: ResourceObservation, b: ResourceObservation): boolean => a.windowFrom < b.windowTo && b.windowFrom < a.windowTo;
export const sameControl = (a: ResourceObservation, b: ResourceObservation): boolean =>
  a.signal === b.signal && a.ruleDigest === b.ruleDigest && a.comparison === b.comparison && (a.comparison !== 'limit' || a.threshold === b.threshold);

function isolates(experiment: Extract<IncidentFact, {kind: 'controlled-replay'}>, change: ChangeFact, alarm: ResourceObservation): boolean {
  const { before, after, restored } = experiment;
  if (experiment.change !== change.evidence || experiment.alarm !== alarm.evidenceDigest || experiment.signal !== alarm.signal ||
    experiment.rule !== alarm.ruleDigest || experiment.at < alarm.receivedAt || change.before === change.after ||
    before.state !== 'normal' || after.state !== 'anomaly' || restored.state !== 'normal' ||
    restored.sourceSha !== before.sourceSha || restored.configuration !== before.configuration) return false;
  const served = alarm.release?.releaseSha;
  if (change.kind === 'configuration') return !!served && served === before.sourceSha && before.sourceSha === after.sourceSha && before.configuration === change.before && after.configuration === change.after;
  return served === change.after && before.sourceSha === change.before && after.sourceSha === change.after && before.configuration === after.configuration;
}

/** `accept` resolves pre-admitted evidence content through the host's read authority. Digests alone give no authority. */
export function investigateResource(input: {
  incident: ResourceIncident; repository: string; clock: Clock; observations: readonly unknown[]; facts: readonly unknown[];
  coverage: { subject: ResourceSubject; repository: string; from: string; to: string; complete: boolean }; accept: (content: string) => boolean;
}): Investigation {
  const { incident, clock, coverage } = input;
  if (input.facts.length + input.observations.length > MAX_RECORDS) throw new AxalError('INVESTIGATION_LIMIT', 'reduce the investigation window');
  const asOf = nowUtc(clock);
  const exclusions: Record<Code, number> = { INVALID_METADATA: 0, OUTSIDE_SCOPE: 0, NOT_YET_OBSERVED: 0, EVIDENCE_UNADMITTED: 0 };
  const observations: ResourceObservation[] = [];
  const facts: IncidentFact[] = [];
  const admitted = (content: string): boolean => {
    try { if (input.accept(content) === true) return true; } catch { /* the source did not establish authority */ }
    exclusions.EVIDENCE_UNADMITTED += 1;
    return false;
  };
  const readings = input.observations.flatMap((raw) => {
    const result = admitResourceObservation(raw);
    if (result.ok) return [result.observation];
    exclusions.INVALID_METADATA += 1;
    return [];
  });
  for (const reading of unique(readings)) {
    if (!sameSubject(incident.subject, reading) || (reading.release && reading.release.repository !== input.repository)) exclusions.OUTSIDE_SCOPE += 1;
    else if (reading.receivedAt > asOf) exclusions.NOT_YET_OBSERVED += 1;
    else if (admitted(digestOf(reading))) observations.push(reading);
  }
  for (const raw of input.facts) {
    if (factIssues(raw).length || scanValue(raw).length) { exclusions.INVALID_METADATA += 1; continue; }
    const fact = raw as IncidentFact;
    if (!isUtc(fact.at)) { exclusions.INVALID_METADATA += 1; continue; }
    if (!sameSubject(incident.subject, fact.subject) || fact.repository !== input.repository) exclusions.OUTSIDE_SCOPE += 1;
    else if (fact.at > asOf) exclusions.NOT_YET_OBSERVED += 1;
    else if (admitted(digestOf(fact))) facts.push(fact);
  }
  const exact = incident.original;
  const alarm = observations.find((o) => o.status === 'anomaly' && o.evidenceDigest === exact?.digest && o.windowTo === exact.at && o.signal === exact.signal);
  const limits = new Set<string>();
  const complete = alarm && coverage.complete === true && coverage.repository === input.repository && sameSubject(incident.subject, coverage.subject) &&
    isUtc(coverage.from) && isUtc(coverage.to) && coverage.from < alarm.windowFrom && coverage.to >= alarm.windowTo && coverage.to <= asOf && admitted(digestOf(coverage));
  if (!complete) limits.add('HISTORY_INCOMPLETE');
  if (!alarm) limits.add('ORIGINAL_OBSERVATION_UNAVAILABLE');
  if (observations.some((o) => o.staleAt <= asOf || o.gap === 'stale')) limits.add('STALE_OBSERVATIONS');
  if (observations.some((o) => o.completeness === 'partial')) limits.add('TELEMETRY_GAP');
  const conflicts = alarm && observations.some((o) => sameControl(o, alarm) && overlaps(o, alarm) && o.status !== 'anomaly');
  if (conflicts) limits.add('CONTESTED_ALARM');
  const direct = alarm && alarm.attribution === 'direct' && alarm.completeness === 'complete' && alarm.receivedAt < alarm.staleAt;
  if (alarm && !direct) limits.add('ORIGINAL_OBSERVATION_INCOMPLETE');
  if (exclusions.OUTSIDE_SCOPE) limits.add('UNRELATED_ENVIRONMENT_OR_RESOURCE');
  const kept = unique(facts);
  const changes = kept.filter((fact): fact is ChangeFact => fact.kind === 'deployment' || fact.kind === 'source' || fact.kind === 'configuration');
  const candidates = changes.filter((change) => !!alarm && change.at >= coverage.from && change.at <= alarm.windowFrom);
  if (alarm && changes.some((change) => change.at > alarm.windowFrom && change.at < alarm.windowTo)) limits.add('CHANGE_TIME_AMBIGUOUS');
  const proofs = kept.filter((fact): fact is Extract<IncidentFact, {kind: 'controlled-replay'}> => fact.kind === 'controlled-replay');
  const proven = alarm && direct && complete && !conflicts ? candidates.flatMap((change) => proofs.filter((proof) => isolates(proof, change, alarm)).map((proof) => ({ change: change.evidence, replay: proof.evidence }))) : [];
  const explained = [...new Set(proven.map(({change}) => change))];
  if (candidates.length > 1) limits.add('COMPETING_EXPLANATIONS');
  if (explained.length !== 1) limits.add('CAUSE_UNVERIFIED');
  const cause: Investigation['cause'] = explained.length === 1 ? { state: 'verified', ...proven[0]! } : { state: 'unverified' };
  const hypotheses = changes.map((change): Investigation['hypotheses'][number] => ({
    kind: change.kind, change: change.evidence,
    state: cause.state === 'verified' && cause.change === change.evidence ? 'verified' : alarm && change.at >= alarm.windowTo ? 'later-change' : 'plausible',
    evidence: [change.evidence, ...(cause.state === 'verified' && cause.change === change.evidence ? [cause.replay] : [])],
  }));
  const timeline = [
    ...observations.map((o): Investigation['timeline'][number] => ({ at: o.windowTo, kind: 'observation', state: o.staleAt <= asOf ? 'stale' : o.status, evidence: o.evidenceDigest, pin: o.release?.releaseSha ?? null })),
    ...kept.map((fact): Investigation['timeline'][number] => ({ at: fact.at, kind: fact.kind, state: fact.kind === 'operation' ? fact.outcome : 'observed', evidence: fact.evidence, pin: fact.kind === 'deployment' || fact.kind === 'source' ? fact.after : null })),
  ].sort((a, b) => sortText(a.at, b.at) || sortText(digestOf(a), digestOf(b)));
  const body: Omit<Investigation, 'digest'> = { schemaVersion: 'axal.resource-investigation/1', subject: incident.subject, incident: incident.id, asOf, original: exact?.digest ?? null, timeline, hypotheses, cause, limits: [...limits].sort(), exclusions };
  return { ...body, digest: digestOf(body) };
}
