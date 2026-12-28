/** The answer to one engineering question. A person reads it as text, a program as JSON, and both see the same record. */
import { digestOf } from '#shared';

export const ANSWER_VERSION = 'axal.question-answer/1' as const;
/** Every way in which an answer stays away or stays incomplete. docs/operations/questions.md explains each one. */
export const REASONS = [
  'SERVICE_DISABLED', 'QUESTION_INVALID', 'PROJECT_MISMATCH', 'RIGHTS_DENIED', 'REVOCATIONS_UNAVAILABLE',
  'SNAPSHOT_MISSING', 'SNAPSHOT_MISMATCH', 'SNAPSHOT_CHANGED', 'NO_VISIBLE_EVIDENCE', 'NOTHING_FOUND', 'AMBIGUOUS',
  'WEAK_EVIDENCE', 'CONFLICTING_EVIDENCE', 'OUTDATED_EVIDENCE', 'EVIDENCE_WITHDRAWN',
  'NEEDS_LIVE_OBSERVATION', 'OBSERVATION_STALE', 'OBSERVATION_REFUSED', 'UNRESOLVED_RELATIONSHIPS', 'READER_LIMITED',
] as const;
export type ReasonCode = (typeof REASONS)[number];

export type Place =
  | { kind: 'source'; path: string; startLine: number; endLine: number; commit: string; blob: string }
  | { kind: 'passage'; source: string; revision: string; locator: string; digest: string }
  | { kind: 'observation'; id: string; observedAt: string; source: string; digest: string };
export type Claim = {
  text: string;
  /**
   * `source_fact`: a rule read it from the source, so it says what is written and not what runs. `quote`: the words of a
   * passage, and nobody checked whether they are true. `observation`: a dated reading that a connector delivered.
   */
  kind: 'source_fact' | 'quote' | 'observation';
  evidenceState: 'observed'; places: Place[];
};
export type QuestionAnswer = {
  schemaVersion: typeof ANSWER_VERSION;
  status: 'answered' | 'partial' | 'abstained';
  question: string;
  /** Which fixed form took the question, `passages` for a search in text, or null when nothing ran. */
  form: string | null;
  reasons: ReasonCode[];
  claims: Claim[];
  /** Two passages that disagree. Neither is an answer. */
  conflicts: { a: Place; b: Place }[];
  /** Where to look after a refusal. Nobody claims that these places answer. */
  leads: Place[];
  /** What could not be followed, and could change the answer. */
  unresolved: { what: string; count: number }[];
  limitations: string[];
  /** Facts from source have no number: a rule found them or it did not. A search has the calibration of the retrieval module. */
  confidence: { basis: 'source-rule' | 'calibrated-search' | 'observation' | 'none'; value: number | null };
  project: string; repository: string; commit: string;
  snapshot: { manifestDigest: string; graphDigest: string; indexerVersion: string } | null;
  permissions: { lanes: string[]; seesWholeCommit: boolean } | null;
  /** When the newest observation behind this answer was made. Null: the answer says nothing about a running system. */
  observedAt: string | null;
  checkedAt: string;
  /** Over everything except `checkedAt`. The same question on the same evidence gives the same digest. */
  digest: string;
};

export const seal = (body: Omit<QuestionAnswer, 'digest'>): QuestionAnswer => ({ ...body, digest: answerDigest(body) });
export function answerDigest(answer: Omit<QuestionAnswer, 'digest'> & { digest?: string }): string {
  const { checkedAt: _checkedAt, digest: _digest, ...rest } = answer;
  return digestOf(rest);
}

/** File names and quotes come from a repository. Control characters could rewrite what a terminal shows. */
const plain = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '\ufffd');
export const placeText = (p: Place): string => (p.kind === 'source' ? `${p.path}:${p.startLine}${p.endLine > p.startLine ? `-${p.endLine}` : ''}`
  : p.kind === 'passage' ? `${p.source} ${p.locator} @ ${p.revision.slice(0, 12)}` : `${p.source} ${p.id}, observed ${p.observedAt}`);

export function renderAnswer(a: QuestionAnswer): string {
  const head = { answered: 'Answer', partial: 'Partial answer', abstained: 'No answer' }[a.status];
  const block = (title: string, lines: string[]): string[] => (lines.length ? ['', `${title}:`, ...lines.map((l) => `  ${l.replaceAll('\n', '\n    ')}`)] : []);
  return plain([
    `${head}${a.reasons.length ? ` (${a.reasons.join(', ')})` : ''}`,
    ...a.claims.flatMap((c, i) => [`  [${i + 1}] ${c.kind === 'quote' ? `"${c.text}"` : c.text}`.replaceAll('\n', '\n      '), ...c.places.map((p) => `      ${placeText(p)}`)]),
    ...block('These disagree', a.conflicts.map((c) => `${placeText(c.a)}  <>  ${placeText(c.b)}`)),
    ...block('Places to look', a.leads.map(placeText)),
    ...block('Not resolved', a.unresolved.map((u) => `${u.what}${u.count > 1 ? ` (${u.count})` : ''}`)),
    ...block('Limits', a.limitations),
    '', `${a.repository} @ ${a.commit}`,
    `confidence: ${a.confidence.basis}${a.confidence.value === null ? '' : ` ${a.confidence.value}`} · observed: ${a.observedAt ?? 'nothing live'} · checked: ${a.checkedAt}`, `digest: ${a.digest}`,
  ].join('\n'));
}
