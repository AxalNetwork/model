import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';

export const LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5'] as const;
export type Level = (typeof LEVELS)[number];
/** Only the first three can support a requirement. The rest are listed so that nobody mistakes them for evidence. */
export const PROOF = ['measurement', 'independent_review', 'rights_decision'] as const;
export const NOT_PROOF = ['synthetic_test', 'self_review', 'closed_issue', 'merged_pull_request'] as const;
export type Proof = (typeof PROOF)[number];
export type Requirement = { id: string; level: Level; needs: Proof; text: string };
export type EvidenceItem = {
  requirement: string; kind: Proof | (typeof NOT_PROOF)[number]; summary: string; source: string;
  /** The exact commit of this repository that the evidence is about. */
  revision: string; result: 'passed' | 'failed' | 'inconclusive';
  producedBy: string;
  /** Who checked it, and who controls that reviewer. Two sessions of one account have the same controller. */
  review: { by: string; controller: string; verdict: 'accepted' | 'rejected' } | null; controller: string; expiresAt: string | null;
};
export type LevelFile = { schemaVersion: 'axal.levels/1'; note: string; requirements: Requirement[]; evidence: EvidenceItem[] };
export type RequirementState = Requirement & { shown: boolean; evidence: { item: EvidenceItem; ignoredBecause: string[] }[] };
export type LevelReport = {
  schemaVersion: 'axal.level-report/1'; asOf: string; fileDigest: Sha256Digest;
  levels: { level: Level; shown: number; of: number; /** Every requirement of this level and of all below it is shown. */ readyForDecision: boolean; requirements: RequirementState[] }[];
  /** Always empty. A person with authority confers a level elsewhere, for named scope and revision. */
  conferred: readonly []; statement: string; digest: Sha256Digest;
};

const text = { type: 'string', minLength: 1, maxLength: 600 };
const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const issuesOf = compileSchema(closed({
  schemaVersion: { const: 'axal.levels/1' }, note: text,
  requirements: { type: 'array', minItems: 1, items: closed({ id: { type: 'string', pattern: '^[a-z0-9-]+$' }, level: { enum: [...LEVELS] }, needs: { enum: [...PROOF] }, text }) },
  evidence: { type: 'array', items: closed({ requirement: text, kind: { enum: [...PROOF, ...NOT_PROOF] }, summary: text, source: text, revision: { type: 'string', pattern: '^[0-9a-f]{40}$' }, result: { enum: ['passed', 'failed', 'inconclusive'] }, producedBy: text, review: { anyOf: [{ type: 'null' }, closed({ by: text, controller: text, verdict: { enum: ['accepted', 'rejected'] } })] }, controller: text, expiresAt: { anyOf: [{ type: 'null' }, { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T00:00:00\\.000Z$' }] } }) },
}));

export function parseLevels(value: unknown): LevelFile {
  const issues = issuesOf(value);
  if (issues.length) throw new AxalError('LEVELS_INVALID', `${issues[0]!.path} ${issues[0]!.message}`);
  const f = value as LevelFile;
  const ids = new Set(f.requirements.map((r) => r.id));
  if (ids.size !== f.requirements.length || f.evidence.some((e) => !ids.has(e.requirement))) throw new AxalError('LEVELS_INVALID', 'evidence names an unknown requirement, or a requirement is listed twice');
  for (const level of LEVELS) if (!f.requirements.some((r) => r.level === level)) throw new AxalError('LEVELS_INVALID', `${level} has no requirement`);
  return f;
}

/** Sorts evidence into what counts and what does not. It never confers a level, whatever the evidence says. */
export function levelReport(file: LevelFile, asOf: string): LevelReport {
  const f = parseLevels(file);
  const stateOf = (r: Requirement): RequirementState => {
    const evidence = f.evidence.filter((e) => e.requirement === r.id).map((item) => ({ item, ignoredBecause: weakness(r, item, asOf) }));
    // One valid failure outweighs a pass until somebody removes or supersedes it.
    const failed = evidence.some((e) => e.item.kind === r.needs && e.item.result === 'failed');
    return { ...r, shown: !failed && evidence.some((e) => e.ignoredBecause.length === 0), evidence };
  };
  let below = true;
  const levels = LEVELS.map((level) => {
    const requirements = f.requirements.filter((r) => r.level === level).map(stateOf);
    const shown = requirements.filter((r) => r.shown).length;
    below &&= shown === requirements.length;
    return { level, shown, of: requirements.length, readyForDecision: below, requirements };
  });
  const body = { schemaVersion: 'axal.level-report/1' as const, asOf, fileDigest: digestOf(f), levels, conferred: [] as const, statement: 'This report confers no level and grants no permission. Tests, closed issues and merged pull requests never change that.' };
  return { ...body, digest: digestOf(body) };
}
function weakness(r: Requirement, e: EvidenceItem, asOf: string): string[] {
  if (e.kind !== r.needs) return [`needs ${r.needs.replaceAll('_', ' ')}, this is ${e.kind.replaceAll('_', ' ')}`];
  return [
    e.result !== 'passed' && `result: ${e.result}`,
    e.review === null ? 'nobody reviewed it' : e.review.verdict !== 'accepted' ? 'the reviewer rejected it' : (e.review.by === e.producedBy || e.review.controller === e.controller) && 'the reviewer is not independent',
    e.expiresAt !== null && e.expiresAt <= asOf && 'expired',
  ].filter((x): x is string => typeof x === 'string');
}
