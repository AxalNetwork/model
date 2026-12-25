/** Detection, classification, proposals and supervised handling of incidents (#40). Other modules import from here only. */
export * from './timeline.ts';
export { detect, RULES, type DetectionRule, type Verdict } from './detect.ts';
export { classify, INCIDENT_CLASSES, type Incident, type IncidentClass, type Topology } from './classify.ts';
export { ACTIONS, propose, toTask, type ActionId, type Proposal, type ProposalContext } from './propose.ts';
export { AUTONOMOUS_EXECUTION, isLive, mayRunAlone, Supervisor, type Episode, type IncidentState, type SupervisorOptions } from './supervisor.ts';
export { GATES, gateReport, ShadowLedger, type DrillResult, type GateInput, type ShadowStats } from './shadow.ts';
