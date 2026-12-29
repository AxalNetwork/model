/** Detection, classification, proposals and supervised handling of incidents (#40). Other modules import from here only. */
export * from './timeline.ts';
export { detect, detectStored, resourceKey, RULES, TRAFFIC_RULES, type DetectionRule, type ResourceId, type Verdict } from './detect.ts';
export { alarmKey, classify, INCIDENT_CLASSES, type Alarm, type Incident, type IncidentClass, type Topology } from './classify.ts';
export { correlate, type Correlation } from './correlate.ts';
export { recoveryOf, type AlarmAnswer, type Recovery } from './recovery.ts';
export { surroundings, type InfrastructureChange, type Nearby, type Surroundings } from './surroundings.ts';
export { reasonAbout, STATEMENT_KINDS, type Reasoning, type ReasoningInput, type Statement } from './reasoning.ts';
export { healthOf, type Health, type Required } from './health.ts';
export { ACTIONS, propose, toTask, type ActionId, type Proposal, type ProposalContext } from './propose.ts';
export { AUTONOMOUS_EXECUTION, isLive, mayRunAlone, Supervisor, type Episode, type IncidentState, type SupervisorOptions } from './supervisor.ts';
export { GATES, gateReport, ShadowLedger, type DrillResult, type GateInput, type ShadowStats } from './shadow.ts';
export { handOver, RESOURCE_SIGNALS, UNFILLED_SIGNALS, toResourceObservation, type Handover, type ReleaseContext, type ReleaseLink, type ResourceGap, type ResourceObservation, type ResourceObservationPort, type ResourceSignal } from './resource-observation.ts';
export { ESCALATION, Escalation, type Audience, type EscalationPolicy, type Notice, type NoticeSink, type Receipt } from './escalate.ts';
export { simulateLocal, type Simulation, type Workspace } from './simulate.ts';
export { ARCHIVE_LIMITS, EvidenceArchive, type ArchiveLimits, type Import } from './evidence-archive.ts';
