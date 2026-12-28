import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';
import { packIssues, type PrivatePack, type SourceReader, type SplitManifest } from '../spec/index.ts';
import { evidenceOf, freezeQuestions, questionsOf, type CandidateLimits, type Labelled } from './candidate.ts';

/**
 * Which files each question shows. Somebody writes it who has not read the answers, before the run, and the
 * signed plan covers it. It says who, because a selection made with the answers in hand gives them away.
 */
export type EvidenceSelection = { schemaVersion: 'axal.evidence-selection/1'; packCommitment: Sha256Digest; selectedBy: string; sawAnswers: false; files: Record<string, string[]> };
const selectionIssues = compileSchema({
  type: 'object', additionalProperties: false, required: ['schemaVersion', 'packCommitment', 'selectedBy', 'sawAnswers', 'files'],
  properties: {
    schemaVersion: { const: 'axal.evidence-selection/1' }, packCommitment: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, selectedBy: { type: 'string', pattern: '^(human|agent):[a-z0-9-]{1,60}$' }, sawAnswers: { const: false },
    files: { type: 'object', additionalProperties: { type: 'array', minItems: 1, maxItems: 40, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 300 } } },
  },
});

/**
 * The part of a sealed pack that measures reasoning about a codebase: every question with a cited answer, and not
 * a choice of them. The pack has to be the one that the public manifest committed to.
 */
export function codebaseCases(manifest: SplitManifest, pack: PrivatePack, selection: unknown, read: SourceReader): Labelled[] {
  const bad = (code: string, why: string): never => { throw new AxalError(code, why); };
  // Codes only: the text of an issue can name a private case.
  const broken = packIssues(manifest, pack); if (broken.length) bad(broken[0]!.code, 'the pack is not the committed one');
  if (selectionIssues(selection).length) bad('SELECTION_INVALID', 'the choice of files does not fit its form');
  const s = selection as EvidenceSelection;
  if (s.packCommitment !== manifest.packCommitment) bad('SELECTION_INVALID', 'the choice of files is for another pack');
  const cases = pack.cases.filter((c) => c.prompt.grader === 'answer_with_citations').sort((a, b) => (a.prompt.caseId < b.prompt.caseId ? -1 : 1));
  if (Object.keys(s.files).sort().join() !== cases.map((c) => c.prompt.caseId).join()) bad('SELECTION_INVALID', 'files are needed for every question of this kind, and for no other');
  const out = cases.map((c): Labelled => ({ prompt: c.prompt, gold: c.gold, files: s.files[c.prompt.caseId]! }));
  const limits: CandidateLimits = { maxOutputTokens: 1, callTimeoutMs: 1, loadTimeoutMs: 1, seed: 1, maxEvidenceBytes: 1 };
  evidenceOf(freezeQuestions({ specialty: 'codebase_reasoning', questions: questionsOf(out), repeats: 1, limits }), read);
  return out;
}
/** What one can say about these cases in public. */
export const casesSummary = (cases: readonly Labelled[]) => ({ cases: cases.length, answerable: cases.filter((c) => c.gold.answerable).length, critical: cases.filter((c) => c.prompt.severity === 'critical').length, facts: cases.reduce((n, c) => n + c.gold.facts.length, 0), digest: digestOf(questionsOf(cases)) });
