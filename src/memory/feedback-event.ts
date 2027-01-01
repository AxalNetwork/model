import { AxalError, compileSchema, deriveId, digestOf, parseUtc, type Sha256Digest } from '#shared';
import { SPECIALTIES, type Specialty } from '../inference/index.ts';
import type { SourcePin } from '../../eval/dataset/index.ts';

export const FEEDBACK_VERSION = 'axal.venture-feedback/1';
export type Quality = 'proposed' | 'accepted' | 'rejected' | 'edited' | 'unknown';
export type OutcomeLabel = 'beneficial' | 'neutral' | 'adverse' | 'pending' | 'censored' | 'unknown';
export type Proposal = {
  /** All digests refer to a separate, authorized registry. */
  task: Sha256Digest; goal: Sha256Digest; decisionPacket: Sha256Digest; output: Sha256Digest;
  cohort: Sha256Digest; family: Sha256Digest; work: Specialty;
  model: Sha256Digest; prompt: Sha256Digest; tools: Sha256Digest; policy: Sha256Digest;
  permission: Sha256Digest; consent: Sha256Digest;
  featureVersion: Sha256Digest; featureDigest: Sha256Digest | null; featureAt: string; exposureAt: string;
  selection: 'all-eligible' | 'selected-only' | 'unknown';
  exposure: 'shown' | 'not-shown' | 'unknown'; position: number | null;
  window: { startsAt: string; endsAt: string };
  sources: SourcePin[];
};
type Fields = {
  version: typeof FEEDBACK_VERSION; scope: Sha256Digest; attempt: Sha256Digest; origin: Sha256Digest;
  seq: number; previous: Sha256Digest; recordedAt: string; actor: string; reviewController: Sha256Digest;
};
export type FeedbackEvent = Fields & (
  | { kind: 'proposal'; proposal: Proposal }
  | { kind: 'quality'; status: Quality; reason: 'review' | 'correction' | 'unknown'; basis: Sha256Digest | null; sources: SourcePin[]; replaces: Sha256Digest | null }
  | { kind: 'outcome'; status: OutcomeLabel; reason: 'observation' | 'follow-up-ended' | 'unavailable' | 'correction' | 'unknown'; observedAt: string | null; basis: Sha256Digest | null; sources: SourcePin[]; replaces: Sha256Digest | null }
  | { kind: 'withdrawal'; reason: 'withdrawn-consent' | 'withdrawn-source' | 'invalid-provenance' }
);
export type FeedbackHead = { seq: number; digest: Sha256Digest };
export const EMPTY_FEEDBACK: FeedbackHead = Object.freeze({ seq: 0, digest: digestOf(FEEDBACK_VERSION) });

const hash = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const opaque = { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$' };
const actorId = { type: 'string', pattern: '^(agent|human|system):[a-z0-9][a-z0-9_-]{0,63}$' };
const timestamp = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' };
const positive = (maximum: number) => ({ type: 'integer', minimum: 1, maximum });
const nullable = (schema: object) => ({ oneOf: [schema, { type: 'null' }] });
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const pins = ['task', 'goal', 'decisionPacket', 'output', 'cohort', 'family', 'model', 'prompt', 'tools', 'policy', 'permission', 'consent', 'featureVersion'];
const sourcePins = (minItems: number) => ({ type: 'array', minItems, maxItems: 50, uniqueItems: true, items: closed({ sourceKey: { type: 'string', pattern: '^src_[a-z0-9_-]{1,120}$' }, revision: opaque, contentDigest: hash }) });
const proposal = closed({
  ...Object.fromEntries(pins.map((name) => [name, hash])),
  work: { enum: [...SPECIALTIES] }, featureDigest: nullable(hash), featureAt: timestamp, exposureAt: timestamp,
  selection: { enum: ['all-eligible', 'selected-only', 'unknown'] }, exposure: { enum: ['shown', 'not-shown', 'unknown'] },
  position: nullable(positive(1000)), window: closed({ startsAt: timestamp, endsAt: timestamp }),
  sources: sourcePins(1),
});
const fields = { version: { const: FEEDBACK_VERSION }, scope: hash, attempt: hash, origin: hash, seq: positive(Number.MAX_SAFE_INTEGER),
  previous: hash, recordedAt: timestamp, actor: actorId, reviewController: hash };
const labels = { basis: nullable(hash), sources: sourcePins(0), replaces: nullable(hash) };
const issues = compileSchema({ oneOf: [
  closed({ ...fields, kind: { const: 'proposal' }, proposal }),
  closed({ ...fields, ...labels, kind: { const: 'quality' }, status: { enum: ['proposed', 'accepted', 'rejected', 'edited', 'unknown'] },
    reason: { enum: ['review', 'correction', 'unknown'] } }),
  closed({ ...fields, ...labels, kind: { const: 'outcome' }, status: { enum: ['beneficial', 'neutral', 'adverse', 'pending', 'censored', 'unknown'] },
    reason: { enum: ['observation', 'follow-up-ended', 'unavailable', 'correction', 'unknown'] }, observedAt: nullable(timestamp) }),
  closed({ ...fields, kind: { const: 'withdrawal' }, reason: { enum: ['withdrawn-consent', 'withdrawn-source', 'invalid-provenance'] } }),
] });

export const rejectFeedback = (message: string): never => { throw new AxalError('FEEDBACK_REFUSED', message); };
export const feedbackInstant = (value: string): number => {
  try { return parseUtc(value); } catch { return rejectFeedback('feedback time must be an exact UTC instant'); }
};

export function parseFeedback(value: unknown): FeedbackEvent {
  if (issues(value).length) rejectFeedback('feedback event has an invalid shape');
  const event = structuredClone(value) as FeedbackEvent;
  const recorded = feedbackInstant(event.recordedAt);
  if (event.kind === 'proposal') {
    const p = event.proposal, start = feedbackInstant(p.window.startsAt), end = feedbackInstant(p.window.endsAt), exposed = feedbackInstant(p.exposureAt);
    if (feedbackInstant(p.featureAt) > exposed || exposed > recorded || exposed > start || start >= end
      || (p.position !== null && p.exposure !== 'shown')
      || new Set(p.sources.map((s) => digestOf([s.sourceKey, s.revision]))).size !== p.sources.length) rejectFeedback('proposal has inconsistent timing, exposure or lineage');
  }
  if (event.kind === 'quality' && ['accepted', 'edited', 'rejected'].includes(event.status) && (!event.basis || !event.sources.length)) rejectFeedback('quality verdict needs evidence');
  if (event.kind === 'outcome') {
    const measured = ['beneficial', 'neutral', 'adverse', 'censored'].includes(event.status);
    if ((measured ? !event.observedAt || !event.basis || !event.sources.length : event.observedAt !== null || event.basis !== null)
      || (event.observedAt !== null && feedbackInstant(event.observedAt) > recorded)) rejectFeedback('outcome has inconsistent observation evidence');
  }
  if ((event.kind === 'quality' || event.kind === 'outcome')
    && new Set(event.sources.map((s) => digestOf([s.sourceKey, s.revision]))).size !== event.sources.length) rejectFeedback('feedback source pin is ambiguous');
  return event;
}

/** A reviewer signs this artifact subject through the existing review authority. */
export function feedbackSubject(event: FeedbackEvent): { id: string; digest: Sha256Digest } {
  const digest = digestOf(event);
  return { id: deriveId('art', digest), digest };
}

/** The checkpoint includes the particular accepted review, as well as the event and its predecessor. */
export function feedbackLink(event: FeedbackEvent, review: Sha256Digest): FeedbackHead {
  return { seq: event.seq, digest: digestOf({ event, review }) };
}
