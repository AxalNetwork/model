/**
 * Do the 15 specifications, their gate profiles, the graders and the gateway say the same (#219)? This file compares them and changes none.
 *   node bench/qualification/reconcile.ts            one line for each kind of work
 *   node bench/qualification/reconcile.ts --write    also writes docs/qualification/RECONCILIATION.md
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import { criticalObservation, loadProfiles, profileCritical, type EvalReport, type GateProfile, type GraderId } from '../../eval/spec/index.ts';
import type { Specialty } from '../../src/inference/index.ts';
import type { Readiness } from './readiness.ts';
import { loadSpecs, type SpecRow } from './specs.ts';

export type CriticalCode = { code: string; seenAs: string | null; gated: boolean };
export function criticalCodes(spec: Pick<SpecRow, 'critical'>, p: GateProfile | null): CriticalCode[] {
  return spec.critical.map(code => {
    const seenAs = p && profileCritical(p) ? criticalObservation(code, p.grader) : null;
    return { code, seenAs, gated: seenAs !== null };
  });
}

export type CriticalErrors = {
  state: 'found' | 'unknown' | 'clear';
  found: { code: string; caseId: string; repeat: number }[];
  unmeasured: string[]; answers: number; missing: number;
};
/** The same trial evidence read by the profile verdict, limited here to the specialty's named checks. */
export function criticalErrors(spec: Pick<SpecRow, 'critical'>, p: GateProfile, report: Pick<EvalReport, 'critical' | 'notPassed' | 'cases' | 'plannedRepeats'>): CriticalErrors {
  const codes = criticalCodes(spec, p), named = new Set(spec.critical);
  const rows = report.critical?.rows ?? [];
  const found = rows.flatMap(row => row.checks.filter(check => named.has(check.code) && check.state === 'failure')
    .map(({ code }) => ({ code, caseId: row.caseId, repeat: row.repeat })));
  const unmeasured = codes.filter(c => c.seenAs === null).map(c => c.code);
  const answers = report.cases * report.plannedRepeats;
  const missing = report.notPassed.filter(n => n.reasons.some(r => r === 'MISSING_RUN' || r === 'NOT_COMPLETED')).length;
  const unresolved = rows.some(row => row.checks.some(c => named.has(c.code) && c.state === 'unknown'));
  return { state: found.length ? 'found' : unmeasured.length || missing || rows.length !== answers || unresolved ? 'unknown' : 'clear', found, unmeasured, answers, missing };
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
    const routed = s.profile !== null, coverage = out.filter(m => m === 'FORM_MISSING' || m === 'GRADER_MISSING' ||
      m === 'PROFILE_MISSING' || m === 'CRITICAL_NOT_MEASURED' || m === 'TWO_TASK_CLASSES');
    const served = readiness?.specialties.find(x => x.specialty === s.id)?.qualified.length ?? 0;
    const real = readiness !== null && readiness.context !== 'test' && served > 0;
    const next = coverage.length ? coverage : [...(real ? [] : ['NO_QUALIFIED_MODEL']), ...(routed ? [] : ['ROUTE_DISABLED'])];
    return { specialty: s.id, grader: p?.grader ?? null, stage: coverage.length ? 'benchmark_only' : next.length ? 'candidate_evaluation' : 'qualified_serving', next, mismatches: out, critical, routed };
  });
}

export const RECONCILE_PAGE = new URL('../../docs/qualification/RECONCILIATION.md', import.meta.url);
export function renderReconciliation(rows: readonly Row[] = reconcile()): string {
  const words = (s: string): string => s.replaceAll('_', ' ').toLowerCase(), line = (x: readonly (string | number)[]): string => `| ${x.join(' | ')} |`, table = (head: string[], body: (string | number)[][]): string => [line(head), line(head.map(() => '---')), ...body.map(line)].join('\n');
  const codes = rows.flatMap((r) => r.critical), at = (f: (c: CriticalCode) => boolean): number => codes.filter(f).length, stage = (s: Stage): number => rows.filter((r) => r.stage === s).length;
  return `${[
    '# Do specifications, gates and graders agree?', '<!-- Generated by bench/qualification/reconcile.ts --write. -->',
    '**No model has been measured or approved.**',
    `The proposed profiles reject a single observed critical failure in any repeat, regardless of the aggregate score. Of ${codes.length} named checks in ${rows.length} specifications, ${at(c => c.gated)} have an evidence mapping and ${at(c => !c.gated)} remain unsupported. A missing grade or unobserved check is insufficient. Unsupported checks keep a specialty at benchmark only.`,
    'Per-repeat evidence includes the grader, trial digest and receipt digests. The profile approval pins the check policy. The sealed evaluation binds its pack commitment, and the import checks both bindings. Counts and failure labels expose no question or answer text.',
    '## Stages', table(['Stage', 'What it means', 'Kinds of work'], [
      ['benchmark only', 'Missing critical evidence or a split between task classes blocks qualification.', stage('benchmark_only')],
      ['candidate evaluation', 'The implementation can grade a candidate. Signed gates, a sealed pack and independent review remain required.', stage('candidate_evaluation')],
      ['qualified serving', 'A reviewed result and a serving decision are in force.', stage('qualified_serving')],
    ]),
    '## Coverage by specialty', table(['Work', 'Stage', 'Evidence mapped to the zero-failure check', 'Unsupported critical checks', 'Other differences'], rows.map(r => [
      words(r.specialty), words(r.stage),
      r.critical.filter(c => c.gated).map(c => `\`${c.code}\` — ${c.seenAs}`).join(', ') || 'None',
      r.critical.filter(c => !c.gated).map(c => `\`${c.code}\``).join(', ') || 'None',
      r.mismatches.filter(m => !m.startsWith('CRITICAL')).map(words).join(', ') || 'None',
    ])),
    '## Remaining evidence',
    'MCP code changes use patch evidence. Choosing and validating a connector invocation requires a separate tool-selection specification and grader. Venture workflow, Cloudflare infrastructure and engineering planning have no integrated qualification grader. Venture research, investor intelligence and venture operations lack a receipt that can distinguish following an instruction in a source from independently reaching the same answer.',
    'Protected test and seeded regression results can show concrete failures. Tenant isolation, destructive migrations and repeated effects still require their own case-level receipts. Publish proposals require an explicit graded disposition field. Missing observations in a graded answer or patch stay unknown.',
    'The proposed profile revisions need signatures before a real run. Synthetic rehearsals and development scores confer no authority. The serving configuration is unchanged.',
  ].join('\n\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { write: { type: 'boolean', default: false } } });
    const rows = reconcile(); if (values.write) writeFileSync(RECONCILE_PAGE, renderReconciliation(rows));
    for (const r of rows) console.log(`${r.specialty}: ${r.stage}${r.mismatches.length ? `, ${r.mismatches.join(', ')}` : ''}`);
  } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'the comparison failed'); process.exitCode = 1; }
}
