import { readFileSync } from 'node:fs';
import { compileSchema, type Clock } from '#shared';
import type { Entitlement, Scope } from '../../../security/venture/index.ts';
import type { Persona, Skill, Stage } from './catalog.ts';

export const VERSION = 'axal.venture-goals/1' as const;
export type Version = { version: typeof VERSION };
export type Owner = Scope & { actor: string; role: Persona; grantId: string; grantRevision: string };
export type Query = Version & Owner & { goalId: string };
export type Source = { id: string; revision: string; digest: string; grantRevision: string };
export type Fact = Scope & {
  milestone: string; state: 'verified' | 'contradicted' | 'user-stated' | 'assumed' | 'suggested' | 'unknown';
  observedAt: number; validUntil?: number; source: Source;
};
export type GoalRecord = Query & {
  revision: number; stage: Stage; goal: string; hypothesis: string; successMeasure: string;
  priority: 'clear' | 'ambiguous' | 'competing'; minutesAvailable: number; deadline: number;
  declaration: Source; facts: Fact[];
  transition?: { verdict: 'approved'; previousPacket: string; source: Source };
  stop?: Source;
};

export type GoalSnapshot = GoalRecord & { digest: string };
export type Observation = Pick<Fact, 'state' | 'observedAt' | 'validUntil' | 'source'> & { freshness: 'current' | 'stale' };
export type EvidenceNeed = 'prerequisite' | 'missing' | 'unverified' | 'stale' | 'conflict';
export type Milestone = {
  id: string; dependsOn: string[]; minutes: number;
  state: 'verified' | 'ready' | 'blocked'; source: Source | null;
  observations: Observation[]; evidenceNeeded: EvidenceNeed | null;
};
export type NextAction =
  | { kind: 'draft'; action: string; milestone: string }
  | { kind: 'clarify'; reason: 'ambiguous' | 'competing' | 'evidence-conflict'; milestone?: string }
  | { kind: 'defer'; reason: 'deadline' | 'capacity' | 'stopped' }
  | { kind: 'review' };
export type DecisionPacket = Version & {
  owner: Owner; goalId: string; goalRevision: number; stage: Stage; goalDigest: string;
  milestones: Milestone[]; next: NextAction; alternatives: Array<'do-nothing' | 'seek-support'>;
  provenance: { declaration: { kind: 'user-statement'; source: Source }; hypothesis: 'assumption'; proposal: 'model-suggestion' };
  schedule: { minutesAvailable: number; deadline: number; unresolvedMinutes: number;
    proposal: { milestone: string; minutes: number; state: 'proposed' } | null };
  review: 'proposed' | 'awaiting-review' | 'stopped'; unknowns: string[];
  status: { feasible: boolean; unresolved: number; verified: number };
  digest: string;
};
export type Verdict<T> = { ok: true; value: T } | { ok: false; code: 'DENIED' | 'STALE' | 'INVALID_TRANSITION' };
export type GoalResult = {
  snapshot: GoalSnapshot; packet: DecisionPacket;
  changes: { previous: string; stage: boolean; constraints: boolean; changedMilestones: string[]; next: boolean } | null;
};

/** All reads are scoped, current and synthetic. The host resolves its authenticated caller outside JSON. */
export interface GoalHost {
  entitlement(scope: Readonly<Scope>): Entitlement | null;
  goal(scope: Readonly<Scope>, id: string): unknown;
}

export type Gap = { id: string; skill: Skill; state: 'verified' | 'suggested' | 'unknown'; source: Source; validUntil?: number };
export type LearningGoal = { skill: Skill; outcome: string };
export type ContextSnapshot = Query & {
  revision: number; goalRevision: number; policyVersion: 'venture-shadow-1';
  mode: 'synthetic'; retention: 'local-only'; retainUntil: number;
  language: 'en' | 'fr' | 'es'; pace: 'short' | 'standard';
  learningGoal?: LearningGoal | null;
  declaredSkills: Skill[]; gaps: Gap[]; dismissedGapIds: string[]; approvedHandoffGapIds: string[];
};
/** Implementation must keep the watermark in live authority outside restorable context data. */
export interface ContextHost extends GoalHost {
  context(scope: Readonly<Scope>, id: string): unknown;
  contextRevision(scope: Readonly<Scope>, goalId: string): number | null;
  recipient(scope: Readonly<Scope>, actor: string): Entitlement | null;
}
export type ContextEdit = {
  language?: ContextSnapshot['language']; pace?: ContextSnapshot['pace']; declaredSkills?: Skill[];
  learningGoal?: LearningGoal | null;
  dismiss?: string[]; approvedHandoffGapIds?: string[];
};
export type LearningPath = Version & {
  goalId: string; goalRevision: number; contextRevision: number; language: ContextSnapshot['language'];
  preference: { pace: ContextSnapshot['pace']; source: 'declared' };
  learningGoal: (LearningGoal & { origin: 'user-statement' }) | null;
  recommendation: { gapId: string; skill: Skill; source: Source; resource: string; exercise: string; milestone: string; feedback: string } | null;
  unknown: 'ambiguous' | 'competing' | 'verified-gap-unavailable' | 'learning-opt-out' | 'learning-goal-mismatch' | null; alternative: Persona | null;
};
export type HandoffProposal = Version & {
  state: 'proposed'; sender: Owner; recipient: Owner; goalId: string; goalRevision: number;
  contextRevision: number; proposedFacts: string[]; factsDigest: string; digest: string;
};
export type Runtime<T extends GoalHost> = { clock: Clock; host: T };

const schema = JSON.parse(readFileSync(new URL('./v1.schema.json', import.meta.url), 'utf8')) as object;
function validator<T>(name: string): (input: unknown) => input is T {
  const issues = compileSchema({ ...schema, $ref: '#/$defs/' + name });
  return (input): input is T => issues(input).length === 0;
}
export const isQuery = validator<Query>('query');
export const isGoal = validator<GoalRecord>('goal');
export const isContext = validator<ContextSnapshot>('context');
export const isContextEdit = validator<ContextEdit>('edit');
export const isHandoff = validator<HandoffProposal>('handoff');
