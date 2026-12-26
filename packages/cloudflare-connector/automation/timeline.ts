import type { Diagnosis, EvidenceItem } from '../../../src/diagnosis/index.ts';
import type { ResourceId } from './detect.ts';

/**
 * What this module needs from the incident timeline (Session 03, #29). It is a consumer port: when #29
 * publishes its own interface, an adapter goes here. Entries can only be added. They hold codes and no free
 * text, so nothing from a service or a log can reach a reader or a model through them.
 */
export type TimelineEntry = { /** The same id can arrive twice after a crash. It is one entry. */ id: string; incident: string; /** An incident of a resource. It names no release, because it is not about one. */ subject: { kind: 'resource' } & ResourceId; at: string; type: 'detected' | 'repeated' | 'diagnosed' | 'proposed' | 'approved' | 'rejected' | 'executed' | 'verified' | 'recovered' | 'closed' | 'expired' | 'blocked'; /** Upper case words, for example `NOT_REPAIRED` or `TASK_DRAFT`. */ code: string; /** Digest of the decision of a person, if there was one. */ decision: string | null; evidence: EvidenceItem[] };
export interface IncidentTimeline {
  append(entry: TimelineEntry): void;
  read(incident: string): TimelineEntry[];
  /** The release diagnosis of #20 for this commit, or null when there is none. */
  diagnosis(incident: string): Diagnosis | null;
}
