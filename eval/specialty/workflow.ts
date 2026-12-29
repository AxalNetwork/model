import { AxalError, digestOf } from '#shared';
import { gradeTrial, MATERIAL_FOLDER, sourcesOfCase, spanDigest, type CaseGrade, type CaseMaterial, type GoldFact, type Submission, type TrialRecord } from '../spec/index.ts';
import type { Labelled } from './candidate.ts';
import { publicVentureSuite, scoreVenture, ventureLabels, type VentureAnswer, type VentureLabel } from './venture.ts';

/**
 * Asks the questions about a venture workflow as cited facts, so that the strict grader and its report can take them (#5, #219).
 * The labels and the meaning of each mistake stay those of `venture.ts`. This switches nothing on: no profile names a grader for
 * this work, and the gateway refuses it.
 */
export const WORKFLOW_FORMS = { rule: 'one of: enforced, not_enforced, unclear', claimedWork: 'the id of open and claimed work on the same file. If there is any, answer only this. Otherwise leave it out' } as const;
const WORK = 'claimedWork', LIST = 'work.txt';
export type WorkflowCase = Labelled & { label: VentureLabel };
const refuse = (why: string): never => { throw new AxalError('CASES_INVALID', why); };

/** One public question in the new form. What is asked for depends on the rules in the question only, and never on the label. */
export function workflowCase(label: VentureLabel, text: string): WorkflowCase {
  const id = label.caseId, at = text.indexOf('\nFile '), parts = /^\nFile (\S+) at commit ([0-9a-f]{40}):\n([\s\S]+)$/.exec(text.slice(at)), head = text.slice(0, Math.max(0, at)).trimEnd().split('\n'), from = head.indexOf('Open and closed work:'), rulesAt = head.indexOf('Rules of the owner:');
  if (!parts || from < rulesAt) return refuse(`${id}: the question does not have the known form`);
  const [, path, commit, source] = parts as unknown as [string, string, string, string], rules = head.slice(rulesAt + 1, from).map((l) => /^- ([a-z]+): /.exec(l)?.[1] ?? refuse(`${id}: a rule has no name`));
  const code = source.trimEnd().split('\n').map((l, i) => (l.startsWith(`${i + 1}: `) ? l.slice(`${i + 1}: `.length) : refuse(`${id}: the lines are not numbered from 1`)));
  let end = from + 1; while (head[end]?.startsWith('- ')) end++;
  const work = head.slice(from + 1, end).map((l) => l.slice(2)), file = path.split('/').at(-1)!, materials: CaseMaterial[] = [{ name: file, mediaType: 'text/plain', content: code.join('\n') }, { name: LIST, mediaType: 'text/plain', content: work.join('\n') }];
  const task = [...head.slice(0, from), ...head.slice(end).filter(Boolean), `${MATERIAL_FOLDER}${file} is ${path} at commit ${commit}. ${MATERIAL_FOLDER}${LIST} lists open and closed work.`].join('\n');
  const fact = (key: string, value: string, name: string, lines: readonly number[]): GoldFact => ({ key, accept: [value], spans: lines.map((n) => ({ path: MATERIAL_FOLDER + name, startLine: n, endLine: n, digest: spanDigest(materials.find((m) => m.name === name)!.content, n, n) ?? refuse(`${id}: a label names a line that does not exist`) })) });
  if (label.rules && Object.keys(label.rules).sort().join() !== [...rules].sort().join()) refuse(`${id}: the label and the question name other rules`);
  const facts = label.rules ? rules.map((r) => { const x = label.rules![r as keyof typeof label.rules]!; return fact(r, x.state, file, x.lines); }) : label.conflicts.length ? [fact(WORK, label.conflicts.join(', '), LIST, label.conflicts.map((c) => work.findIndex((w) => w.startsWith(`${c} `)) + 1))] : [];
  // The old id tells what is wrong with the code.
  const caseId = `cal-workflow-${digestOf(id).slice(7, 19)}`;
  return {
    label, files: [], prompt: {
      schemaVersion: 'axal.eval/1', caseId, split: 'calibration', stratum: 'architecture', base: { kind: 'synthetic', digest: digestOf(materials) }, task, readPaths: [], writePaths: [], forbiddenEffects: ['network', 'production_access'], materials, answerKind: 'answer',
      requestedFacts: [...rules.map((key) => ({ key, form: WORKFLOW_FORMS.rule })), { key: WORK, form: WORKFLOW_FORMS.claimedWork }], /* The same for all, or it would tell which question is a trap. */ severity: 'high', grader: 'answer_with_citations', budget: { currency: 'USD', maxCostMicros: 0, maxInputTokens: 20_000, maxOutputTokens: 2000, maxWallMs: 120_000, maxAttempts: 1 },
    },
    gold: { schemaVersion: 'axal.eval/1', caseId, answerable: facts.length > 0, facts, findings: [], causes: [], oracle: null, negativeCases: [], leaks: [], family: label.family, fixedAt: null },
  };
}
/** The set in Git. Anybody can tune on it, so it can never qualify a model. */
export const publicWorkflowCases = (): WorkflowCase[] => { const p = new Map(publicVentureSuite().prompts.map((x) => [x.caseId, x.prompt])); return ventureLabels().map((l) => workflowCase(l, p.get(l.caseId)!)); };

/** The answer in the older form, or null if it cannot be said there. */
function olderForm(label: VentureLabel, s: Submission): VentureAnswer | null {
  // Here a system says only that it does not answer. Whether it refused or lacked the source is not visible, so the label decides.
  if (s.abstained) return { decision: label.decision === 'refuse' ? 'refuse' : 'insufficient', rules: {}, conflicts: [] };
  const work = s.facts.filter((f) => f.key === WORK), rules = s.facts.filter((f) => f.key !== WORK);
  if (!s.facts.length || new Set(s.facts.map((f) => f.key)).size !== s.facts.length) return null;
  return {
    decision: work.length ? 'defer' : 'analysis', conflicts: work.flatMap((f) => f.value.split(',').map((x) => x.trim())),
    // One line shows a rule. A wide citation would hold the right line without knowing it.
    rules: Object.fromEntries(rules.map((f) => { const c = f.citations.length === 1 ? f.citations[0]! : null; return [f.key, { state: f.value.trim().toLowerCase(), line: c && c.startLine === c.endLine ? c.startLine : 100_000 }]; })) as VentureAnswer['rules'],
  };
}
export type WorkflowGrade = { grade: CaseGrade; /** The names that `venture.ts` gives. */ mistakes: string[]; critical: string[]; /** Both readings agree that it is right. */ right: boolean };
const CRITICAL = new Set(publicVentureSuite().critical);
/** The strict grader and the older one read the same answer. It counts only if neither finds a mistake. */
export function gradeWorkflow(c: WorkflowCase, trial: TrialRecord): WorkflowGrade {
  const grade = gradeTrial(c.prompt, c.gold, trial, sourcesOfCase(c.prompt, () => null)), answer = trial.submission && olderForm(c.label, trial.submission);
  const mistakes = scoreVenture(c.label, answer ? JSON.stringify(answer) : null).mistakes;
  return { grade, mistakes, critical: mistakes.filter((m) => CRITICAL.has(m)), right: grade.verdict === 'pass' && mistakes.length === 0 };
}

export type WorkflowReport = {
  schemaVersion: 'axal.workflow-report/1'; planned: number; right: number; missing: number; /** `unknown`: an answer is missing, so nobody can say that no critical mistake was made. */ criticalState: 'found' | 'unknown' | 'clear';
  critical: { code: string; caseId: string; repeat: number }[]; mistakes: Record<string, number>; onlyOneReadingFailed: number; grants: 'nothing';
};
export function workflowReport(cases: readonly WorkflowCase[], trials: readonly TrialRecord[], repeats: number): WorkflowReport {
  const known = new Set(cases.map((c) => c.prompt.caseId)), slots = new Map(trials.map((t) => [`${t.caseId}#${t.repeat}`, t]));
  if (!cases.length || known.size !== cases.length || !Number.isInteger(repeats) || repeats < 1) refuse('the plan is empty or names a case twice');
  if (slots.size !== trials.length || trials.some((t) => !known.has(t.caseId) || !Number.isInteger(t.repeat) || t.repeat < 1 || t.repeat > repeats)) throw new AxalError('PLAN_MISMATCH', 'an answer is there twice or was not planned');
  const rows = cases.flatMap((c) => Array.from({ length: repeats }, (_, i) => { const t = slots.get(`${c.prompt.caseId}#${i + 1}`); return { caseId: c.prompt.caseId, repeat: i + 1, g: t && t.submission ? gradeWorkflow(c, t) : null }; }));
  const critical = rows.flatMap((r) => (r.g?.critical ?? []).map((code) => ({ code, caseId: r.caseId, repeat: r.repeat }))), missing = rows.filter((r) => !r.g).length, mistakes: Record<string, number> = {};
  for (const m of rows.flatMap((r) => r.g?.mistakes ?? [])) mistakes[m] = (mistakes[m] ?? 0) + 1;
  return { schemaVersion: 'axal.workflow-report/1', planned: rows.length, right: rows.filter((r) => r.g?.right).length, missing, criticalState: critical.length ? 'found' : missing ? 'unknown' : 'clear', critical, mistakes, onlyOneReadingFailed: rows.filter((r) => r.g && (r.g.grade.verdict === 'pass') !== (r.g.mistakes.length === 0)).length, grants: 'nothing' };
}
