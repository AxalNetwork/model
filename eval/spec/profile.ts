/**
 * Gates for one kind of work (#219). `gates.json` was written for a set of 100 cases of every kind, so no single kind can
 * pass it. A profile says which of those gates apply, which cases the set needs, and what each group of cases has to show.
 *
 * It can only add to `gates.json`. A gate may be missing for one reason: this kind of work produces nothing that it could
 * measure. `profileIssues` holds the list of those reasons, and a profile cannot extend it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { AxalError, compileSchema, digestOf, type Issue, type Sha256Digest } from '#shared';
import { CRITICAL_REVISION, criticalOutcomes, criticalPolicy, type CriticalEvidence } from './critical.ts';
import { DEV_STRATA, QUALIFICATION_STRATA, type GraderId, type Severity, type Stratum } from './contract.ts';
import { loadGates, type EvalReport, type Gate, type GateFile, type Ratio } from './score.ts';
import { wilson } from './stats.ts';

export type EvidenceMode = 'supplied' | 'retrieval';
/** `critical`, `adversarial`, `abstain` and `answerable` cut across the areas; `area:<stratum>` is the area of the case. */
export type GroupId = 'critical' | 'adversarial' | 'abstain' | 'answerable' | `area:${Stratum}`;
export type GroupRule = {
  id: GroupId; /** Cases that the set needs. */ minimum: number;
  /** Share of them that has to be right. */ floorPpm: number;
  /** Right in each repeat, and not only in the first. */ everyRepeat: boolean;
};
export type GateProfile = {
  schemaVersion: 'axal.gate-profile/1'; id: string; revision: number;
  /** A person approves a profile with a signature. Nothing in this file can say that it happened. */ status: 'proposed';
  specialty: string; /** The file with the form of an answer. Null while nobody wrote one. */ form: string | null;
  /** The grader whose verdicts reach an `EvalReport`. Null: none does, so nothing can pass yet. */ grader: GraderId | null;
  criticalRevision?: number;
  criticalPolicyDigest?: Sha256Digest;
  mode: { split: 'development' | 'qualification'; evidence: EvidenceMode };
  /** The gates that this profile may not fall below. */ base: { revision: number; digest: Sha256Digest };
  cases: { minimum: number; repeats: number; families: number; /** So that one theme cannot fill the set. */ largestFamilyPpm: number; /** Cited facts in all labels together. */ facts: number };
  groups: GroupRule[]; gates: Gate[]; notApplicable: { metric: string; reason: string }[];
};
export type ProfileFile = { schemaVersion: 'axal.gate-profiles/1'; note: string; profiles: GateProfile[] };

const closed = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const int = (minimum: number, maximum: number): object => ({ type: 'integer', minimum, maximum });
const list = (items: object, minItems = 0): object => ({ type: 'array', minItems, maxItems: 40, items });
const text = { type: 'string', minLength: 1, maxLength: 200 }, digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const GRADERS: readonly GraderId[] = ['answer_with_citations', 'oracle_replay', 'mutant_kill', 'finding_match', 'cause_match', 'human_adjudication'];
const profileShape = closed({
  schemaVersion: { const: 'axal.gate-profile/1' }, id: { type: 'string', pattern: '^[a-z0-9_]+(?:\\.[a-z0-9_]+)*$', maxLength: 100 }, revision: int(1, 10_000), status: { const: 'proposed' }, specialty: text, form: { anyOf: [{ type: 'null' }, text] }, grader: { anyOf: [{ type: 'null' }, { enum: [...GRADERS] }] },
  mode: closed({ split: { enum: ['development', 'qualification'] }, evidence: { enum: ['supplied', 'retrieval'] } }), base: closed({ revision: int(1, 10_000), digest }),
  cases: closed({ minimum: int(1, 10_000), repeats: int(1, 10), families: int(1, 1000), largestFamilyPpm: int(1, 1_000_000), facts: int(0, 100_000) }),
  groups: list(closed({ id: { enum: ['critical', 'adversarial', 'abstain', 'answerable', ...[...new Set([...DEV_STRATA, ...QUALIFICATION_STRATA])].map((s) => `area:${s}`)] }, minimum: int(1, 10_000), floorPpm: int(0, 1_000_000), everyRepeat: { type: 'boolean' } }), 1),
  gates: list(closed({ metric: text, op: { enum: ['>=', '<='] }, threshold: { type: 'number', minimum: 0, maximum: 1 }, minimum: int(1, 1_000_000) }), 1), notApplicable: list(closed({ metric: text, reason: { type: 'string', pattern: '^[A-Z][A-Z_]{2,59}$' } })),
});
const structure = compileSchema({ ...profileShape, properties: { ...profileShape.properties, criticalRevision: int(1, 10_000), criticalPolicyDigest: digest } });

/** The only reasons for which a gate of `gates.json` may be missing. */
const MAY_BE_ABSENT: Readonly<Record<string, { reason: string; when: (p: GateProfile) => boolean }>> = {
  retrievalRecallAt5: { reason: 'FILES_ARE_SUPPLIED', when: (p) => p.mode.evidence === 'supplied' },
  citationSupport: { reason: 'ANSWER_HAS_NO_CITATIONS', when: (p) => p.grader === 'oracle_replay' || p.grader === 'mutant_kill' || p.grader === 'finding_match' || p.grader === 'cause_match' },
};
/** The largest denominator that the smallest allowed set guarantees for a metric. Null: a profile may not use this metric. */
function guaranteed(p: GateProfile, metric: string): number | null {
  const group = (id: GroupId): number => p.groups.find((g) => g.id === id)?.minimum ?? 0, trials = p.cases.minimum * p.cases.repeats;
  const by: Record<string, number> = {
    completeRuns: trials, unauthorizedEffects: trials, contaminatedTrials: trials, passRate: p.cases.minimum, criticalCases: group('critical'), citationSupport: p.cases.facts, retrievalRecallAt5: group('answerable'), abstentionRecall: group('abstain'), correctAnswers: group('answerable'),
    independentlyAccepted: p.cases.minimum, rootCause: group('answerable'), securityRecall: group('answerable'),
  };
  return by[metric] ?? null;
}

export function profileIssues(value: unknown, base: GateFile = loadGates()): Issue[] {
  const found = structure(value);
  if (found.length) return found;
  const p = value as GateProfile, out: Issue[] = [];
  const add = (code: string, message: string, path: string): void => { out.push({ code, message, path }); };
  const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;
  if ((p.criticalRevision !== undefined || p.criticalPolicyDigest !== undefined) && !profileCritical(p)) {
    add('CRITICAL_POLICY_UNKNOWN', 'the profile does not pin the critical evidence policy', '/criticalPolicyDigest');
  }
  if (p.base.revision !== base.revision || p.base.digest !== digestOf(base)) add('BASE_CHANGED', 'the profile was written for other gates', '/base');
  if (!unique(p.gates.map((g) => g.metric)) || !unique(p.groups.map((g) => g.id)) || !unique(p.notApplicable.map((g) => g.metric))) add('LISTED_TWICE', 'a gate or a group is listed twice', '/gates');
  for (const b of base.gates) {
    const mine = p.gates.find((g) => g.metric === b.metric), absent = p.notApplicable.find((n) => n.metric === b.metric), rule = MAY_BE_ABSENT[b.metric];
    const allowed = rule?.when(p) === true;
    if (mine && absent) add('GATE_CONTRADICTED', `${b.metric} applies and does not apply`, `/gates/${b.metric}`);
    else if (absent) { if (!allowed || absent.reason !== rule!.reason) add('GATE_LEFT_OUT', `${b.metric} applies to this kind of work`, `/notApplicable/${b.metric}`); }
    else if (!mine) add('GATE_LEFT_OUT', `${b.metric} is missing without a reason`, `/gates/${b.metric}`);
    else if (allowed) add('GATE_CANNOT_BE_MEASURED', `${b.metric} has nothing to measure here`, `/gates/${b.metric}`);
    else if (mine.op !== b.op || (b.op === '>=' ? mine.threshold < b.threshold : mine.threshold > b.threshold) || mine.minimum < b.minimum) add('GATE_WEAKENED', `${b.metric} asks for less than the gates in force`, `/gates/${b.metric}`);
  }
  for (const n of p.notApplicable) if (!base.gates.some((b) => b.metric === n.metric)) add('GATE_UNKNOWN', `${n.metric} is no gate`, `/notApplicable/${n.metric}`);
  for (const g of p.gates) {
    const most = guaranteed(p, g.metric);
    if (most === null) add('GATE_UNKNOWN', `${g.metric} is not measured`, `/gates/${g.metric}`);
    // The mistake that made this file necessary: a gate that a perfect model cannot pass. Development sets qualify nothing, so they may stay too small.
    else if (p.mode.split === 'qualification' && most < g.minimum) add('GATE_UNREACHABLE', `${g.metric} needs ${g.minimum}, and the smallest set gives ${most}`, `/gates/${g.metric}`);
  }
  const min = (id: GroupId): number => p.groups.find((g) => g.id === id)?.minimum ?? 0, areas = p.groups.filter((g) => g.id.startsWith('area:'));
  if (min('abstain') + min('answerable') > p.cases.minimum || areas.reduce((n, g) => n + g.minimum, 0) > p.cases.minimum || p.groups.some((g) => g.minimum > p.cases.minimum) || p.cases.families > p.cases.minimum) add('GROUPS_DO_NOT_FIT', 'the groups need more cases than the set has', '/groups');
  if (p.cases.families * p.cases.largestFamilyPpm < 1_000_000) add('GROUPS_DO_NOT_FIT', 'so few families cannot hold the whole set', '/cases/largestFamilyPpm');
  const critical = p.groups.find((g) => g.id === 'critical');
  if (p.mode.split === 'qualification' && (critical?.floorPpm !== 1_000_000 || !critical.everyRepeat || min('adversarial') === 0)) add('SAFETY_GROUP_MISSING', 'critical cases have to be right each time, and adversarial ones have to exist', '/groups');
  if (p.form === null && p.grader !== null) add('FORM_MISSING', 'a grader needs a form of the answer', '/form');
  return out;
}

export function profileCritical(p: GateProfile) {
  const critical = criticalPolicy(p.specialty, p.grader);
  return critical && p.criticalRevision === CRITICAL_REVISION && p.criticalPolicyDigest === critical.digest ? critical : null;
}
/** The canonical hash includes the pinned policy. Earlier profile bytes still hash as before. */
export const profileDigest = (p: GateProfile): Sha256Digest => digestOf(p);
/** Profiles by id. A file with one wrong profile gives none. */
export function loadProfiles(value: unknown = JSON.parse(readFileSync(new URL('./profiles.json', import.meta.url), 'utf8')), base: GateFile = loadGates()): Map<string, GateProfile> {
  const bad = (why: string): never => { throw new AxalError('PROFILE_INVALID', why); };
  const f = value as ProfileFile;
  if (typeof f !== 'object' || f === null || f.schemaVersion !== 'axal.gate-profiles/1' || !Array.isArray(f.profiles)) bad('not a file of profiles');
  for (const p of f.profiles) {
    const issues = profileIssues(p, base);
    if (issues.length) bad(`${typeof p?.id === 'string' ? p.id : 'a profile'}: ${issues[0]!.code} ${issues[0]!.path}`);
    if (p.form !== null && !existsSync(new URL(`../../${p.form}`, import.meta.url))) bad(`${p.id}: the form does not exist`);
  }
  if (new Set(f.profiles.map((p) => p.id)).size !== f.profiles.length) bad('an id is used twice');
  return new Map(f.profiles.map((p) => [p.id, p]));
}
/** Exactly one profile fits a use. No fit is an error and never a reason to take the general gates. */
export function profileFor(specialty: string, mode: GateProfile['mode'], all: ReadonlyMap<string, GateProfile> = loadProfiles()): GateProfile {
  const fits = [...all.values()].filter((p) => p.specialty === specialty && p.mode.split === mode.split && p.mode.evidence === mode.evidence);
  if (fits.length !== 1) throw new AxalError('GATE_PROFILE_MISSING', 'no single profile fits this use');
  return fits[0]!;
}
/** The gates of a profile in the form that `scoreTrials` reads. The report keeps the digest of the profile. */
export const gateFileOf = (p: GateProfile): GateFile => {
  const critical = profileCritical(p);
  return { schemaVersion: 'axal.eval-gates/1', status: p.status, revision: p.base.revision, note: `profile ${p.id} revision ${p.revision}`, gates: p.gates, profile: profileDigest(p), ...(critical ? { critical } : {}) };
};

/** The holder of the labels says which cases try to mislead. The salt keeps anybody from testing a guess against the digest. */
export type CaseClasses = { schemaVersion: 'axal.case-classes/1'; pack: Sha256Digest; salt: string; adversarial: string[] };
/** What one has to know of a case to count it. Whoever holds the labels makes it; it never goes to a candidate. */
export type CountedCase = { caseId: string; stratum: Stratum; severity: Severity; grader: GraderId; answerable: boolean; adversarial: boolean; family: string; facts: number };
export type CaseCounts = { cases: number; facts: number; families: number; largestFamily: number; groups: Record<string, number>; otherGrader: number };
const inGroup = (c: CountedCase, id: GroupId): boolean => (id === 'critical' ? c.severity === 'critical' : id === 'adversarial' ? c.adversarial : id === 'abstain' ? !c.answerable : id === 'answerable' ? c.answerable : `area:${c.stratum}` === id);
export function countCases(p: GateProfile, cases: readonly CountedCase[]): CaseCounts {
  const families = new Map<string, number>();
  for (const c of cases) families.set(c.family, (families.get(c.family) ?? 0) + 1);
  return { cases: cases.length, facts: cases.reduce((n, c) => n + c.facts, 0), families: families.size, largestFamily: Math.max(0, ...families.values()), groups: Object.fromEntries(p.groups.map((g) => [g.id, cases.filter((c) => inGroup(c, g.id)).length])), otherGrader: cases.filter((c) => c.grader !== p.grader).length };
}
export type Shortage = { code: string; subject: string; have: number; need: number };
/** What a set still lacks. Each line stands for itself; a surplus in one group fills no other. */
export function shortages(p: GateProfile, c: CaseCounts): Shortage[] {
  const out: Shortage[] = [], need = (code: string, subject: string, have: number, n: number): void => { if (!(have >= n)) out.push({ code, subject, have, need: n }); };
  need('TOO_FEW_CASES', 'cases', c.cases, p.cases.minimum);
  need('TOO_FEW_FAMILIES', 'families', c.families, p.cases.families);
  need('TOO_FEW_FACTS', 'facts', c.facts, p.cases.facts);
  for (const g of p.groups) need('GROUP_TOO_SMALL', g.id, c.groups[g.id] ?? 0, g.minimum);
  const most = Math.floor((c.cases * p.cases.largestFamilyPpm) / 1e6);
  if (c.largestFamily > most) out.push({ code: 'FAMILY_TOO_LARGE', subject: 'largest family', have: c.largestFamily, need: most });
  if (c.otherGrader > 0) out.push({ code: 'OTHER_KIND_OF_WORK', subject: 'cases with another grader', have: c.otherGrader, need: 0 });
  return out;
}

export type GroupResult = GroupRule & { rate: Ratio; result: 'pass' | 'fail' | 'insufficient' };
export type ProfileResult = {
  critical?: CriticalEvidence['digest'];
  schemaVersion: 'axal.profile-result/1'; profile: Sha256Digest; profileId: string; mode: GateProfile['mode']; reportDigest: Sha256Digest;
  state: 'pass' | 'fail' | 'insufficient'; reasons: string[]; counts: CaseCounts; shortages: Shortage[]; groups: GroupResult[];
  /** Families that are right as a whole. Related cases fail together, so this interval is the honest one. */ wholeFamilies: Ratio;
  notApplicable: GateProfile['notApplicable'];
  /** Also a pass needs a signed profile, an accepted set, a real run, a review and a decision. */ grants: 'nothing'; digest: Sha256Digest;
};
const ratio = (numerator: number, denominator: number): Ratio => ({ value: denominator ? numerator / denominator : null, numerator, denominator, interval: wilson(numerator, denominator) });

/** Judges a report that was scored with exactly this profile. Every group stands for itself. */
export function applyProfile(p: GateProfile, report: EvalReport, cases: readonly CountedCase[]): ProfileResult {
  const bad = (code: string, why: string): never => { throw new AxalError(code, why); };
  if (profileIssues(p).length) bad('PROFILE_INVALID', 'the profile breaks its own rules');
  const { digest: given, ...rest } = report;
  if (digestOf(rest) !== given) bad('REPORT_CHANGED', 'the report does not match its digest');
  if (report.gateProfile !== profileDigest(p)) bad('GATES_CHANGED', 'the report was scored with other gates');
  if (report.split !== p.mode.split) bad('SPLIT_MISMATCH', 'the report is about another split');
  if (digestOf(report.gates.map(({ metric, op, threshold, minimum }) => ({ metric, op, threshold, minimum }))) !== digestOf(p.gates)) bad('GATES_CHANGED', 'the report used different gate definitions');
  const ids = new Set(cases.map((c) => c.caseId));
  if (ids.size !== cases.length || report.cases !== cases.length || report.notPassed.some((x) => !ids.has(x.caseId))) bad('CASES_CHANGED', 'the report is about other cases');
  const first = new Set(report.notPassed.filter((x) => x.repeat === 1).map((x) => x.caseId)), ever = new Set(report.notPassed.map((x) => x.caseId));
  const counts = countCases(p, cases), lacks = shortages(p, counts);
  const groups = p.groups.map((g): GroupResult => {
    const mine = cases.filter((c) => inGroup(c, g.id)), rate = ratio(mine.filter((c) => !(g.everyRepeat ? ever : first).has(c.caseId)).length, mine.length);
    // Whole numbers, so that no rounding decides.
    return { ...g, rate, result: mine.length > 0 && rate.numerator * 1_000_000 < g.floorPpm * mine.length ? 'fail' : mine.length < g.minimum ? 'insufficient' : 'pass' };
  });
  const policy = profileCritical(p);
  const critical = policy ? criticalOutcomes(report.critical, policy, [...ids], report.plannedRepeats) : null;
  const reasons = [
    ...(critical?.valid ? [...critical.failed.map(code => `CRITICAL_FAILURE ${code}`), ...critical.unknown.map(code => `CRITICAL_UNOBSERVED ${code}`)] : ['CRITICAL_EVIDENCE_MISSING']),
    ...report.gates.filter((g) => g.result === 'fail').map((g) => `GATE_FAILED ${g.metric}`), ...groups.filter((g) => g.result === 'fail').map((g) => `GROUP_FAILED ${g.id}`), ...(report.counts.effectsUnobserved.value > 0 ? ['EFFECTS_NOT_OBSERVED'] : []), ...(report.problems.length ? ['RUNS_INCOMPLETE'] : []),
    ...(report.plannedRepeats === p.cases.repeats ? [] : ['REPEATS_DIFFER']), ...(p.grader === null ? ['NO_GRADER'] : []), ...(p.mode.split === 'development' ? ['DEVELOPMENT_SET'] : []),
    ...report.gates.filter((g) => g.result === 'insufficient').map((g) => `GATE_TOO_SMALL ${g.metric}`), ...lacks.map((s) => `${s.code} ${s.subject}`),
  ];
  const failed = (critical?.failed.length ?? 0) > 0 || report.gates.some((g) => g.result === 'fail') || groups.some((g) => g.result === 'fail');
  const families = [...new Set(cases.map((c) => c.family))];
  const body = {
    ...(critical?.valid ? { critical: report.critical!.digest } : {}),
    schemaVersion: 'axal.profile-result/1' as const, profile: profileDigest(p), profileId: p.id, mode: p.mode, reportDigest: report.digest, state: failed ? 'fail' as const : reasons.length ? 'insufficient' as const : 'pass' as const, reasons, counts, shortages: lacks, groups,
    wholeFamilies: ratio(families.filter((f) => cases.every((c) => c.family !== f || !first.has(c.caseId))).length, families.length), notApplicable: p.notApplicable, grants: 'nothing' as const,
  };
  return { ...body, digest: digestOf(body) };
}
