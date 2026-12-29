/**
 * Public contract of the technical brief (#28, #29): what an engineer needs to start, made from a plan, the code graph and,
 * for an incident, its evidence. Every statement about code has a source reference. A brief is text for a person, and starts nothing.
 */
import type { SourceRef } from '../../mirror/index.ts';
import type { CausalAnswer, DiagnosisRecord, RecordedCause } from '../../diagnosis/index.ts';
import type { ObservedRegression, DirectoryScans, Graph, SymbolKind, TestEvidence } from '../../graph/index.ts';
import type { Incident } from '../../incidents/index.ts';
import type { Isolation } from '../../workflows/map/index.ts';
import type { AffectedPath, Plan, PlanInput } from '../spec/index.ts';
import type { BriefCause } from './causes.ts';

export const BRIEF_SCHEMA = 'axal.technical-brief/1' as const;

export interface IncidentCase {
  incident: Incident;
  /** The diagnosis of the release that failed. Without it, no file is named as the cause. */
  record?: DiagnosisRecord | null;
  /** The answer of `explainFailure` about the same release. With it, a cause is planned as a fix only if both support it. */
  causal?: CausalAnswer | null;
}
export interface BriefInput extends Omit<PlanInput, 'request'> {
  request?: PlanInput['request'];
  from?: IncidentCase;
  graph: Graph;
  /** What each changed route does with the rows of one tenant, from #27. */
  isolation?: readonly Isolation[];
  observed?: readonly ObservedRegression[];
  scans?: DirectoryScans;
}

export interface BriefSource {
  path: string;
  role: AffectedPath['role'];
  why: string;
  ref: SourceRef | null;
  /** Definitions in the file, those that others use most first. */
  symbols: { name: string; kind: SymbolKind; usedByFiles: number; ref: SourceRef }[];
}
/** `here`: a file that changes uses it already. `table`: it reads or writes a table of the request. `beside`: files of the same folder use it. `name`: only its name fits, which proves nothing. */
export type ReuseBasis = 'here' | 'table' | 'beside' | 'name';
export interface Reusable { name: string; path: string; basis: ReuseBasis; why: string; usedByFiles: number; ref: SourceRef }
export interface Dependency { kind: 'binding' | 'table' | 'package' | 'issue'; name: string; why: string; ref: SourceRef | null }
export interface Risk { text: string; basis: 'plan' | 'used-elsewhere' | 'isolation' | 'incident' | 'diagnosis'; ref: SourceRef | null }
export interface BriefStep {
  id: string; title: string; paths: string[]; dependsOn: string[]; wave: number;
  /** Where to read first. */
  read: SourceRef[];
  /** Candidate fixes of the diagnosis. A person chooses. */
  fixes: { what: string; kind: 'exact' | 'direction'; risk: string; at: SourceRef | null }[];
  /** The step is done when these hold. */
  proof: string[];
  undo: string;
}

/** `verified`: complete evidence of a failure on a named subject. Only then is a plan made from it. */
export interface IncidentBasis {
  id: string;
  standing: 'verified' | 'not-verified';
  because: string[];
  /** What is still needed. */
  missing: string[];
  release: string | null;
  evidence: { digest: string; at: string; what: string }[];
  causes: (Pick<RecordedCause, 'id' | 'status' | 'mechanism' | 'claim' | 'wrongIf'> & { refs: SourceRef[] })[];
  /** Every cause that was weighed, with what speaks against it. Only with a causal answer. */
  weighed?: BriefCause[];
}

export interface TechnicalBrief {
  schemaVersion: typeof BRIEF_SCHEMA;
  repository: string;
  commit: string;
  from: 'request' | 'incident';
  incident: IncidentBasis | null;
  /** The plan it rests on. Null when an incident is not verified, and then there is nothing to implement yet. */
  plan: Plan | null;
  sources: BriefSource[];
  reuse: Reusable[];
  dependencies: Dependency[];
  risks: Risk[];
  sequence: BriefStep[];
  tests: { first: { path: string; evidence: TestEvidence; why: string; ref: SourceRef | null }[]; reached: number; write: string[]; scope: 'full-suite' };
  acceptance: { id: string; text: string; checkedBy: string }[];
  rollback: string[];
  /** What to look at after the change is live. The brief cannot do it. */
  verification: string[];
  unknowns: string[];
  requiresHumanReview: true;
  digest: string;
}
