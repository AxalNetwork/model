import { digestOf, type Sha256Digest } from '#shared';
import { parseTrainingSet, type Example, type TrainingSet } from '../../eval/dataset/index.ts';
import { feedbackInstant, rejectFeedback, type FeedbackHead } from './feedback-event.ts';
import type { FeedbackAttempt } from './feedback.ts';

const minimum = 5;
function counts(rows: FeedbackAttempt[]) {
  const count = (where: (r: FeedbackAttempt) => boolean) => rows.filter(where).length;
  return {
    attempts: rows.length, exposed: count((r) => r.proposal.exposure === 'shown'),
    exposureUnknown: count((r) => r.proposal.exposure === 'unknown'),
    selectedOnly: count((r) => r.proposal.selection === 'selected-only'), selectionUnknown: count((r) => r.proposal.selection === 'unknown'),
    qualityReviewed: count((r) => ['accepted', 'rejected', 'edited'].includes(r.quality)),
    qualityAccepted: count((r) => r.quality === 'accepted'), qualityDisputed: count((r) => r.quality === 'disputed'),
    observed: count((r) => ['beneficial', 'neutral', 'adverse'].includes(r.outcome)),
    pending: count((r) => r.outcome === 'pending'), censored: count((r) => r.outcome === 'censored'),
    unknown: count((r) => r.outcome === 'unknown'), outcomeDisputed: count((r) => r.outcome === 'disputed'),
    delayed: count((r) => r.delayed), missingFeatures: count((r) => !r.proposal.featureDigest),
    featureVersions: new Set(rows.map((r) => r.proposal.featureVersion)).size,
  };
}
type Counts = ReturnType<typeof counts>;
export type FeedbackMetrics = {
  basis: 'observational'; minimumCohort: number; summary: Counts | null;
  cohorts: { cohort: Sha256Digest; counts: Counts }[]; suppressedCohorts: number;
  positions: { position: number; counts: Counts }[];
  featureShift: { exposureCutoff: string; earlier: Counts; later: Counts; onlyEarlierVersions: number; onlyLaterVersions: number } | null;
};

export function metrics(rows: FeedbackAttempt[], size: number, splitAt?: string): FeedbackMetrics {
  if (!Number.isSafeInteger(size) || size < minimum) rejectFeedback('feedback cohort floor is too small');
  const groups = new Map<Sha256Digest, FeedbackAttempt[]>();
  for (const row of rows) {
    const group = groups.get(row.proposal.cohort) ?? [];
    group.push(row);
    groups.set(row.proposal.cohort, group);
  }
  const eligible = (group: FeedbackAttempt[]) => new Set(group.map((r) => r.proposal.family)).size >= size;
  const cohorts = [...groups].sort(([a], [b]) => a.localeCompare(b)).flatMap(([cohort, group]) => eligible(group) ? [{ cohort, counts: counts(group) }] : []);
  const byPosition = new Map<number, FeedbackAttempt[]>();
  for (const row of rows) {
    if (row.proposal.position === null) continue;
    const group = byPosition.get(row.proposal.position) ?? [];
    group.push(row);
    byPosition.set(row.proposal.position, group);
  }
  const positions = [...byPosition].sort(([a], [b]) => a - b).flatMap(([position, group]) => eligible(group) ? [{ position, counts: counts(group) }] : []);
  let featureShift: FeedbackMetrics['featureShift'] = null;
  if (splitAt !== undefined) {
    feedbackInstant(splitAt);
    const earlier = rows.filter((r) => r.proposal.exposureAt < splitAt), later = rows.filter((r) => r.proposal.exposureAt >= splitAt);
    if (eligible(earlier) && eligible(later)) {
      const a = new Set(earlier.map((r) => r.proposal.featureVersion)), b = new Set(later.map((r) => r.proposal.featureVersion));
      featureShift = { exposureCutoff: splitAt, earlier: counts(earlier), later: counts(later),
        onlyEarlierVersions: [...a].filter((v) => !b.has(v)).length, onlyLaterVersions: [...b].filter((v) => !a.has(v)).length };
    }
  }
  return { basis: 'observational', minimumCohort: size, summary: eligible(rows) ? counts(rows) : null,
    cohorts, suppressedCohorts: groups.size - cohorts.length, positions, featureShift };
}

type Candidate = {
  attempt: Sha256Digest; task: Sha256Digest; output: Sha256Digest; work: Example['work']; family: Sha256Digest; split: Example['split'];
  author: Extract<Example['author'], { type: 'model' }>; sources: Example['sources']; review: Sha256Digest[];
  featureVersion: Sha256Digest; featureDigest: Sha256Digest; decisionPacket: Sha256Digest;
};
export type CandidateManifest = {
  version: 'axal.feedback-candidates/1'; grants: 'nothing'; scope: Sha256Digest; asOf: string; splitAt: string;
  feedback: FeedbackHead; withdrawals: string; candidates: Candidate[]; blocked: { quality: number; missingFeatures: number; temporal: number; lineage: number; overlapping: number };
};
type ManifestInput = Omit<CandidateManifest, 'version' | 'grants' | 'candidates' | 'blocked'> & { rows: FeedbackAttempt[] };

export function candidateManifest({ rows, ...pins }: ManifestInput): CandidateManifest {
  if (feedbackInstant(pins.splitAt) >= feedbackInstant(pins.asOf)) rejectFeedback('validation cutoff must precede the observation cutoff');
  const blocked = { quality: 0, missingFeatures: 0, temporal: 0, lineage: 0, overlapping: 0 }, staged: Candidate[] = [];
  for (const row of rows) {
    const p = row.proposal, split = p.exposureAt < pins.splitAt ? 'training' : 'validation';
    if (row.quality !== 'accepted') { blocked.quality++; continue; }
    if (!p.featureDigest) { blocked.missingFeatures++; continue; }
    if (split === 'training' && (!row.qualityKnownAt || row.qualityKnownAt >= pins.splitAt)) { blocked.temporal++; continue; }
    if (row.qualitySources.length > 50 || new Set(row.qualitySources.map((s) => digestOf([s.sourceKey, s.revision]))).size !== row.qualitySources.length) {
      blocked.lineage++;
      continue;
    }
    staged.push({ attempt: row.attempt, task: p.task, output: p.output, work: p.work, family: p.family, split,
      author: { type: 'model', digest: p.model }, sources: row.qualitySources, review: [row.proposalReview, ...row.qualityReviews],
      featureVersion: p.featureVersion, featureDigest: p.featureDigest, decisionPacket: p.decisionPacket });
  }
  const trainingFamilies = new Set(staged.filter((e) => e.split === 'training').map((e) => e.family));
  const splitFamilies = new Set(staged.filter((e) => e.split === 'validation' && trainingFamilies.has(e.family)).map((e) => e.family));
  const occurrences = new Map<Sha256Digest, number>();
  for (const e of staged) occurrences.set(e.output, (occurrences.get(e.output) ?? 0) + 1);
  const candidates = staged.filter((e) => !splitFamilies.has(e.family) && occurrences.get(e.output) === 1).sort((a, b) => a.attempt.localeCompare(b.attempt));
  blocked.overlapping = staged.length - candidates.length;
  return { version: 'axal.feedback-candidates/1', grants: 'nothing', ...pins, candidates, blocked };
}

export type CandidateMaterial = Pick<Example, 'messages' | 'refuses'>;

/** Rebind separately held content to the approved digest and the existing validator's exact input shape. */
export function assembleFeedbackSet(manifest: CandidateManifest, resolve: (output: Sha256Digest) => CandidateMaterial | null): TrainingSet {
  const examples = manifest.candidates.map((c): Example => {
    const material = resolve(c.output);
    if (!material || digestOf({ messages: material.messages, refuses: material.refuses }) !== c.output) return rejectFeedback('candidate content differs from the reviewed output digest');
    return { id: c.attempt.replace('sha256:', 'fb-'), work: c.work, split: c.split, family: c.family.replace('sha256:', 'fb-'),
      author: c.author, sources: c.sources, messages: structuredClone(material.messages), refuses: material.refuses };
  });
  return parseTrainingSet({ schemaVersion: 'axal.training-set/1', id: manifest.scope.replace('sha256:', 'fb-'),
    revision: Math.max(1, manifest.feedback.seq), purpose: 'venture_feedback_candidate', examples });
}
