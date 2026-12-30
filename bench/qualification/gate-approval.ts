import { compileSchema, digestOf, isUtc, parseUtc, type Clock, type Sha256Digest } from '#shared';
import type { Attestation, Directory, PolicyEngine } from '../../security/index.ts';
import { loadGates, profileCritical, profileDigest, profileIssues, type GateFile, type GateProfile } from '../../eval/spec/index.ts';
import { MAX_DATE_GAP_MS } from './authority.ts';

/** What a person signs before the first run, with the purpose `decision`. It names exactly one revision of one profile. */
export type GateApproval = { schemaVersion: 'axal.gate-approval/1'; approvalId: string; project: string; profile: Sha256Digest; base: Sha256Digest; by: string; at: string; expiresAt: string };
export type SignedGates = { approval: GateApproval; attestation: Attestation };

const text = { type: 'string', minLength: 1, maxLength: 200 }, digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const shape = { schemaVersion: { const: 'axal.gate-approval/1' }, approvalId: { type: 'string', pattern: '^dec_[A-Za-z0-9]{8,64}$' }, project: text, profile: digest, base: digest, by: { type: 'string', pattern: '^human:[a-z0-9-]{1,60}$' }, at: text, expiresAt: text };
const issues = compileSchema({ type: 'object', additionalProperties: false, required: Object.keys(shape), properties: shape });

export type GateRefusal = 'GATES_NOT_APPROVED' | 'GATES_INVALID' | 'GATES_CHANGED' | 'GATES_NOT_SIGNED' | 'GATES_APPROVER_NOT_ALLOWED' | 'GATES_APPROVER_NOT_INDEPENDENT' | 'GATES_DATED_WRONG' | 'GATES_APPROVED_TOO_LATE' | 'GATES_APPROVAL_EXPIRED' | 'GATES_APPROVAL_REVOKED';
export type GateHost = { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal' | 'isRevoked'> & { directory: Directory }; clock: Clock };
/**
 * Null when a person signed exactly these gates before the run began. `startedAt` is null while nothing has run yet.
 * The time of the signature counts, and not only the time that the text states, so nobody can approve gates that fit a result.
 */
export function gateRefusal(profile: GateProfile, signed: SignedGates | null, want: { builder: string; startedAt: string | null }, host: GateHost, base: GateFile = loadGates()): GateRefusal | null {
  if (!signed) return 'GATES_NOT_APPROVED';
  if (profileIssues(profile, base).length) return 'GATES_INVALID';
  const critical = profileCritical(profile);
  if (profile.mode.split === 'qualification' && (!critical || critical.checks.some(c => c.observation === null))) return 'GATES_INVALID';
  const { approval: a, attestation } = signed, { engine } = host;
  if (issues(a).length || a.project !== engine.project || ![a.at, a.expiresAt].every(isUtc) || (want.startedAt !== null && !isUtc(want.startedAt))) return 'GATES_NOT_APPROVED';
  if (a.profile !== profileDigest(profile) || a.base !== digestOf(base)) return 'GATES_CHANGED';
  if (engine.signatureRefusal(attestation, { purpose: 'decision', digest: digestOf(a), principalId: a.by })) return 'GATES_NOT_SIGNED';
  const by = engine.directory.get(a.by), builder = engine.directory.get(want.builder);
  if (!by?.active || !by.roles.includes('approve')) return 'GATES_APPROVER_NOT_ALLOWED';
  if (!builder || builder.controller === by.controller) return 'GATES_APPROVER_NOT_INDEPENDENT';
  if (Math.abs(parseUtc(attestation.signedAt) - parseUtc(a.at)) > MAX_DATE_GAP_MS) return 'GATES_DATED_WRONG';
  const start = want.startedAt === null ? host.clock.nowMs() : parseUtc(want.startedAt);
  if (parseUtc(a.at) > start || parseUtc(attestation.signedAt) > start) return 'GATES_APPROVED_TOO_LATE';
  if (parseUtc(a.expiresAt) <= start) return 'GATES_APPROVAL_EXPIRED';
  return engine.isRevoked('decision', a.approvalId) ? 'GATES_APPROVAL_REVOKED' : null;
}
