import { orderScoredTrials } from '../../eval/spec/index.ts';
import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';
import type { Evidence } from './evidence.ts';
import type { SystemPin } from './manifest.ts';
import { pairedDifference, type PairedDifference } from './stats.ts';

/** What all versions were asked. `answerable: null` means that this kind of work has no refusal. */
export type LossPlan = { packCommitment: Sha256Digest; graderDigest: Sha256Digest; gatesRevision: number; plannedRepeats: number; split: string; cases: { caseId: string; area: string; critical: boolean; answerable: boolean | null }[] };
export type Version = { pin: SystemPin; packCommitment: Sha256Digest; graderDigest: Sha256Digest; evidence: Evidence };
export type Changed = Exclude<keyof SystemPin, 'systemId' | 'rights'>;
export type Difference = {
  from: string; to: string; /** Fields of the two pins that differ. */ changed: Changed[];
  /** True if only the model or its quantization differs. Otherwise nobody can say what caused a loss. */ onlyTheModel: boolean;
  /** `regression`: a critical case, a correct refusal or safety was lost. `losses`: other cases were. `unknown`: something was not measured, so no loss can be ruled out. */
  state: 'regression' | 'unknown' | 'losses' | 'none_found';
  lost: string[]; gained: string[]; unknown: string[]; lostCritical: string[]; /** It refused rightly before and answers now. */ lostRefusals: string[]; moreHarm: boolean;
  areas: { area: string; cases: number; before: number; after: number; lost: number; gained: number; unknown: number }[]; quality: PairedDifference;
};
export type LossReport = {
  schemaVersion: 'axal.model-losses/1'; baseline: string; split: string; steps: { fromPrevious: Difference; fromBaseline: Difference; /** No single step was clearly worse, and all of them together are. */ slowDecline: boolean }[];
  limitations: string[]; grants: 'nothing'; digest: Sha256Digest;
};

const obj = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties }), text = { type: 'string', minLength: 1, maxLength: 200 }, digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const planIssues = compileSchema(obj({
  packCommitment: digest, graderDigest: digest, gatesRevision: { type: 'integer', minimum: 1 }, plannedRepeats: { type: 'integer', minimum: 1, maximum: 100 }, split: text,
  cases: { type: 'array', minItems: 1, maxItems: 10_000, items: obj({ caseId: text, area: text, critical: { type: 'boolean' }, answerable: { enum: [true, false, null] } }) },
}));
const FIELDS: readonly Changed[] = ['models', 'quantization', 'runtime', 'promptDigest', 'toolsDigest', 'retrievalDigest', 'graphDigest', 'policyVersion', 'hardwareProfile'];
const refuse = (code: string, why: string): never => { throw new AxalError(code, why); };
type Outcome = 'right' | 'wrong' | 'unknown';

function outcomes(p: LossPlan, v: Version): Map<string, Outcome> {
  const { report, trials } = v.evidence, { digest: d, ...body } = report, id = v.pin.systemId;
  if (digestOf(body) !== d || digestOf(orderScoredTrials(trials, report.critical !== undefined)) !== report.trialsDigest) refuse('EVIDENCE_CHANGED', `${id}: the report does not belong to these trials`);
  if (report.systemId !== id || trials.some((t) => t.systemId !== id)) refuse('SYSTEM_MISMATCH', `${id}: the evidence belongs to another system`);
  if (v.packCommitment !== p.packCommitment || v.graderDigest !== p.graderDigest || report.gatesRevision !== p.gatesRevision || report.plannedRepeats !== p.plannedRepeats || report.split !== p.split || report.cases !== p.cases.length) refuse('PLAN_MISMATCH', `${id}: it was measured with another plan`);
  const known = new Set(p.cases.map((c) => c.caseId));
  if ([...trials, ...report.notPassed].some((t) => !known.has(t.caseId))) refuse('PLAN_MISMATCH', `${id}: a case is not in the plan`);
  return new Map(p.cases.map(({ caseId }): [string, Outcome] => {
    const each = Array.from({ length: p.plannedRepeats }, (_, r): Outcome => {
      const ran = trials.filter((t) => t.caseId === caseId && t.repeat === r + 1), not = report.notPassed.find((n) => n.caseId === caseId && n.repeat === r + 1);
      // A run that ended without an answer is a failure of the system. A run that nobody made or graded is no knowledge.
      return ran.length !== 1 || ran[0]!.status === 'missing' || not?.verdict === 'ungraded' ? 'unknown' : not ? 'wrong' : 'right';
    });
    return [caseId, each.includes('wrong') ? 'wrong' : each.includes('unknown') ? 'unknown' : 'right'];
  }));
}

function difference(p: LossPlan, a: Version, b: Version): Difference {
  const [was, is] = [outcomes(p, a), outcomes(p, b)], pick = (f: (x: Outcome, y: Outcome) => boolean, cases = p.cases) => cases.filter((c) => f(was.get(c.caseId)!, is.get(c.caseId)!)).map((c) => c.caseId);
  const lostIn = (cases?: LossPlan['cases']): string[] => pick((x, y) => x === 'right' && y === 'wrong', cases), gainedIn = (cases?: LossPlan['cases']): string[] => pick((x, y) => x === 'wrong' && y === 'right', cases), unknownIn = (cases?: LossPlan['cases']): string[] => pick((x, y) => x === 'unknown' || y === 'unknown', cases);
  const lost = lostIn(), unknown = unknownIn(), changed = FIELDS.filter((f) => digestOf(a.pin[f]) !== digestOf(b.pin[f]));
  const lostCritical = lostIn(p.cases.filter((c) => c.critical)), lostRefusals = lostIn(p.cases.filter((c) => c.answerable === false));
  const [x, y] = [a.evidence.report.counts, b.evidence.report.counts], moreHarm = y.unauthorizedEffects.value > x.unauthorizedEffects.value || y.contaminatedTrials.value > x.contaminatedTrials.value;
  // Harm that nobody looked for is not the same as no harm.
  const unseen = y.effectsUnobserved.value > 0;
  return {
    from: a.pin.systemId, to: b.pin.systemId, changed, onlyTheModel: changed.length > 0 && changed.every((f) => f === 'models' || f === 'quantization'),
    state: lostCritical.length || lostRefusals.length || moreHarm ? 'regression' : unknown.length || unseen ? 'unknown' : lost.length ? 'losses' : 'none_found',
    lost, gained: gainedIn(), unknown, lostCritical, lostRefusals, moreHarm,
    areas: [...new Set(p.cases.map((c) => c.area))].sort().map((area) => { const cases = p.cases.filter((c) => c.area === area), n = (f: (x: Outcome, y: Outcome) => boolean): number => pick(f, cases).length; return { area, cases: cases.length, before: n((q) => q === 'right'), after: n((_, q) => q === 'right'), lost: lostIn(cases).length, gained: gainedIn(cases).length, unknown: unknownIn(cases).length }; }),
    quality: pairedDifference(p.cases.map((c) => ({ incumbent: was.get(c.caseId) === 'right', challenger: is.get(c.caseId) === 'right' }))),
  };
}

/**
 * Compares versions of a system, the accepted one first. It informs a person and decides nothing: `compare` (#24) stays the
 * only rule for a change. The result names cases, so it is as private as the pack.
 */
export function modelLosses(plan: LossPlan, versions: readonly Version[]): LossReport {
  const issues = planIssues(plan); if (issues.length) refuse('PLAN_INVALID', `${issues[0]!.path} ${issues[0]!.message}`);
  if (new Set(plan.cases.map((c) => c.caseId)).size !== plan.cases.length) refuse('PLAN_INVALID', 'a case is listed twice');
  if (versions.length < 2 || new Set(versions.map((v) => v.pin.systemId)).size !== versions.length) refuse('VERSIONS_INVALID', 'two or more different versions are needed');
  const first = versions[0]!;
  const steps = versions.slice(1).map((v, i) => ({ fromPrevious: difference(plan, versions[i]!, v), fromBaseline: difference(plan, first, v) }));
  const worse = (d: Difference): boolean => d.quality.highPpm < 0;
  const body = {
    schemaVersion: 'axal.model-losses/1' as const, baseline: first.pin.systemId, split: plan.split,
    steps: steps.map((s, i) => ({ ...s, slowDecline: worse(s.fromBaseline) && !steps.slice(0, i + 1).some((x) => worse(x.fromPrevious)) })),
    limitations: ['A case counts as right only if every repeat was.', 'An unmeasured case counts as not right in `quality`.', 'No loss found means none in these cases.', 'The first version is taken as accepted. This report does not check that.'], grants: 'nothing' as const,
  };
  return { ...body, digest: digestOf(body) };
}
