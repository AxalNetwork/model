import type { Purpose, Role, ArtifactKind } from '../../../security/venture/index.ts';

export type Persona = Exclude<Role, 'administrator'>;
export type Stage = 'validate' | 'build' | 'raise' | 'grow' |
  'screen' | 'diligence' | 'ic' | 'monitor' |
  'prepare' | 'review' | 'deliver' | 'discover' | 'quote' | 'execute' | 'report';

interface Track {
  purpose: Purpose;
  artifact: ArtifactKind;
  stages: readonly Stage[];
  support: readonly Persona[];
}

export const tracks: Readonly<Record<Persona, Track>> = {
  founder: { purpose: 'founder-draft', artifact: 'project-brief', stages: ['validate', 'build', 'raise', 'grow'], support: ['advisor', 'operating-partner', 'investor'] },
  investor: { purpose: 'investment-draft', artifact: 'shared-brief', stages: ['screen', 'diligence', 'ic', 'monitor'], support: ['founder', 'advisor'] },
  advisor: { purpose: 'advisory-draft', artifact: 'engagement-note', stages: ['prepare', 'review', 'deliver'], support: ['founder', 'operating-partner'] },
  'operating-partner': { purpose: 'operations-draft', artifact: 'delivery-brief', stages: ['discover', 'quote', 'execute', 'report'], support: ['founder', 'advisor'] },
};

export type Skill = 'discovery' | 'delivery' | 'finance' | 'growth' | 'diligence' | 'portfolio' | 'advisory';
export type MilestoneRule = { id: string; proposal: string; minutes: number; dependsOn: readonly string[] };
type StageRule = { skill: Skill; milestones: readonly MilestoneRule[] };
const stage = (skill: Skill, input: string, proposal: string, outcome: string, review: string): StageRule => ({
  skill, milestones: [
    { id: input, proposal, minutes: 20, dependsOn: [] },
    { id: outcome, proposal: review, minutes: 30, dependsOn: [input] },
  ],
});

export const stages: Readonly<Record<Stage, StageRule>> = {
  validate: stage('discovery', 'interview-evidence', 'draft-interview-plan', 'hypothesis-evidence', 'draft-hypothesis-review'),
  build: stage('delivery', 'requirements-evidence', 'draft-scope-outline', 'prototype-evidence', 'draft-prototype-review'),
  raise: stage('finance', 'finance-evidence', 'draft-finance-checklist', 'raise-readiness-evidence', 'draft-raise-readiness-review'),
  grow: stage('growth', 'baseline-evidence', 'draft-baseline-checklist', 'experiment-evidence', 'draft-experiment-review'),
  screen: stage('diligence', 'mandate-evidence', 'draft-screening-checklist', 'fit-evidence', 'draft-screening-review'),
  diligence: stage('diligence', 'source-evidence', 'draft-diligence-questions', 'risk-evidence', 'draft-risk-review'),
  ic: stage('finance', 'decision-evidence', 'draft-ic-outline', 'assumptions-evidence', 'draft-ic-review'),
  monitor: stage('portfolio', 'portfolio-baseline', 'draft-monitoring-checklist', 'update-evidence', 'draft-monitoring-review'),
  prepare: stage('advisory', 'engagement-brief', 'draft-preparation-questions', 'scope-evidence', 'draft-engagement-review'),
  review: stage('advisory', 'material-evidence', 'draft-review-checklist', 'finding-evidence', 'draft-findings-review'),
  deliver: stage('delivery', 'deliverable-evidence', 'draft-deliverable-outline', 'feedback-evidence', 'draft-feedback-review'),
  discover: stage('discovery', 'need-evidence', 'draft-discovery-questions', 'fit-evidence', 'draft-delivery-fit-review'),
  quote: stage('finance', 'scope-evidence', 'draft-quote-outline', 'capacity-evidence', 'draft-capacity-review'),
  execute: stage('delivery', 'acceptance-evidence', 'draft-delivery-plan', 'progress-evidence', 'draft-progress-review'),
  report: stage('delivery', 'outcome-evidence', 'draft-report-outline', 'signoff-evidence', 'draft-outcome-review'),
};

export const skills: Readonly<Record<Skill, { resource: string; exercise: string; feedback: string }>> = {
  discovery: { resource: 'Synthetic interview worksheet', exercise: 'Separate an interview observation from a hypothesis.', feedback: 'Check each hypothesis against a cited observation.' },
  delivery: { resource: 'Synthetic acceptance checklist', exercise: 'Write measurable acceptance criteria for one deliverable.', feedback: 'Ask a reviewer to identify a missing check.' },
  finance: { resource: 'Synthetic assumptions worksheet', exercise: 'List the assumptions behind one forecast.', feedback: 'Ask which assumption most changes the result.' },
  growth: { resource: 'Synthetic experiment worksheet', exercise: 'Define a baseline, a metric and a comparison window.', feedback: 'Check whether the experiment can distinguish change from noise.' },
  diligence: { resource: 'Synthetic evidence register', exercise: 'Pair each diligence claim with a permitted source.', feedback: 'Mark unsupported claims as open questions.' },
  portfolio: { resource: 'Synthetic monitoring log', exercise: 'Compare a reported measure with its recorded baseline.', feedback: 'Ask a reviewer to distinguish absence from zero.' },
  advisory: { resource: 'Synthetic engagement brief', exercise: 'Write a review question tied to an agreed scope.', feedback: 'Check whether the answer fits the engagement.' },
};
