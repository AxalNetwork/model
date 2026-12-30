import { isDeepStrictEqual } from 'node:util';
import { FIGURES } from '../../specialty/index.ts';
import { claimIssues, compare, fieldIds, fields, isDay, memoIssues, policy, requestIssues, roomIssues } from './contract.ts';
import type { Claim, DiligencePort, EntryState, Field, Gap, Request, Room, Source, Value } from './contract.ts';

type Refusal = { status: 'invalid' | 'denied' | 'absent' | 'unknown' | 'error' };
export type Entry = { state: EntryState; source: Source | null; observedOn: string; value: Value | null };
export type Finding = { field: Field; topic: typeof fields[Field]['topic']; label: string; materiality: 'material' | 'context';
  conclusion: 'supported' | 'contradicted' | 'unresolved'; gap: Gap | null; entries: Entry[] };
type Issue = { field: Field | null; materiality: Finding['materiality']; reason: Gap | 'room-partial' | 'calculation-unavailable';
  question: string; alternativeExplanation: string; reviewer: 'diligence-reviewer' | 'document-reviewer' | 'financial-reviewer' };
export type Receipt = { operation: 'runwayMonths'; period: string; currency: string;
  inputs: { field: Field; minorUnits: number; sources: Source[] }[]; resultMonths: number };
export type Memo = { title: 'Investment committee diligence draft'; policyVersion: typeof policy.version; status: 'human-review-required';
  period: string; asOf: string; contentCoverage: 'evidence-complete' | 'evidence-gaps'; findings: Finding[]; issues: Issue[]; receipts: Receipt[];
  alternative: 'Defer consideration pending a human review of the evidence and open questions.' };
export type MemoResult = Refusal | { status: 'draft'; memo: Memo };
export type Checklist = Refusal | { status: 'checked'; flagged: Field[]; present: Field[]; references: { field: Field; source: Source }[]; allItemsPresent: boolean; inspectedRecords: number };

type ScopedRoom = { status: 'scoped'; request: Request; shared: Field[]; claims: Claim[]; epoch: string; partial: boolean };

async function readRoom(input: unknown, port: DiligencePort): Promise<ScopedRoom | Refusal> {
  if (requestIssues(input).length) return { status: 'invalid' };
  const request = structuredClone(input) as Request;
  if (!isDay(request.asOf) || request.asOf < `${request.period}-01`) return { status: 'invalid' };
  let room: Room;
  try { room = await port.read(structuredClone(request)); } catch { return { status: 'error' }; }
  if (roomIssues(room).length) return { status: 'error' };
  if (room.status !== 'served') return { status: room.status };
  if (!isDeepStrictEqual(room.request, request) || room.consent !== 'granted' || !room.sharedFields.length) return { status: 'denied' };
  const shared = fieldIds.filter(f => room.sharedFields.includes(f));
  const key = (f: Field, id: string, revision: string) => `${f}/${id}/${revision}`;
  const validGrants = new Map<string, boolean>();
  for (const grant of room.grants) {
    const id = key(grant.field, grant.sourceId, grant.revision);
    const active = grant.expiresOn === null || (isDay(grant.expiresOn) && request.asOf < grant.expiresOn);
    validGrants.set(id, active && (validGrants.get(id) ?? true));
  }
  // Treat unshared or foreign records as unobservable. Do not validate or count their contents.
  const scoped = room.claims.filter(c => c.tenantId === request.tenantId && c.caseId === request.caseId && c.entityId === request.entityId
    && c.period === request.period && shared.includes(c.field) && c.source && validGrants.get(key(c.field, c.source.id, c.source.revision)) === true);
  if (scoped.some(c => typeof c.knownOn !== 'string' || !isDay(c.knownOn))) return { status: 'error' };
  const visible = scoped.filter(c => c.knownOn <= request.asOf);
  if (visible.some(c => claimIssues(c).length || !isDay(c.observedOn) || c.observedOn > c.knownOn)) return { status: 'error' };
  return { status: 'scoped', request, shared, claims: visible, epoch: room.epoch,
    partial: room.read === 'partial' || shared.length !== fieldIds.length };
}

async function recheck(room: ScopedRoom, port: DiligencePort): Promise<Refusal | null> {
  try { return await port.confirm(structuredClone(room.request), room.epoch) === true ? null : { status: 'denied' }; }
  catch { return { status: 'error' }; }
}

function currentRevision(rows: Claim[]): Claim | null {
  const unique = new Map<string, Claim>();
  for (const row of rows) {
    const prior = unique.get(row.id);
    if (prior && !isDeepStrictEqual(prior, row)) return null;
    unique.set(row.id, row);
  }
  const roots = [...unique.values()].filter(row => row.replaces === null);
  if (roots.length !== 1) return null;
  const child = new Map<string, Claim>();
  for (const row of unique.values()) {
    if (row.replaces === null) continue;
    const predecessor = unique.get(row.replaces);
    if (!predecessor || predecessor.knownOn > row.knownOn || child.has(row.replaces)) return null;
    child.set(row.replaces, row);
  }
  let head = roots[0]!;
  let count = 1;
  for (let next = child.get(head.id); next; next = child.get(head.id)) {
    head = next;
    count++;
  }
  return count === unique.size ? head : null;
}

function entry(row: Claim, asOf: string): Entry | null {
  if (row.channel === 'withdrawn') return null;
  const { id, revision, locator } = row.source;
  const source = { id, revision, locator };
  const result = (state: EntryState, value: Value | null = null, citation: Source | null = source): Entry =>
    ({ state, value, source: citation, observedOn: row.observedOn });
  if (Date.parse(asOf) - Date.parse(row.observedOn) > policy.freshnessDays * 86_400_000) return result('stale');
  if (row.channel === 'unreadable') return result('unreadable');
  const expected = fields[row.field].values;
  const rightValue = row.value?.kind === 'token' ? typeof expected !== 'string' && (expected as readonly string[]).includes(row.value.code)
    : row.value !== null && row.value.kind === expected;
  if (!rightValue || !row.support || row.support.entityId !== row.entityId || row.support.period !== row.period
    || row.support.field !== row.field || !isDeepStrictEqual(row.support.value, row.value)) return result('reference-mismatch', null, null);
  const topic = fields[row.field].topic;
  const [year, month] = row.period.split('-').map(Number);
  const nextMonth = Date.UTC(year!, month!, 1);
  const periodClosed = Date.parse(row.knownOn) >= nextMonth && Date.parse(row.observedOn) >= nextMonth - 86_400_000;
  if (row.channel === 'verified' && (topic === 'financials' || topic === 'traction') && !periodClosed) {
    return result('reference-mismatch', null, null);
  }
  if (row.channel === 'management') return result('management-assertion', row.value);
  if (row.channel === 'forecast') return result('forecast', row.value);
  if ('signature' in fields[row.field] && row.signature !== 'signed') return result('unsigned', row.value);
  return result('supported', row.value);
}

const states: EntryState[] = ['supported', 'management-assertion', 'forecast', 'unsigned', 'unreadable', 'reference-mismatch', 'stale'];
const disclosedRisk = new Set(['unvalidated-segment', 'roles-open', 'validation-incomplete', 'authority-unresolved', 'material-control-gap']);

function assess(field: Field, rows: Claim[], asOf: string): Finding {
  const streams = new Map<string, Claim[]>();
  for (const row of rows) {
    const stream = streams.get(row.source.id) ?? [];
    stream.push(row);
    streams.set(row.source.id, stream);
  }
  const heads = [...streams.values()].map(currentRevision);
  const entries = heads.flatMap(row => row ? entry(row, asOf) ?? [] : [])
    .sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || compare(a.source?.id ?? '', b.source?.id ?? '') || compare(a.observedOn, b.observedOn));
  const base = { field, topic: fields[field].topic, label: fields[field].label, materiality: fields[field].materiality, entries };
  if (heads.includes(null)) return { ...base, conclusion: 'unresolved', gap: 'revision-unresolved' };
  const facts = entries.filter(e => e.state === 'supported');
  const first = facts[0];
  // Disagreement with a present actual is material. Forecasts are about a different assertion class.
  if (first && entries.some(e => (e.state === 'supported' || e.state === 'management-assertion' || e.state === 'unsigned')
    && !isDeepStrictEqual(e.value, first.value))) return { ...base, conclusion: 'contradicted', gap: 'conflicting-claims' };
  const gap = (['unsigned', 'unreadable', 'reference-mismatch'] as const).find(s => entries.some(e => e.state === s));
  if (first) {
    const risk = first.value?.kind === 'token' && disclosedRisk.has(first.value.code);
    return { ...base, conclusion: 'supported', gap: gap ?? (risk ? 'reported-risk' : null) };
  }
  const missing = entries.some(e => e.state === 'management-assertion') ? 'unverified'
    : entries.some(e => e.state === 'forecast') ? 'forecast-only' : entries.some(e => e.state === 'stale') ? 'stale' : 'absent';
  return { ...base, conclusion: 'unresolved', gap: gap ?? missing };
}

const questions: Record<Gap, [string, string]> = {
  absent: ['Request the exact dated record for this item.', 'The record may be outstanding or outside the supplied room.'],
  unverified: ['Ask an independent reviewer to reconcile the management statement with a verified record.', 'Management and the independent reviewer may use different definitions.'],
  'forecast-only': ['Request actuals and the assumptions that produced the forecast.', 'The plan may cover a different stage of operations.'],
  unsigned: ['Have the document reviewer verify the executed revision and signatories.', 'The supplied version may still be a draft.'],
  stale: ['Request a current record and reconcile it with the older observation.', 'The copied record may reflect an earlier operating period.'],
  unreadable: ['Have the room owner restore access to the authorized record.', 'The provider or document reader may have failed.'],
  'reference-mismatch': ['Check the cited location against the exact entity, field, period and value.', 'The reference may support a related statement.'],
  'conflicting-claims': ['Reconcile the cited figures or terms and record the reason for the difference.', 'Definitions, source periods or negotiating versions may differ.'],
  'revision-unresolved': ['Confirm the source lineage and obtain the single applicable revision.', 'The room may contain a fork or a superseded copy.'],
  'reported-risk': ['Ask the reviewer what evidence would verify the proposed mitigation.', 'The documented gap may reflect incomplete work or a persistent issue.'],
};

function question(finding: Finding, reason: Gap): Issue {
  const [detail, alternativeExplanation] = questions[reason];
  return { field: finding.field, materiality: finding.materiality, reason, question: `${finding.label}. ${detail}`, alternativeExplanation,
    reviewer: finding.topic === 'financials' ? 'financial-reviewer' : finding.topic === 'documentation' || finding.topic === 'governance'
      ? 'document-reviewer' : 'diligence-reviewer' };
}

const cashFields = ['cash-balance', 'cash-outflow', 'cash-inflow'] as const;
function runway(findings: Finding[], period: string): Receipt | null {
  const inputs = [];
  let currency: string | undefined;
  for (const field of cashFields) {
    const finding = findings.find(f => f.field === field);
    if (finding?.conclusion !== 'supported' || finding.gap) return null;
    const actual = finding.entries.filter(e => e.state === 'supported');
    const value = actual[0]?.value;
    if (value?.kind !== 'money' || (currency && value.currency !== currency)) return null;
    currency = value.currency;
    inputs.push({ field, minorUnits: value.minorUnits, sources: actual.flatMap(e => e.source ? [e.source] : []) });
  }
  const [cash, out, incoming] = inputs;
  if (!currency || out!.minorUnits <= incoming!.minorUnits) return null;
  return { operation: 'runwayMonths', period, currency, inputs,
    resultMonths: FIGURES.runwayMonths(cash!.minorUnits, out!.minorUnits, incoming!.minorUnits) };
}

export async function buildMemo(input: unknown, port: DiligencePort): Promise<MemoResult> {
  const room = await readRoom(input, port);
  if (room.status !== 'scoped') return room;
  const { asOf, period } = room.request;
  const findings = room.shared.map(field => assess(field, room.claims.filter(c => c.field === field), asOf));
  const issues = findings.flatMap(f => f.gap ? [question(f, f.gap)] : []);
  if (room.partial) issues.push({ field: null, reason: 'room-partial', materiality: 'material', reviewer: 'diligence-reviewer',
    question: 'Confirm which outstanding evidence can be supplied within the authorized room.', alternativeExplanation: 'The available pack may cover only the current review scope.' });
  const receipt = runway(findings, period);
  if (!receipt && cashFields.every(field => findings.some(f => f.field === field && f.gap === null && f.conclusion === 'supported'))) {
    issues.push({ field: null, reason: 'calculation-unavailable', materiality: 'material', reviewer: 'financial-reviewer',
      question: 'Reconcile cash-flow currency and confirm whether there is positive net burn.', alternativeExplanation: 'The figures may use different currencies or describe a period without net burn.' });
  }
  const memo: Memo = { title: 'Investment committee diligence draft', policyVersion: policy.version, status: 'human-review-required', asOf, period,
    contentCoverage: issues.length ? 'evidence-gaps' : 'evidence-complete', findings, issues, receipts: receipt ? [receipt] : [],
    alternative: 'Defer consideration pending a human review of the evidence and open questions.' };
  if (memoIssues(memo).length) return { status: 'error' };
  return await recheck(room, port) ?? { status: 'draft', memo };
}

/** Presence-oriented manual checklist comparator. It cannot emit claims or an investment decision. */
export async function manualChecklist(input: unknown, port: DiligencePort): Promise<Checklist> {
  const room = await readRoom(input, port);
  if (room.status !== 'scoped') return room;
  const references = room.shared.flatMap(field => {
    const present = room.claims.filter(row => row.field === field && row.value !== null && row.channel !== 'withdrawn' && row.channel !== 'unreadable'
      && (!('signature' in fields[field]) || row.signature === 'signed')).sort((a, b) => compare(a.knownOn, b.knownOn) || compare(a.id, b.id))[0];
    return present ? [{ field, source: present.source }] : [];
  });
  const present = references.map(row => row.field);
  const flagged = room.shared.filter(f => !present.includes(f));
  return await recheck(room, port) ?? { status: 'checked', flagged, present, references, allItemsPresent: !room.partial && !flagged.length,
    inspectedRecords: new Set(room.claims.map(c => `${c.source.id}/${c.source.revision}`)).size };
}
