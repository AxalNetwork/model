/**
 * What has to be true before a new sealed set may measure a system. The document is `FRESH-HOLDOUT.md` beside this file. This
 * checks the public record of the steps. It cannot see whether a person told somebody a case, so each role signs for itself.
 */
import { compileSchema, digestOf, parseUtc, type Clock, type Issue, type Sha256Digest } from '#shared';
import type { Attestation, Directory, PolicyEngine } from '../../security/index.ts';

/** `builder` develops the candidate. All others must have another controller than the builder. */
export const HOLDOUT_ROLES = ['builder', 'case_author', 'labeller', 'adjudicator', 'reviewer', 'custodian', 'operator'] as const;
export type HoldoutRole = (typeof HOLDOUT_ROLES)[number];
export interface HoldoutProtocol {
  format: 'axal.holdout-protocol/1'; project: string;
  candidate: { systemId: string; sourceSha: string; /** Digest of prompts, models, limits and lessons that are fixed with it. */ configuration: Sha256Digest };
  /** Commitment and manifest of the sealed set, and the gates that were fixed with it. */
  pack: Sha256Digest; manifest: Sha256Digest; gates: Sha256Digest;
  roles: Record<HoldoutRole, string>;
  /** In this order. A null has not happened. */
  gatesFixedAt: string | null; packSealedAt: string | null; candidateFrozenAt: string | null; openedAt: string | null;
  /** Runs of the candidate on this set. There is one, and a stopped run counts. */
  runs: number;
  /** Everybody outside the roles who saw a case, by principal. One is enough to spend the set. */
  disclosedTo: string[];
}
export interface SignedProtocol { protocol: HoldoutProtocol; attestations: Partial<Record<HoldoutRole, Attestation>> }

const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, text = { type: 'string', minLength: 1, maxLength: 200 }, time = { anyOf: [{ type: 'null' }, { type: 'string', pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' }] };
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const schemaIssues = compileSchema(closed({
  format: { const: 'axal.holdout-protocol/1' }, project: text, candidate: closed({ systemId: text, sourceSha: { type: 'string', pattern: '^[0-9a-f]{40}$' }, configuration: digest }), pack: digest, manifest: digest, gates: digest,
  roles: closed(Object.fromEntries(HOLDOUT_ROLES.map((r) => [r, text]))), gatesFixedAt: time, packSealedAt: time, candidateFrozenAt: time, openedAt: time, runs: { type: 'integer', minimum: 0 }, disclosedTo: { type: 'array', items: text },
}));

/** Empty when this set may be opened now, once, for this candidate. It never says that the candidate is good. */
export function protocolIssues(signed: SignedProtocol, c: { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; clock: Clock }): Issue[] {
  const p = signed?.protocol, out: Issue[] = [];
  const add = (code: string, message: string, path = ''): void => { out.push({ code, message, path }); };
  if (!p || schemaIssues(p).length || p.project !== c.engine.project) return [{ code: 'PROTOCOL_INVALID', message: 'the record does not have the known form', path: '' }];
  const who = (r: HoldoutRole) => c.engine.directory.get(p.roles[r]);
  const builder = who('builder')?.controller;
  for (const r of HOLDOUT_ROLES) {
    const x = who(r), proof = signed.attestations[r];
    if (!x?.active) add('ROLE_UNKNOWN', 'nobody active has this role', r);
    else if (r !== 'builder' && x.controller === builder) add('SAME_CONTROLLER', 'the controller of the candidate may not have this role', r);
    if (!proof || c.engine.signatureRefusal(proof, { purpose: 'review', digest: digestOf(p), principalId: p.roles[r] })) add('ROLE_NOT_SIGNED', 'this role has not signed the record', r);
  }
  // One of them alone could otherwise write a case, label it and accept it.
  const [author, labeller, adjudicator, reviewer] = (['case_author', 'labeller', 'adjudicator', 'reviewer'] as const).map((r) => p.roles[r]);
  if (author === labeller || labeller === adjudicator) add('LABELS_NOT_INDEPENDENT', 'the author, the second labeller and the adjudicator are not three', 'labeller');
  const [a, r] = [who('case_author')?.controller, who('reviewer')?.controller];
  if (author === reviewer || (a !== undefined && a === r)) add('REVIEW_NOT_INDEPENDENT', 'the reviewer belongs to the author of the cases', 'reviewer');
  const steps = [p.gatesFixedAt, p.packSealedAt, p.candidateFrozenAt].map((t) => { try { return t === null ? null : parseUtc(t); } catch { return null; } });
  steps.forEach((t, i) => { if (t === null) add('STEP_MISSING', 'a step has not happened', ['gatesFixedAt', 'packSealedAt', 'candidateFrozenAt'][i]!); });
  if (steps.every((t) => t !== null) && !(steps[0]! <= steps[1]! && steps[1]! <= steps[2]! && steps[2]! <= c.clock.nowMs())) add('STEPS_OUT_OF_ORDER', 'gates, then the sealed set, then the candidate are fixed');
  if (p.openedAt !== null || p.runs > 0) add('ALREADY_OPENED', 'the set has measured something, so it is a regression set now');
  if (p.disclosedTo.length) add('CASE_SPENT', `${p.disclosedTo.length} people outside the roles saw a case`);
  return out;
}
