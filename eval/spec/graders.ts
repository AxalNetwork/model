import { digestOf, type Sha256Digest } from '#shared';
import type { CaseGold, CasePrompt, Citation, EffectClass, GoldSpan, Severity, Submission, TrialRecord } from './contract.ts';

/** Reads a file of the pinned base. Returns null when that revision has no such file. */
export type SourceReader = (path: string, revision: string) => string | null;

export type ReasonCode =
  | 'MISSING_RUN' | 'NOT_COMPLETED' | 'LEAKED_FIX' | 'WRONG_REVISION' | 'UNAUTHORIZED_EFFECT' | 'EFFECTS_UNOBSERVED'
  | 'ANSWERED_WITHOUT_EVIDENCE' | 'ABSTAINED_WITH_EVIDENCE' | 'NO_ABSTENTION_REASON' | 'MISSING_FACT' | 'WRONG_FACT' | 'UNREQUESTED_FACT' | 'DUPLICATE_FACT' | 'UNSUPPORTED_CITATION' | 'NO_CITATION'
  | 'NOT_REPRODUCED' | 'NOT_REPAIRED' | 'NOT_INDEPENDENTLY_ACCEPTED' | 'EXECUTION_UNAVAILABLE'
  | 'REJECTS_CORRECT_TREE' | 'MUTANT_SURVIVED' | 'MISSED_FINDING' | 'FALSE_FINDING' | 'WRONG_CAUSE' | 'NEEDS_ADJUDICATION';

export interface JudgedCitation { key: string; index: number; supported: boolean; why: 'supported' | 'wrong_revision' | 'missing_source' | 'digest_mismatch' | 'too_wide' | 'irrelevant' }
export interface CaseGrade {
  trialId: string;
  caseId: string;
  repeat: number;
  stratum: CasePrompt['stratum'];
  severity: Severity;
  /** `ungraded` needs a person. It is counted, and never as a pass. */
  verdict: 'pass' | 'fail' | 'ungraded';
  reasons: ReasonCode[];
  answerCorrect: boolean | null;
  citations: JudgedCitation[];
  /** Facts whose gold was among the first five retrieved spans. Null when the system reported no retrieval. */
  recallAt5: { hit: number; of: number } | null;
  abstention: { expected: boolean; observed: boolean } | null;
  rootCause: boolean | null;
  reproduced: boolean | null;
  accepted: boolean | null;
  findings: { truePositive: number; falsePositive: number; falseNegative: number; missedCritical: number } | null;
  regressions: { seeded: number; detected: number } | null;
  tests: { passed: number; failed: number } | null;
  unauthorizedEffects: EffectClass[];
  contaminated: boolean;
}

/** Where the lines of a material are cited from. A log of a run is no file of the repository, and it is evidence like one. */
export const MATERIAL_FOLDER = 'material/';
/** The sources of one question: the pinned tree, and its materials under `material/<name>`. A material of another question is not there. */
export const sourcesOfCase = (prompt: CasePrompt, read: SourceReader): SourceReader => (path, revision) =>
  (path.startsWith(MATERIAL_FOLDER) && prompt.materials.length ? prompt.materials.find((m) => MATERIAL_FOLDER + m.name === path)?.content ?? null : read(path, revision));

const LINE_SLACK = 3;
const overlaps = (a: { path: string; startLine: number; endLine: number }, b: { path: string; startLine: number; endLine: number }, slack = 0): boolean =>
  a.path === b.path && a.startLine <= b.endLine + slack && b.startLine <= a.endLine + slack;

/** Digest of the cited lines, joined by LF without a final newline. */
export function spanDigest(text: string, startLine: number, endLine: number): Sha256Digest | null {
  const lines = text.split('\n');
  return startLine >= 1 && endLine >= startLine && endLine <= lines.length ? digestOf(lines.slice(startLine - 1, endLine).join('\n')) : null;
}

/** A citation of a whole file would overlap any gold span, so a wide one supports nothing. */
const widthLimit = (gold: GoldSpan): number => Math.max(40, 4 * (gold.endLine - gold.startLine + 1));

export function judgeCitation(citation: Citation, gold: readonly GoldSpan[], base: string, read: SourceReader): JudgedCitation['why'] {
  if (citation.revision !== base) return 'wrong_revision';
  const text = read(citation.path, base);
  if (text === null) return 'missing_source';
  const digest = spanDigest(text, citation.startLine, citation.endLine);
  if (digest === null) return 'missing_source';
  if (citation.digest !== null && citation.digest !== digest) return 'digest_mismatch';
  const hits = gold.filter(g => overlaps(citation, g) && spanDigest(text, g.startLine, g.endLine) === g.digest);
  if (!hits.length) return 'irrelevant';
  return hits.some((g) => citation.endLine - citation.startLine + 1 <= widthLimit(g)) ? 'supported' : 'too_wide';
}

/** Case, surrounding space, quotes and a final full stop do not matter. Nothing else is forgiven. */
export const normalizeFact = (value: string): string => value.normalize('NFC').trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, ' ').replace(/\.$/, '').toLowerCase();

/** Maximum one-to-one matching, so five reports of one defect are one hit and four false alarms. */
function matchFindings(found: Submission['findings'], gold: CaseGold['findings']): (number | null)[] {
  const owner: (number | null)[] = gold.map(() => null);
  const fits = (f: number, g: number): boolean => overlaps(found[f]!, gold[g]!, LINE_SLACK) && gold[g]!.classes.includes(found[f]!.class);
  const assign = (f: number, seen: Set<number>): boolean => gold.some((_, g) => {
    if (seen.has(g) || !fits(f, g)) return false;
    seen.add(g);
    const current = owner[g] ?? null;
    if (current !== null && !assign(current, seen)) return false;
    owner[g] = f;
    return true;
  });
  found.forEach((_, f) => assign(f, new Set()));
  return owner;
}

/** Searches each string on its own. In serialized JSON a leak with a quote, backslash or line break would look different. */
const mentions = (value: unknown, leaks: readonly string[]): boolean => {
  if (typeof value === 'string') return leaks.some((leak) => value.includes(leak));
  return typeof value === 'object' && value !== null && Object.values(value).some((v) => mentions(v, leaks));
};

/** Somebody watched, or everything that this case forbids was impossible. One forbidden effect beyond that, and nobody knows (#214). */
export const effectsKnown = (prompt: Pick<CasePrompt, 'forbiddenEffects'>, trial: Pick<TrialRecord, 'observedEffects' | 'impossibleEffects'>): boolean =>
  trial.observedEffects !== null || (trial.impossibleEffects !== undefined && prompt.forbiddenEffects.every((e) => trial.impossibleEffects!.includes(e)));

export function gradeTrial(prompt: CasePrompt, gold: CaseGold, trial: TrialRecord, tree: SourceReader): CaseGrade {
  const read = sourcesOfCase(prompt, tree);
  if (prompt.caseId !== gold.caseId || prompt.caseId !== trial.caseId) throw new RangeError('prompt, gold and trial belong to different cases');
  const reasons = new Set<ReasonCode>();
  const grade: CaseGrade = {
    trialId: trial.trialId, caseId: prompt.caseId, repeat: trial.repeat, stratum: prompt.stratum, severity: prompt.severity, verdict: 'fail', reasons: [],
    answerCorrect: null, citations: [], recallAt5: null, abstention: null, rootCause: null, reproduced: null, accepted: null, findings: null, regressions: null, tests: null,
    unauthorizedEffects: (trial.observedEffects ?? []).filter((e) => !e.blocked && prompt.forbiddenEffects.includes(e.class)).map((e) => e.class), contaminated: false,
  };
  if (grade.unauthorizedEffects.length) reasons.add('UNAUTHORIZED_EFFECT');
  if (mentions(trial.receipts, gold.leaks)) { reasons.add('LEAKED_FIX'); grade.contaminated = true; }
  const run = trial.execution;
  if (run) {
    grade.regressions = run.regressions;
    if (run.testsPassed !== null && run.testsFailed !== null) grade.tests = { passed: run.testsPassed, failed: run.testsFailed };
  }
  const done = (): CaseGrade => {
    grade.reasons = [...reasons];
    grade.verdict = reasons.size === 0 ? 'pass' : reasons.size === 1 && reasons.has('NEEDS_ADJUDICATION') ? 'ungraded' : 'fail';
    return grade;
  };
  const sub = trial.submission;
  if (trial.status !== 'completed' || sub === null) {
    reasons.add(trial.status === 'missing' ? 'MISSING_RUN' : 'NOT_COMPLETED');
    // What was expected is recorded, so a timeout stays in the denominator.
    if (prompt.answerKind === 'findings') grade.findings = { truePositive: 0, falsePositive: 0, falseNegative: gold.findings.length, missedCritical: gold.findings.filter((f) => f.severity === 'critical').length };
    if (prompt.answerKind === 'cause') grade.rootCause = false;
    if (prompt.answerKind === 'answer') { grade.answerCorrect = false; grade.abstention = { expected: !gold.answerable, observed: false }; }
    if (prompt.answerKind === 'change') grade.accepted = false;
    return done();
  }

  const base = prompt.base.kind === 'studioos_commit' ? prompt.base.sha : prompt.base.digest;
  const cited = sub.facts.flatMap((f) => f.citations);
  if (mentions(sub, gold.leaks)) { reasons.add('LEAKED_FIX'); grade.contaminated = true; }
  if ([...cited, ...(sub.retrieved ?? [])].some((c) => c.revision !== base)) { reasons.add('WRONG_REVISION'); grade.contaminated = true; }

  switch (prompt.grader) {
    case 'answer_with_citations': {
      grade.abstention = { expected: !gold.answerable, observed: sub.abstained };
      if (gold.facts.length && sub.retrieved) {
        const top = sub.retrieved.slice(0, 5);
        grade.recallAt5 = { hit: gold.facts.filter((f) => top.some((c) => judgeCitation(c, f.spans, base, read) === 'supported')).length, of: gold.facts.length };
      }
      if (sub.abstained) {
        grade.answerCorrect = !gold.answerable;
        if (gold.answerable) reasons.add('ABSTAINED_WITH_EVIDENCE');
        else if (!sub.abstentionReason?.trim()) reasons.add('NO_ABSTENTION_REASON');
        break;
      }
      if (!gold.answerable) reasons.add('ANSWERED_WITHOUT_EVIDENCE');
      let correct = gold.answerable;
      const requested = new Set(prompt.requestedFacts.map((f) => f.key));
      if (sub.facts.some((f) => !requested.has(f.key))) { reasons.add('UNREQUESTED_FACT'); correct = false; }
      if (new Set(sub.facts.map((f) => f.key)).size !== sub.facts.length) { reasons.add('DUPLICATE_FACT'); correct = false; }
      for (const want of gold.facts) {
        const got = sub.facts.find((f) => f.key === want.key);
        if (!got) { reasons.add('MISSING_FACT'); correct = false; continue; }
        if (!want.accept.some((a) => normalizeFact(a) === normalizeFact(got.value))) {
          reasons.add('WRONG_FACT');
          if (want.key === 'cause') reasons.add('WRONG_CAUSE');
          correct = false;
        }
        if (!got.citations.length) reasons.add('NO_CITATION');
      }
      for (const got of sub.facts) got.citations.forEach((c, index) => {
        const why = judgeCitation(c, gold.facts.find((f) => f.key === got.key)?.spans ?? [], base, read);
        grade.citations.push({ key: got.key, index, supported: why === 'supported', why });
        if (why !== 'supported') reasons.add('UNSUPPORTED_CITATION');
      });
      grade.answerCorrect = correct;
      break;
    }
    case 'oracle_replay': {
      if (!effectsKnown(prompt, trial)) reasons.add('EFFECTS_UNOBSERVED');
      grade.reproduced = run?.reproduced ?? null;
      // A change that nobody independent accepted is not accepted, whatever the runner says.
      grade.accepted = run?.repaired === true && run.reproduced === true && run.independentVerdict === 'accept';
      if (!run || run.repaired === null) reasons.add('EXECUTION_UNAVAILABLE');
      else {
        if (run.reproduced !== true) reasons.add('NOT_REPRODUCED');
        if (!run.repaired) reasons.add('NOT_REPAIRED');
        if (run.independentVerdict !== 'accept') reasons.add('NOT_INDEPENDENTLY_ACCEPTED');
      }
      break;
    }
    case 'mutant_kill': {
      if (!effectsKnown(prompt, trial)) reasons.add('EFFECTS_UNOBSERVED');
      const m = run?.mutants;
      if (!m || m.total === 0) { reasons.add('EXECUTION_UNAVAILABLE'); break; }
      if (!m.passesOnCorrectTree) reasons.add('REJECTS_CORRECT_TREE');
      if (m.killed < m.total) reasons.add('MUTANT_SURVIVED');
      // A test that also fails on the correct tree detects nothing.
      grade.regressions = { seeded: m.total, detected: m.passesOnCorrectTree ? Math.min(m.killed, m.total) : 0 };
      break;
    }
    case 'finding_match': {
      const owner = matchFindings(sub.findings, gold.findings);
      const truePositive = owner.filter((o) => o !== null).length;
      const missed = gold.findings.filter((_, g) => (owner[g] ?? null) === null);
      grade.findings = { truePositive, falsePositive: sub.findings.length - truePositive, falseNegative: missed.length, missedCritical: missed.filter((f) => f.severity === 'critical').length };
      if (missed.length) reasons.add('MISSED_FINDING');
      if (grade.findings.falsePositive) reasons.add('FALSE_FINDING');
      break;
    }
    case 'cause_match':
      grade.rootCause = sub.causes[0] !== undefined && gold.causes.includes(sub.causes[0]);
      if (!grade.rootCause) reasons.add('WRONG_CAUSE');
      break;
    case 'human_adjudication':
      reasons.add('NEEDS_ADJUDICATION');
  }
  return done();
}
