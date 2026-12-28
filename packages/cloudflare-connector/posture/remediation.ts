import { deriveId } from '../contracts.ts';
import type { Finding, PostureReport } from './evaluate.ts';

/** What a person could do about one finding. It is text for a plan (#34) and starts nothing. */
export type Remediation = {
  id: string; finding: string; control: string; severity: Finding['severity']; confidence: Finding['confidence']; resource: string;
  /** Who can change this kind of setting. */
  owner: 'dns-operator' | 'edge-operator' | 'access-operator' | 'worker-owner' | 'credential-owner' | 'security-owner';
  change: 'dns' | 'tls' | 'waf' | 'access' | 'api' | 'worker' | 'token' | 'review';
  proposal: string; validation: string; evidenceDigest: string; baseline: string;
  /** `confirm` first when the finding is speculative. */
  next: 'confirm' | 'plan';
  execution: 'disabled';
};
const AREA: Record<string, Pick<Remediation, 'owner' | 'change'>> = {
  dns: { owner: 'dns-operator', change: 'dns' }, tls: { owner: 'edge-operator', change: 'tls' }, waf: { owner: 'edge-operator', change: 'waf' }, access: { owner: 'access-operator', change: 'access' }, api: { owner: 'edge-operator', change: 'api' },
  worker: { owner: 'worker-owner', change: 'worker' }, token: { owner: 'credential-owner', change: 'token' }, events: { owner: 'security-owner', change: 'review' }, drift: { owner: 'security-owner', change: 'review' },
};
export const areaOf = (control: string): Pick<Remediation, 'owner' | 'change'> => AREA[control.split('.')[0] ?? ''] ?? { owner: 'security-owner', change: 'review' };
/** One proposal for each finding, worst first. An unknown control has no proposal: read it first. */
export const remediationOf = (report: PostureReport): Remediation[] => report.findings.map((f) => ({
  id: deriveId('art', 'posture-remediation', f.id, f.evidence.digest, report.baseline), finding: f.id, control: f.control, severity: f.severity, confidence: f.confidence, resource: f.resource,
  ...areaOf(f.control), proposal: f.remediation, validation: f.validation, evidenceDigest: f.evidence.digest, baseline: report.baseline, next: f.standing === 'verified' ? 'plan' : 'confirm', execution: 'disabled',
}));
