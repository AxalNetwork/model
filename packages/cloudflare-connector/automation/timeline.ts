import type { Diagnosis, EvidenceItem } from '../../../src/diagnosis/index.ts';

/**
 * What this module needs from the incident timeline (Session 03, #29). It is a consumer port: when #29
 * publishes its own interface, an adapter goes here. Entries can only be added.
 */
export type TimelineEntry = { /** The same id can arrive twice after a crash. It is one entry. */ id: string; incident: string; at: string; type: 'detected' | 'repeated' | 'diagnosed' | 'proposed' | 'approved' | 'rejected' | 'executed' | 'verified' | 'recovered' | 'closed' | 'expired' | 'blocked'; statement: string; evidence: EvidenceItem[] };
export interface IncidentTimeline {
  append(entry: TimelineEntry): void;
  read(incident: string): TimelineEntry[];
  /** The release diagnosis of #20 for this commit, or null when there is none. */
  diagnosis(incident: string): Diagnosis | null;
}
