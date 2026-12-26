import { compileSchema, deriveId, digestOf, scanValue, type Link } from '#shared';
import { refuse } from './error.ts';

export const LESSON_KINDS = ['accepted_fix', 'rejected_patch', 'failed_approach', 'architecture_decision', 'security_finding', 'incident_root_cause'] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];
/** A lesson about something that did not work says only what to avoid, and only inside its own bounds. */
export const isNegative = (k: LessonKind): boolean => k === 'rejected_patch' || k === 'failed_approach' || k === 'security_finding';

export type Lesson = {
  id: string; digest: string; format: 'lesson/1'; project: string; kind: LessonKind;
  /** A stable name for the question the lesson answers. Two current answers to one topic are a conflict. */
  topic: string;
  title: string; guidance: string; rootCause: string | null;
  scope: { repository: string; paths: string[]; symbols: { path: string; name: string; digest: string }[] };
  /** Full commits. `change` is the fix or the rejected patch, whichever `kind` says. */
  base: string; change: string | null;
  evidence: Link[];
  /** The rights key of every SourceRef in `evidence`: what a withdrawal names. */
  sourceKeys: { source: string; key: string; /** Digest of the whole file, so that a withdrawal of a copy is noticed. */ file: string | null }[];
  failedAttempts: { summary: string; reason: string; receipt: string | null }[];
  tests: { name: string; receipt: string }[];
  /** The Review of the underlying change, not of this lesson. */
  outcomeReview: string | null;
  confidence: 'low' | 'medium' | 'high';
  applicability: { dependencies: { name: string; version: string }[]; decisions: { id: string; digest: string }[]; bounds: string };
  /** Never training. The other uses need their own rights decision, so they are named here only to restrict further. */
  restrictions: string[];
  supersedes: string[];
  author: string; createdAt: string; expiresAt: string;
};
export type LessonDraft = Omit<Lesson, 'id' | 'digest' | 'format'>;

const c = (name: string) => ({ $ref: `https://axal.vc/model/contracts/v1/common.schema.json#/$defs/${name}` });
const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max });
const list = (items: object, max = 50, min = 0) => ({ type: 'array', items, maxItems: max, minItems: min });
const nullable = (s: object) => ({ anyOf: [s, { type: 'null' }] });
const obj = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const issuesOf = compileSchema(obj({
  id: { type: 'string', pattern: '^art_[0-9a-f]{32}$' }, digest: c('Digest'), format: { const: 'lesson/1' }, project: c('Project'), kind: { enum: [...LESSON_KINDS] },
  topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9/-]{2,120}$' }, title: text(200), guidance: text(2000), rootCause: nullable(text(1000)),
  scope: obj({ repository: { type: 'string', pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$', maxLength: 200 }, paths: list(c('RepoPath'), 20, 1), symbols: list(obj({ path: c('RepoPath'), name: text(200), digest: c('Digest') })) }),
  base: c('SourceSha'), change: nullable(c('SourceSha')), evidence: list(c('Link'), 50, 1), sourceKeys: list(obj({ source: c('RecordId'), key: text(200), file: nullable(c('Digest')) })),
  failedAttempts: list(obj({ summary: text(500), reason: text(500), receipt: nullable(c('RecordId')) }), 20), tests: list(obj({ name: text(200), receipt: c('RecordId') })),
  outcomeReview: nullable(c('RecordId')), confidence: { enum: ['low', 'medium', 'high'] },
  applicability: obj({ dependencies: list(obj({ name: text(200), version: text(100) })), decisions: list(obj({ id: text(100), digest: c('Digest') })), bounds: { type: 'string', maxLength: 500 } }),
  restrictions: list(text(100), 10), supersedes: list({ type: 'string', pattern: '^art_[0-9a-f]{32}$' }), author: c('ActorId'), createdAt: c('Timestamp'), expiresAt: c('Timestamp'),
}));

/** The id comes from the content, so an edited lesson is a new lesson that needs its own review. */
export function sealLesson(draft: LessonDraft): Lesson {
  const body = { format: 'lesson/1' as const, ...draft }, id = deriveId('art', body);
  return assertLesson({ ...body, id, digest: digestOf({ ...body, id }) });
}
export function assertLesson(value: unknown): Lesson {
  if (issuesOf(value).length) refuse('LESSON_INVALID', 'the lesson does not match its schema');
  if (scanValue(value).length) refuse('LESSON_INVALID', 'the lesson contains what looks like a secret or a private reference');
  const l = value as Lesson, { digest, ...rest } = l, { id, ...body } = rest;
  if (digest !== digestOf(rest) || id !== deriveId('art', body)) refuse('LESSON_INVALID', 'the lesson does not match its digest');
  if (l.expiresAt <= l.createdAt) refuse('LESSON_INVALID', 'the lesson expires before it begins');
  return l;
}
export const lessonSubject = (l: Lesson): Link => ({ rel: 'subject', kind: 'Artifact', id: l.id, digest: l.digest });
