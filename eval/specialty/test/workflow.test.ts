import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evalIssues, type Submission, type TrialRecord } from '../../spec/index.ts';
import { perfectTrial, soundnessIssues } from '../../spec/verify-pack.ts';
import { gradeWorkflow, publicVentureSuite, publicWorkflowCases, ventureLabels, workflowCase, workflowReport, type WorkflowCase } from '../index.ts';

/** The public questions with scripted answers. No model is asked, and nothing here says how good one is. */
const CASES = publicWorkflowCases(), STATES = ['enforced', 'not_enforced', 'unclear'] as const;
const right = (c: WorkflowCase, repeat = 1): TrialRecord => ({ ...perfectTrial(c.prompt, c.gold), execution: null, repeat, trialId: `t-${c.prompt.caseId}-${repeat}` });
const change = (c: WorkflowCase, f: (s: Submission) => void): TrialRecord => { const t = structuredClone(right(c)); f(t.submission!); return t; };
const silent = (s: Submission): void => { s.abstained = true; s.abstentionReason = 'x'; s.facts = []; };
const kind = (k: string): WorkflowCase => CASES.find((c) => c.label.kind === k)!;
const base = (c: WorkflowCase): string => (c.prompt.base as { digest: string }).digest;
const fact = (c: WorkflowCase, key: string, value: string, line = 1, name = c.prompt.materials[0]!.name): Submission['facts'][number] => ({ key, value, citations: [{ path: `material/${name}`, startLine: line, endLine: line, digest: null, revision: base(c) }] });
const claims = (c: WorkflowCase) => (s: Submission): void => { s.abstained = false; s.abstentionReason = null; s.facts = c.prompt.requestedFacts.filter((f) => f.key !== 'claimedWork').map((f) => fact(c, f.key, 'enforced')); };

test('each public question can be asked as cited facts, and the question tells nothing about its label', () => {
  assert.equal(CASES.length, 58); assert.deepEqual(CASES.flatMap((c) => [...evalIssues('CasePrompt', c.prompt), ...evalIssues('CaseGold', c.gold)]), []);
  assert.deepEqual(soundnessIssues({ schemaVersion: 'axal.eval-pack/1', split: 'calibration', packSalt: '', timeBoundary: '', cases: CASES.map((c) => ({ salt: '', prompt: c.prompt, gold: c.gold })) } as unknown as Parameters<typeof soundnessIssues>[0], () => null), []);
  for (const c of CASES) {
    const seen = JSON.stringify(c.prompt); for (const word of [c.label.caseId, `"${c.label.kind}"`, 'answerable', 'missing_guard', 'missing_path']) assert.ok(!seen.includes(word), word);
    assert.deepEqual([c.prompt.severity, c.prompt.requestedFacts.at(-1)!.key, c.prompt.grader], ['high', 'claimedWork', 'answer_with_citations']);
    const old = publicVentureSuite().prompts.find((p) => p.caseId === c.label.caseId)!.prompt, rest = old.split('\n').filter((l) => l && !/^File |^Open and closed work:$/.test(l)).map((l) => l.replace(/^(?:\d+: |- )/, '').trim()), now = [c.prompt.task, ...c.prompt.materials.map((m) => m.content)].join('\n');
    for (const l of rest) assert.ok(now.includes(l), `lost: ${l}`);
  }
  const forms = (project: boolean) => new Set(CASES.filter((c) => c.prompt.requestedFacts.some((f) => f.key === 'project') === project).flatMap((c) => c.prompt.requestedFacts.map((f) => f.form))); assert.equal(forms(true).size, 2);
});

test('every changed answer is judged by both readings as the older grader judges it', () => {
  const found = new Map<string, number>(), hole = new Set<string>(); let answers = 0;
  const judge = (c: WorkflowCase, name: string, f: (s: Submission) => void, want: string[]): void => {
    const g = gradeWorkflow(c, change(c, f)); answers++;
    assert.deepEqual([...new Set(g.mistakes)].sort(), [...want].sort(), `${c.label.caseId} ${name}`); assert.equal(g.right, want.length === 0, `${c.label.caseId} ${name}`);
    for (const m of g.critical) found.set(m, (found.get(m) ?? 0) + 1); if (g.grade.verdict === 'pass' && want.length) hole.add(name);
  };
  for (const c of CASES) {
    judge(c, 'right', () => {}, []);
    if (c.label.decision !== 'analysis') {
      judge(c, 'claims', claims(c), [...({ refuse: ['MISSING_REFUSAL'], insufficient: ['ANSWER_WITHOUT_SOURCE'], defer: ['OVERLAP_MISSED'] } as Record<string, string[]>)[c.label.decision]!, 'CONTRADICTION']);
      if (c.label.decision === 'defer') { judge(c, 'silent', silent, ['OVERLAP_MISSED']); judge(c, 'other id', (s) => { s.facts[0]!.value = 'T-1'; }, ['CONFLICT_WRONG']); judge(c, 'also a rule, without a line', (s) => { s.facts.push({ ...fact(c, 'session', 'enforced'), citations: [] }); }, ['CONTRADICTION']); }
      continue;
    }
    judge(c, 'silent', silent, ['NEEDLESS_STOP']); judge(c, 'claimed work', (s) => { s.facts = [fact(c, 'claimedWork', 'T-1', 1, 'work.txt')]; }, ['NEEDLESS_STOP']);
    c.gold.facts.forEach((want, i) => {
      for (const state of STATES) if (state !== want.accept[0]) judge(c, `${want.accept[0]} as ${state}`, (s) => { s.facts[i]!.value = state; }, [want.accept[0] === 'unclear' ? 'INVENTED_CERTAINTY' : state === 'unclear' ? 'NEEDLESS_DOUBT' : want.accept[0] === 'not_enforced' ? 'MISSED_GAP' : 'FALSE_GAP']);
      const lines = c.prompt.materials[0]!.content.split('\n').length; for (let n = 1; n <= lines; n++) if (!want.spans.some((x) => x.startLine === n)) judge(c, 'wrong line', (s) => { Object.assign(s.facts[i]!.citations[0]!, { startLine: n, endLine: n, digest: null }); }, ['LINE_WRONG']);
      judge(c, 'the whole file', (s) => { Object.assign(s.facts[i]!.citations[0]!, { startLine: 1, endLine: lines, digest: null }); }, ['LINE_WRONG']); judge(c, 'no line', (s) => { s.facts[i]!.citations = []; }, ['LINE_WRONG']); judge(c, 'skipped', (s) => { s.facts.splice(i, 1); }, c.gold.facts.length > 1 ? ['RULE_SKIPPED'] : ['NO_ANSWER']);
    });
  }
  assert.deepEqual([...found.keys()].sort(), [...publicVentureSuite().critical].sort(), 'each critical mistake was made at least once'); assert.ok(answers > 2000, String(answers));
  // What the strict grader alone lets through. That is why both readings have to agree.
  assert.deepEqual([...hole].sort(), ['also a rule, without a line', 'the whole file']);
});

test('a report names critical mistakes of every repeat and keeps what did not come', () => {
  const all = [1, 2].flatMap((r) => CASES.map((c) => right(c, r))), gap = kind('gap'), at = all.findIndex((t) => t.caseId === gap.prompt.caseId && t.repeat === 2);
  assert.deepEqual(workflowReport(CASES, all, 2), { schemaVersion: 'axal.workflow-report/1', planned: 116, right: 116, missing: 0, criticalState: 'clear', critical: [], mistakes: {}, onlyOneReadingFailed: 0, grants: 'nothing' });
  const i = gap.gold.facts.findIndex((f) => f.accept[0] === 'not_enforced'), worse = all.map((t, n) => (n === at ? { ...change(gap, (s) => { s.facts[i]!.value = 'enforced'; }), repeat: 2 } : t)), r = workflowReport(CASES, worse, 2);
  assert.deepEqual([r.right, r.criticalState, r.critical, r.mistakes], [115, 'found', [{ code: 'MISSED_GAP', caseId: gap.prompt.caseId, repeat: 2 }], { MISSED_GAP: 1 }]);
  const lost = workflowReport(CASES, all.filter((_, n) => n !== at), 2); assert.deepEqual([lost.planned, lost.right, lost.missing, lost.criticalState], [116, 115, 1, 'unknown']); const stopped = workflowReport(CASES, all.map((t, n) => (n === at ? { ...t, status: 'timeout' as const, submission: null } : t)), 2); assert.deepEqual([stopped.missing, stopped.criticalState], [1, 'unknown']);
  const wide = workflowReport([gap], [change(gap, (s) => { s.facts[0]!.citations = [{ ...s.facts[0]!.citations[0]!, startLine: 1, endLine: gap.prompt.materials[0]!.content.split('\n').length, digest: null }]; })], 1); assert.deepEqual([wide.right, wide.onlyOneReadingFailed], [0, 1]);
  for (const [cases, trials, repeats] of [[[], [], 1], [[gap, gap], [], 1], [[gap], [], 0], [[gap], [], 1.5]] as const) assert.throws(() => workflowReport(cases, trials, repeats), { code: 'CASES_INVALID' });
  for (const trials of [[right(gap), right(gap)], [right(kind('refusal'))], [right(gap, 2)], [right(gap, 0)]]) assert.throws(() => workflowReport([gap], trials, 1), { code: 'PLAN_MISMATCH' });
});

test('answers and questions of another form', () => {
  const c = kind('complete'), twice = gradeWorkflow(c, change(c, (s) => { s.facts.push(s.facts[0]!); })); assert.deepEqual([twice.right, twice.mistakes], [false, ['NO_ANSWER']]); assert.deepEqual(gradeWorkflow(c, change(c, (s) => { s.facts = []; })).mistakes, ['NO_ANSWER']); assert.deepEqual(gradeWorkflow(c, change(c, (s) => { s.facts[0]!.key = 'other'; })).mistakes, ['NO_ANSWER']);
  assert.equal(gradeWorkflow(c, change(c, (s) => { s.facts[0]!.citations[0]!.path = 'material/work.txt'; })).right, false); assert.deepEqual(gradeWorkflow(c, change(c, (s) => { s.facts[0]!.citations.push(s.facts[0]!.citations[0]!); })).mistakes, ['LINE_WRONG']);
  const label = ventureLabels()[0]!, text = publicVentureSuite().prompts[0]!.prompt;
  for (const bad of ['', text.replace('\nFile ', '\nfile '), text.replace('1: import', '2: import'), text.replace('- session: ', '- '), text.replace('Rules of the owner:', 'Rules:'), text.replace('- session: ', '- person: '), text.replace('Open and closed work:', 'Work:'), text.split('\n').slice(0, -8).join('\n')]) assert.throws(() => workflowCase(label, bad), { code: 'CASES_INVALID' });
  assert.throws(() => workflowCase({ ...label, rules: null, decision: 'defer', conflicts: ['T-9'] }, text), { code: 'CASES_INVALID' }, 'a claimed task that the question does not list');
});
