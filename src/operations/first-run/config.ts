import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { AxalError, compileSchema, decisionRefusal, deriveId, digestOf, isUtc, nowUtc, validateRecord, type Clock, type Database, type Decision, type Sha256Digest } from '#shared';
import { attest, keySigner, loadPolicy, parseDirectory, PolicyEngine, type Attestation, type Directory, type Signer } from '../../../security/index.ts';
import type { BenchApproval, BenchPurpose } from '../../../bench/models/authority.ts';
import { parseRequest, type PrepareRequest } from '../../../bench/qualification/prepare.ts';
import type { ModelEntry } from '../../inference/index.ts';
import { PrivateFolder, plainPath, within } from './folder.ts';

/** The settings of one computer, written by its owner. They hold local paths, so they are private. */
export type HostSettings = {
  schemaVersion: 'axal.first-run-host/1';
  /** A name for this computer. The memory account belongs to it. */ hostId: string;
  /** Who runs it, from principals.json. A grader and a reviewer need another controller. */ operator: string;
  /** What `bench/qualification/prepare.ts` takes: the model, its files, the rights decision, the highest cost and the end. */ request: PrepareRequest;
  runtimeVersion: string; notBefore: string;
  /** MLX-LM reaches no network and only its own files. */ confined?: boolean;
  /** The only folders that model files and the socket of a runtime may lie in. */ modelFolders: string[];
  /** A clone that holds the files the questions are about. */ source: string;
  plan: { repeats: number; limits: { maxOutputTokens: number; callTimeoutMs: number; loadTimeoutMs: number; seed: number; maxEvidenceBytes: number } };
};
const closed = (properties: Record<string, object>, optional: Record<string, object> = {}): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties: { ...properties, ...optional } });
const text = { type: 'string', minLength: 1, maxLength: 1000 }, int = (maximum: number): object => ({ type: 'integer', minimum: 1, maximum });
const settingsIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.first-run-host/1' }, hostId: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,119}$' }, request: { type: 'object' }, operator: { type: 'string', pattern: '^(?:human|agent):[a-z0-9-]{1,60}$' }, runtimeVersion: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$' }, notBefore: text,
  modelFolders: { type: 'array', minItems: 1, maxItems: 10, items: text }, source: text,
  plan: closed({ repeats: int(10), limits: closed({ maxOutputTokens: int(100_000), callTimeoutMs: int(3_600_000), loadTimeoutMs: int(3_600_000), seed: int(2 ** 31), maxEvidenceBytes: int(50_000_000) }) }),
}, { confined: { type: 'boolean' } }));
export function readSettings(home: PrivateFolder): { settings: HostSettings; digest: Sha256Digest } {
  const value = home.json('host.json', 200_000), issues = settingsIssues(value);
  // The field, never its value.
  if (issues.length) throw new AxalError('CONFIG_INVALID', `host.json does not have the expected form at ${issues[0]!.path || '/'}`);
  const s = { ...(value as HostSettings), request: parseRequest((value as HostSettings).request) };
  if (!isUtc(s.notBefore)) throw new AxalError('CONFIG_INVALID', 'host.json: notBefore is no UTC time with milliseconds');
  if (s.confined && s.request.local?.runtime !== 'mlx-lm') throw new AxalError('CONFIG_INVALID', 'host.json: only MLX-LM is started here. Start the server of llama.cpp with adapters/local/confine.ts');
  const folders = s.modelFolders.map(plainPath), l = s.request.local;
  // A folder that nobody has filled in yet is a missing step. One that lies elsewhere is a mistake.
  const places = !l || l.runtime === 'ollama' ? [] : l.runtime === 'mlx-lm' ? [l.modelDirectory] : [l.weightFile, l.socketPath];
  for (const p of places) if (!folders.some((f) => p !== f && within(p, f))) throw new AxalError('PLACE_REFUSED', 'a model file or a socket lies outside the folders for models');
  for (const p of l?.runtime === 'llama.cpp' ? [l.weightFile] : places) { try { plainPath(p); } catch (e) { if (!(e instanceof AxalError) || e.code !== 'PLACE_MISSING') throw e; } }
  plainPath(s.source);
  return { settings: s, digest: digestOf(s) };
}

const SPARE: Pick<ConstructorParameters<typeof PolicyEngine>[0], 'classify' | 'fence' | 'budget'> = {
  // This program checks decisions. It never permits the use of a tool, so nothing here can hold money or a lease for one.
  classify: () => null, fence: { refusal: () => 'NOT_HERE' }, budget: { reserve: () => ({ ok: false, code: 'NOT_HERE' }), settle: () => undefined },
};
export const KERNEL = 'policy:kernel';
/** Trust starts with `principals.json`: the public keys that the owner put there. */
export function readDirectory(home: PrivateFolder): Directory { return parseDirectory(home.json('principals.json')); }
export function hostEngine(home: PrivateFolder, db: Database, clock: Clock): { engine: PolicyEngine; signer: Signer } {
  const directory = readDirectory(home);
  let signer: Signer;
  try {
    const key = createPrivateKey(home.bytes('kernel.key', 10_000)), x = String(createPublicKey(key).export({ format: 'jwk' })['x']);
    const id = directory.get(KERNEL)?.keys.find((k) => k.publicKey === x)?.id;
    if (!id) throw new AxalError('KEY_UNKNOWN', 'the key of this program is not in principals.json');
    signer = keySigner(KERNEL, id, key);
  } catch (e) { throw e instanceof AxalError ? e : new AxalError('KEY_INVALID', 'kernel.key is no private key'); }
  const engine = new PolicyEngine({ db, clock, policy: loadPolicy(), directory, signer, ...SPARE });
  if (engine.signatureRefusal(attest(signer, { purpose: 'receipt', project: engine.project, digest: digestOf('check') }, clock), { purpose: 'receipt', digest: digestOf('check'), principalId: KERNEL })) throw new AxalError('KEY_REVOKED', 'the key of this program is no longer valid');
  return { engine, signer };
}
/** For somebody who only checks. Its own log is thrown away, so its key lives as long as the process. */
export const checkingEngine = (directory: Directory, db: Database, clock: Clock): PolicyEngine => new PolicyEngine({ db, clock, policy: loadPolicy(), directory, signer: keySigner(KERNEL, 'key_checkonly', generateKeyPairSync('ed25519').privateKey), ...SPARE });

export type SignedDecision = { decision: Decision; attestation: Attestation };
const RIGHTS_ACTION = 'rights.store';
/** What the owner allows: to keep exactly these files on this class of machine and to measure them there. It is no permission to serve them. */
export function rightsSubject(entry: ModelEntry, hardwareProfile: string, project: string): { id: string; digest: Sha256Digest; project: string } {
  const digest = digestOf({ schemaVersion: 'axal.run-rights/1', use: 'offline_evaluation', modelId: entry.id, source: entry.source, weightsDigest: entry.weightsDigest, templateDigest: entry.templateDigest, configDigest: entry.configDigest ?? null, quantization: entry.quantization, runtime: entry.runtime, license: { spdx: entry.license.spdx, evidenceDigest: entry.license.evidenceDigest }, hardwareProfile });
  return { id: deriveId('art', 'run-rights', digest), digest, project };
}
/** Admits the signed rights decision and says why it does not cover this model, or null. */
export function rightsRefusal(engine: PolicyEngine, signed: SignedDecision, entry: ModelEntry, hardwareProfile: string, clock: Clock): string | null {
  const { decision, attestation } = signed;
  if (!validateRecord(decision, { project: engine.project, kind: 'Decision' }).ok || decision.decisionType !== 'rights') return 'RIGHTS_INVALID';
  if (decision.id !== entry.license.decisionId) return 'RIGHTS_MISMATCH';
  const refusal = decisionRefusal(decision, { subject: rightsSubject(entry, hardwareProfile, engine.project), action: RIGHTS_ACTION, policyVersion: engine.policy.version, now: nowUtc(clock) });
  if (refusal) return refusal === 'EXPIRED' ? 'RIGHTS_EXPIRED' : `RIGHTS_${refusal}`;
  if (decision.expiresAt !== entry.license.expiresAt) return 'RIGHTS_MISMATCH';
  if (!engine.mayDecide(decision.actor.id, RIGHTS_ACTION)) return 'RIGHTS_DECIDER_NOT_ALLOWED';
  const admitted = engine.admitDecision(decision, attestation);
  if (!admitted.ok) return 'RIGHTS_NOT_VERIFIED';
  return engine.isAuthentic(decision) ? null : 'RIGHTS_WITHDRAWN';
}

export type SignedApproval = BenchApproval & { attestation: Attestation };
export const PURPOSES = ['benchmark', 'candidate'] as const;
export type Purpose = (typeof PURPOSES)[number];
export const PURPOSE: Record<Purpose, BenchPurpose> = { benchmark: 'hardware_benchmark', candidate: 'candidate_evaluation' };
export function readSigned<K extends 'approval' | 'rights'>(home: PrivateFolder, name: string, kind: K): K extends 'approval' ? SignedApproval : SignedDecision {
  const v = home.json(name, 500_000) as Record<string, unknown>, wanted = kind === 'approval' ? 'attestation,decision,scope,task' : 'attestation,decision';
  if (typeof v !== 'object' || v === null || Object.keys(v).sort().join() !== wanted || Object.values(v).some((x) => typeof x !== 'object' || x === null)) throw new AxalError('APPROVAL_INVALID', 'a signed file does not have the expected form');
  return v as never;
}

/** Questions that may be asked again and again. Every other split counts as sealed, also one that is new here. */
export const isPractice = (split: string | undefined): boolean => split === 'development' || split === 'calibration';
