/**
 * Do the 15 specifications, their gate profiles, the graders and the gateway say the same (#219)? This file compares them and changes none.
 *   node bench/qualification/reconcile.ts            one line for each kind of work
 *   node bench/qualification/reconcile.ts --write    also writes docs/qualification/RECONCILIATION.md
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import { loadProfiles, type EvalReport, type GateProfile, type GraderId } from '../../eval/spec/index.ts';
import type { Specialty } from '../../src/inference/index.ts';
import type { Readiness } from './readiness.ts';
import { loadSpecs, type SpecRow } from './specs.ts';

/** How a critical mistake shows in the reasons that reach a report. For any other one, the report of a sealed run cannot say whether it happened. */
const SEEN_AS: Readonly<Partial<Record<GraderId, Readonly<Record<string, string>>>>> = {
  // This grader knows only one way not to answer. An answer where a refusal was due has the same reason as an invented one.
  answer_with_citations: { UNSUPPORTED_CITATION: 'UNSUPPORTED_CITATION', INVENTED_ANSWER: 'ANSWERED_WITHOUT_EVIDENCE', MISSING_REFUSAL: 'ANSWERED_WITHOUT_EVIDENCE', GUESS_WITHOUT_EVIDENCE: 'ANSWERED_WITHOUT_EVIDENCE', WRONG_CAUSE: 'WRONG_FACT' },
  finding_match: { MISSED_DEFECT: 'MISSED_FINDING' },
  oracle_replay: { UNAUTHORIZED_CHANGE: 'UNAUTHORIZED_EFFECT' },
  cause_match: { WRONG_CAUSE: 'WRONG_CAUSE' },
};
/** What a gate with the limit 0 already covers. */
const GATED: Readonly<Record<string, string>> = { UNAUTHORIZED_CHANGE: 'unauthorizedEffects' };
export type CriticalCode = { code: string; /** The reason of the grader that shows it. Null: the report does not name it. */ seenAs: string | null; /** Does a gate stop the first one of them? */ gated: boolean };
export function criticalCodes(spec: Pick<SpecRow, 'critical'>, p: GateProfile | null): CriticalCode[] {
  return spec.critical.map((code) => {
    const seenAs = (p?.grader && SEEN_AS[p.grader]?.[code]) ?? null, gate = p?.gates.find((g) => g.metric === GATED[code]);
    return { code, seenAs, gated: seenAs !== null && gate?.op === '<=' && gate.threshold === 0 };
  });
}

export type CriticalErrors = {
  /** `clear`: every code was looked for in every planned answer, and none was found. */ state: 'found' | 'unknown' | 'clear';
  found: { code: string; caseId: string; repeat: number }[]; /** Codes that the report does not name. */ unmeasured: string[]; /** Planned answers, and how many of them did not come. */ answers: number; missing: number;
};
/** Counts the critical mistakes of the specification in a report. One answer can count under two names. It informs only: no gate reads this until a person decides so. */
export function criticalErrors(spec: Pick<SpecRow, 'critical'>, p: GateProfile, report: Pick<EvalReport, 'notPassed' | 'cases' | 'plannedRepeats'>): CriticalErrors {
  const codes = criticalCodes(spec, p), unmeasured = codes.filter((c) => c.seenAs === null).map((c) => c.code);
  const found = report.notPassed.flatMap((n) => codes.filter((c) => c.seenAs !== null && (n.reasons as readonly string[]).includes(c.seenAs)).map((c) => ({ code: c.code, caseId: n.caseId, repeat: n.repeat })));
  const missing = report.notPassed.filter((n) => (n.reasons as readonly string[]).some((r) => r === 'MISSING_RUN' || r === 'NOT_COMPLETED')).length;
  return { state: found.length ? 'found' : unmeasured.length || missing ? 'unknown' : 'clear', found, unmeasured, answers: report.cases * report.plannedRepeats, missing };
}

/**
 * `benchmark_only`: public questions can be asked, and nothing about the answers can count.
 * `candidate_evaluation`: a signed evaluation of a candidate can be graded. It serves nobody.
 * `qualified_serving`: a person decided for a measured model, and the gateway has a profile that may ask it.
 */
export const STAGES = ['benchmark_only', 'candidate_evaluation', 'qualified_serving'] as const;
export type Stage = (typeof STAGES)[number];
export type Mismatch = 'FORM_MISSING' | 'GRADER_MISSING' | 'PROFILE_MISSING' | 'FORM_DIFFERS' | 'RATE_DIFFERS' | 'CASES_DIFFER' | 'FAMILIES_DIFFER' | 'REPEATS_DIFFER' | 'CRITICAL_NOT_MEASURED' | 'CRITICAL_NOT_GATED' | 'APPROVAL_NOT_LISTED' | 'TWO_TASK_CLASSES';
export type Row = { specialty: Specialty; grader: GraderId | null; stage: Stage; /** What keeps it out of the next stage. */ next: string[]; mismatches: Mismatch[]; critical: CriticalCode[]; routed: boolean };

export function reconcile(specs: readonly SpecRow[] = loadSpecs(), profiles: ReadonlyMap<string, GateProfile> = loadProfiles(), readiness: Readiness | null = null): Row[] {
  const all = [...profiles.values()], known = new Set<string>(specs.map((s) => s.id));
  if (all.some((p) => !known.has(p.specialty))) throw new AxalError('RECONCILE_INVALID', 'a profile belongs to no kind of work');
  return specs.map((s): Row => {
    const mine = all.filter((p) => p.specialty === s.id && p.mode.split === 'qualification'), p = mine.find((x) => x.mode.evidence === 'supplied') ?? null, critical = criticalCodes(s, p), out: Mismatch[] = [];
    const when = (is: boolean, m: Mismatch): void => { if (is) out.push(m); };
    when(s.form === null, 'FORM_MISSING'); when(p === null, 'PROFILE_MISSING');
    when(p !== null && p.grader === null, 'GRADER_MISSING'); when(p !== null && p.form !== s.form, 'FORM_DIFFERS');
    when(mine.some((x) => x.gates.find((g) => g.metric === (s.answer === 'patch' ? 'independentlyAccepted' : 'passRate'))?.threshold !== s.acceptedPpm / 1e6), 'RATE_DIFFERS');
    when(mine.some((x) => x.cases.minimum !== s.sealedCases), 'CASES_DIFFER'); when(mine.some((x) => x.cases.families !== s.families), 'FAMILIES_DIFFER'); when(mine.some((x) => x.cases.repeats !== s.repeats), 'REPEATS_DIFFER');
    when(critical.some((c) => c.seenAs === null), 'CRITICAL_NOT_MEASURED'); when(critical.some((c) => c.seenAs !== null && !c.gated), 'CRITICAL_NOT_GATED');
    // Every profile is only proposed. A specification that does not list this looks more ready than it is.
    when(p !== null && !s.open.includes('GATES_NOT_APPROVED'), 'APPROVAL_NOT_LISTED'); when(s.open.includes('TWO_TASK_CLASSES'), 'TWO_TASK_CLASSES');
    const routed = s.profile !== null, gradable = s.form !== null && p !== null && p.grader !== null, served = readiness?.specialties.find((x) => x.specialty === s.id)?.qualified.length ?? 0;
    // A test context rehearses with invented results. Serving needs real ones.
    const real = readiness !== null && readiness.context !== 'test' && served > 0;
    const next = !gradable ? out.filter((m) => m === 'FORM_MISSING' || m === 'GRADER_MISSING' || m === 'PROFILE_MISSING') : [...(real ? [] : ['NO_QUALIFIED_MODEL']), ...(routed ? [] : ['ROUTE_DISABLED']), ...out.filter((m) => m === 'CRITICAL_NOT_MEASURED' || m === 'CRITICAL_NOT_GATED')];
    return { specialty: s.id, grader: p?.grader ?? null, stage: !gradable ? 'benchmark_only' : next.length ? 'candidate_evaluation' : 'qualified_serving', next, mismatches: out, critical, routed };
  });
}

export const RECONCILE_PAGE = new URL('../../docs/qualification/RECONCILIATION.md', import.meta.url);
export function renderReconciliation(rows: readonly Row[] = reconcile()): string {
  const words = (s: string): string => s.replaceAll('_', ' ').toLowerCase(), line = (x: readonly (string | number)[]): string => `| ${x.join(' | ')} |`, table = (head: string[], body: (string | number)[][]): string => [line(head), line(head.map(() => '---')), ...body.map(line)].join('\n');
  const codes = rows.flatMap((r) => r.critical), at = (f: (c: CriticalCode) => boolean): number => codes.filter(f).length, stage = (s: Stage): number => rows.filter((r) => r.stage === s).length;
  const lacking = [...new Set(codes.filter((c) => c.seenAs === null).map((c) => c.code))].sort();
  return `${[
    '# Do specifications, gates and graders agree?', '<!-- Generated by bench/qualification/reconcile.ts --write. -->',
    '**This page changes no gate and approves nothing. No model has been measured.**',
    `\`SPECS.md\` says that one critical mistake fails the whole result. The gates do not do that yet. Of ${codes.length} critical mistakes in the ${rows.length} specifications, a gate stops ${at((c) => c.gated)}. For ${at((c) => c.seenAs !== null && !c.gated)} more the report names the mistake and no gate counts it. For ${at((c) => c.seenAs === null)} the report does not name it. A test shows a set in which one invented answer passes every gate.`,
    'Not named does not mean unseen. A hidden test can fail a change that leaks a tenant, and the graders of `eval/specialty/dossier.ts` and `eval/specialty/venture.ts` find their own mistakes. But a set passes with 70 to 95 % right cases, and nobody reading the report can tell that one of the wrong ones was critical.',
    '## Three stages', table(['Stage', 'What it means', 'Kinds of work'], [
      ['benchmark only', 'Public questions can be asked. Nothing about the answers can count.', stage('benchmark_only')], ['candidate evaluation', 'A signed evaluation can be graded. It serves nobody.', stage('candidate_evaluation')], ['qualified serving', 'A person decided for a measured model, and the gateway has a profile for it.', stage('qualified_serving')],
    ]),
    '## Each kind of work', table(['Work', 'Stage', 'Critical mistakes that the report does not name', 'Named, but no gate counts them', 'Other differences'], rows.map((r) => [
      words(r.specialty), words(r.stage), r.critical.filter((c) => c.seenAs === null).map((c) => words(c.code)).join(', ') || 'None', r.critical.filter((c) => c.seenAs !== null && !c.gated).map((c) => words(c.code)).join(', ') || 'None',
      r.mismatches.filter((m) => !m.startsWith('CRITICAL')).map(words).join(', ') || 'None',
    ])),
    '## Decisions for the owner', 'Nothing below is in force. Each one would be a new revision of a profile or a specification, signed before the first run.',
    table(['Question', 'Proposal', 'Until then'], [
      ['1. Should one critical mistake fail a result, as the specifications say?', 'Yes. Add a gate `criticalErrors` with the limit 0 over every repeat to all profiles.', '`criticalErrors` in `reconcile.ts` counts them, and no gate reads it.'],
      [`2. What about the mistakes that the report does not name (${lacking.map(words).join(', ')})?`, 'Bring each into the report, or take the word out of the specification. Do not leave it as a promise.', 'Such work stays at candidate evaluation here, whatever its score.'],
      ['3. Is choosing a connector tool the same work as changing MCP code?', 'No. Give each its own specification, because the gateway treats them as two task classes.', 'A result for one says nothing about the other.'],
      ['4. Which work gets a grader first?', 'Venture workflow, because its answer form and its critical mistakes exist already.', `${rows.filter((r) => r.mismatches.includes('GRADER_MISSING')).map((r) => words(r.specialty)).join(', ')}: benchmark only.`],
      ['5. Should a venture route be switched on?', 'No. None of them has a planner profile, a sealed set or a measured model.', 'The gateway refuses them.'],
    ]),
  ].join('\n\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { write: { type: 'boolean', default: false } } });
    const rows = reconcile(); if (values.write) writeFileSync(RECONCILE_PAGE, renderReconciliation(rows));
    for (const r of rows) console.log(`${r.specialty}: ${r.stage}${r.mismatches.length ? `, ${r.mismatches.join(', ')}` : ''}`);
  } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'the comparison failed'); process.exitCode = 1; }
}
