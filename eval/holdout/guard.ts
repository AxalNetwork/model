/**
 * Runs where the sealed pack lives. It turns a frozen and accepted qualification pack into the private file that lets
 * memory refuse a lesson taken from a sealed case, and into a public receipt that says how much the file covers.
 */
import { closeSync, constants, fstatSync, openSync, writeFileSync } from 'node:fs';
import { AxalError, compileSchema, deriveId, digestOf, nowUtc, parseUtc, seal, sha256, toUtc, validateRecord, type Clock, type OperationReceipt, type Review, type Sha256Digest } from '#shared';
import { attest, type Attestation, type Directory, type PolicyEngine, type Signer } from '../../security/index.ts';
import { HoldoutGuard, holdoutFile, type HoldoutFile, type SealedCase } from '../../src/memory/index.ts';
import { evidenceRefusal, type PrivateEvidence, type SignedEvidence } from './evidence.ts';
import { privatePlace } from './ledger.ts';
import { PublicText, readableCases, repositoryText } from './spent.ts';
import { loadGates, packIssues, quotaIssues, splitIssues, type PrivatePack, type SplitManifest } from '../spec/index.ts';

export const HOLDOUT_REFUSALS = [
  'SPLIT_NOT_QUALIFICATION', 'NOT_FROZEN', 'PACK_INVALID', 'PACK_NOT_COMPLETE', 'DEVELOPMENT_OVERLAP', 'CASE_SPENT', 'NOT_ACCEPTED', 'ACCEPTANCE_STALE', 'EVALUATION_POLICY_CHANGED', 'TEXT_MISSING', 'IDENTITY_MISSING', 'IDENTITY_TOO_BROAD', 'SALT_INVALID', 'SELF_CHECK_FAILED',
  'EVIDENCE_NOT_SIGNED', 'EVIDENCE_CHANGED', 'EVIDENCE_NOT_INDEPENDENT', 'EVIDENCE_STALE',
  'PLACE_NOT_PRIVATE', 'RECEIPT_INVALID', 'RECEIPT_FORGED', 'RECEIPT_STALE', 'RECEIPT_OTHER_FILE', 'RECEIPT_OTHER_PACK', 'RECEIPT_OTHER_CANDIDATE',
] as const;
export type HoldoutRefusal = (typeof HOLDOUT_REFUSALS)[number];
/** Messages hold counts and never a case, because they end up in logs. */
const refuse = (code: HoldoutRefusal, message: string): never => { throw new AxalError(code, message); };

export interface GuardInput {
  pack: PrivatePack;
  manifest: SplitManifest;
  /** Cases in it have been used for tuning, so nothing in the sealed pack may resemble them. */
  development: PrivatePack;
  /** By case id. */
  evidence: Readonly<Record<string, PrivateEvidence>>;
  /** Prompt commitments and family digests of cases that somebody outside the evaluation has seen. See `familyDigest`. */
  spent: ReadonlySet<string>;
  /** Further texts that people outside the evaluation could read. Those of this repository are always compared. */
  readable?: readonly string[];
  /** An independent signature about `evidence`. */
  evidenceProof: SignedEvidence;
  acceptance: { review: Review; attestation: Attestation };
  /** The system that will be measured. A guard made for one candidate says nothing about when another was tuned. */
  candidate: { systemId: string; sourceSha: string };
  taskId: string;
  policyVersion: string;
  /** At least 128 random bits in hexadecimal, used for nothing else. */
  salt: string;
}
export interface GuardContext { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; clock: Clock; signer: Signer; acceptanceMaxAgeMs?: number; ttlMs?: number }

export interface GuardCoverage { cases: number; /** Cases whose prompt and solution text can both be compared. */ withText: number; withSolution: number; /** Cases with a commit, issue or file digest besides their own id. */ withIdentity: number; /** Cases of which only the names are guarded. The reviewer of a lesson has to look for these. */ keysOnly: number }
/** Public. It holds no salt, no case id, no label and no sketch. */
export interface GuardStatement {
  schemaVersion: 'axal.holdout-guard/2'; format: 'holdout/3'; file: Sha256Digest; /** Commitment to the solution and identity texts, and who compared them with the source. */ evidence: { root: Sha256Digest; verifierId: string }; split: 'qualification'; revision: number; manifest: Sha256Digest; packCommitment: Sha256Digest; gates: Sha256Digest;
  acceptance: { review: Sha256Digest; reviewerId: string }; candidate: GuardInput['candidate']; coverage: GuardCoverage; policyVersion: string; createdAt: string; expiresAt: string;
}
export interface GuardReceipt { record: OperationReceipt; attestation: Attestation; statement: GuardStatement }

const DAY = 86_400_000;
const HEX = /^[0-9a-f]{32,}$/;
/** Lets a list of spent cases name a family without saying which. */
export const familyDigest = (family: string): Sha256Digest => digestOf(['family', family]);
/** Packs were made with either form. */
const isContent = (text: string, digest: string): boolean => sha256(text) === digest || digestOf(text) === digest;

function checkAcceptance(i: GuardInput, c: GuardContext): void {
  const { review: r, attestation } = i.acceptance;
  const [reviewer, author] = [c.engine.directory.get(r.actor.id), c.engine.directory.get(r.authorId)];
  if (!validateRecord(r, { kind: 'Review', project: c.engine.project }).ok || r.verdict !== 'accepted' || r.subject.digest !== i.manifest.digest || r.subject.kind !== 'Artifact' || r.sourceSha !== i.manifest.studioosPin) refuse('NOT_ACCEPTED', 'there is no acceptance of exactly this manifest');
  if (!reviewer?.active || !reviewer.roles.includes('review') || !author || author.controller === reviewer.controller) refuse('NOT_ACCEPTED', 'the reviewer is not independent of the author of the pack');
  if (c.engine.signatureRefusal(attestation, { purpose: 'review', digest: r.digest, principalId: r.actor.id })) refuse('NOT_ACCEPTED', 'the acceptance is not signed by the reviewer it names');
  const age = c.clock.nowMs() - parseUtc(r.createdAt);
  if (r.policyVersion !== i.policyVersion || !(age >= -5000 && age <= (c.acceptanceMaxAgeMs ?? 30 * DAY)) || r.createdAt < i.manifest.frozenAt) refuse('ACCEPTANCE_STALE', 'the acceptance is too old, from another policy or from before the freeze');
}

/** Everything of one case that a lesson could repeat. */
function sealedCase(c: PrivatePack['cases'][number], e: PrivateEvidence | undefined, pin: string): SealedCase & { solution: boolean; identity: boolean } {
  const { prompt, gold } = c;
  const files = gold.oracle?.files ?? [];
  if (files.some((f) => !isContent(e?.files[f.path] ?? '', f.digest))) refuse('TEXT_MISSING', 'the text of a sealed file is missing or is not the committed one');
  const change = prompt.answerKind === 'change' || prompt.answerKind === 'test';
  const solution = [...files.map((f) => e!.files[f.path]!), ...(e?.solution ?? [])].filter((t) => t.trim());
  if (change && !(e?.solution ?? []).some((t) => t.trim())) refuse('TEXT_MISSING', 'a case that asks for code has no solution text');
  if (!prompt.task.trim()) refuse('TEXT_MISSING', 'a case has no task text');
  const named = [...gold.leaks, ...(e?.identities ?? [])].map((k) => k.trim()).filter(Boolean);
  if (gold.fixedAt !== null && !named.length) refuse('IDENTITY_MISSING', 'a case made from a real fix names no commit or issue');
  // The pinned commit is public and in every citation. As a key it would make the guard refuse everything.
  if (named.some((k) => k.length < 2 || (k.length >= 7 && pin.startsWith(k.toLowerCase())))) refuse('IDENTITY_TOO_BROAD', 'a case names the pinned commit or a single character');
  const digests = [...files.map((f) => f.digest), ...gold.facts.flatMap((f) => f.spans.map((s) => s.digest))];
  // One fact alone is often a common word, so the facts of a case are read together.
  const answers = [gold.facts.map((f) => `${f.key} ${f.accept.join(' ')}`).join('\n'), ...gold.causes, ...gold.negativeCases];
  return { id: prompt.caseId, keys: [...new Set([...named, ...digests])], texts: [prompt.task, ...prompt.materials.map((m) => m.content), ...answers, ...solution].filter((t) => t.trim()), solution: solution.length > 0, identity: named.length + digests.length > 0 };
}

export function buildGuard(i: GuardInput, c: GuardContext): { file: HoldoutFile; receipt: GuardReceipt } {
  const { pack, manifest } = i;
  if (pack.split !== 'qualification' || manifest.split !== 'qualification') refuse('SPLIT_NOT_QUALIFICATION', 'only the qualification split is guarded');
  if (manifest.status !== 'frozen' || manifest.outstanding.length) refuse('NOT_FROZEN', 'the manifest is a candidate or has open points');
  const broken = packIssues(manifest, pack);
  if (broken.length) refuse('PACK_INVALID', `${broken.length} problems between the pack and its manifest`);
  if (quotaIssues(manifest).length || manifest.cases.length !== pack.cases.length) refuse('PACK_NOT_COMPLETE', 'the split does not have its planned cases');
  if (manifest.gatesDigest !== digestOf(loadGates())) refuse('EVALUATION_POLICY_CHANGED', 'the pack was frozen under other gates');
  checkAcceptance(i, c);
  if (i.development.split !== 'development' || !i.development.cases.length) refuse('DEVELOPMENT_OVERLAP', 'without the development pack nobody can tell whether a case was tuned on');
  const shared = splitIssues([i.development, pack]);
  if (shared.length) refuse('DEVELOPMENT_OVERLAP', `${shared.length} problems between the two splits`);
  const entries = new Map(manifest.cases.map((e) => [e.caseId, e]));
  const spent = pack.cases.filter((x) => i.spent.has(entries.get(x.prompt.caseId)!.promptCommitment) || i.spent.has(familyDigest(x.gold.family))).length;
  if (spent) refuse('CASE_SPENT', `${spent} cases were seen outside the evaluation`);
  const readable = readableCases(pack, [repositoryText(), ...(i.readable?.length ? [i.readable.reduce((t, x) => t.add(x), new PublicText())] : [])]);
  if (readable) refuse('CASE_SPENT', `${readable} cases repeat a text that anybody could read`);
  const doubt = evidenceRefusal(i.evidenceProof, { ...i, maxAgeMs: c.acceptanceMaxAgeMs ?? 30 * DAY }, c);
  if (doubt) refuse(doubt, 'the solution and identity texts do not carry an independent signature');
  if (!HEX.test(i.salt) || i.salt === pack.packSalt || pack.cases.some((x) => x.salt === i.salt)) refuse('SALT_INVALID', 'the salt is short or used elsewhere');

  const cases = pack.cases.map((x) => sealedCase(x, Object.hasOwn(i.evidence, x.prompt.caseId) ? i.evidence[x.prompt.caseId] : undefined, manifest.studioosPin));
  const file = holdoutFile(cases.map(({ id, keys, texts }) => ({ id, keys, texts })), i.salt);
  const guard = new HoldoutGuard(file);
  // Each case must be found by its name and by its task, and an unrelated text must pass.
  const blind = cases.filter((x) => !guard.overlaps([], [x.id]) || (words(x.texts[0]!) >= 8 && !guard.overlaps([x.texts[0]!], []))).length;
  if (blind || guard.overlaps([CONTROL], [])) refuse('SELF_CHECK_FAILED', `${blind} cases are not found, or an unrelated text is refused`);

  const now = nowUtc(c.clock);
  const count = (f: (x: (typeof cases)[number]) => boolean): number => cases.filter(f).length;
  const statement: GuardStatement = {
    schemaVersion: 'axal.holdout-guard/2', format: file.format, file: file.digest as Sha256Digest, evidence: { root: i.evidenceProof.statement.root, verifierId: i.evidenceProof.statement.verifierId }, split: 'qualification', revision: manifest.revision, manifest: manifest.digest, packCommitment: manifest.packCommitment, gates: manifest.gatesDigest,
    acceptance: { review: i.acceptance.review.digest as Sha256Digest, reviewerId: i.acceptance.review.actor.id }, candidate: { ...i.candidate },
    coverage: { cases: cases.length, withText: count((x) => x.texts.some((t) => words(t) >= 5)), withSolution: count((x) => x.solution), withIdentity: count((x) => x.identity), keysOnly: file.keysOnly },
    policyVersion: i.policyVersion, createdAt: now, expiresAt: toUtc(c.clock.nowMs() + (c.ttlMs ?? 7 * DAY)),
  };
  const id = deriveId('rcp', digestOf(statement));
  const record = seal<'OperationReceipt'>({
    kind: 'OperationReceipt', id, project: c.engine.project, taskId: i.taskId, sourceSha: i.candidate.sourceSha, policyVersion: i.policyVersion, createdAt: now, actor: { type: 'tool', id: c.signer.principalId, profile: null }, links: [],
    operation: 'eval.holdout_guard', idempotencyKey: `holdout:${id}`, attempt: 1, status: 'succeeded', effect: 'none', startedAt: now, finishedAt: now, authorization: null, fence: null, inputDigest: digestOf(statement), outputDigest: file.digest, exitCode: 0,
    cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null }, error: null, evidenceState: 'observed',
  });
  return { file, receipt: { record, attestation: attest(c.signer, { purpose: 'receipt', project: c.engine.project, digest: record.digest }, c.clock), statement } };
}
const words = (t: string): number => t.match(/[\p{L}\p{N}_]+/gu)?.length ?? 0;
const CONTROL = 'Harbour cranes unload timber before breakfast while seagulls argue about yesterday and the tide turns slowly behind an old lighthouse on the northern shore.';

/** Writes the private file once, readable by its owner only, and never inside a Git worktree. */
export function writeGuard(path: string, file: HoldoutFile): void {
  const place = privatePlace(path);
  const fd = openSync(place, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { if ((fstatSync(fd).mode & 0o077) !== 0) refuse('PLACE_NOT_PRIVATE', 'others can read the file'); writeFileSync(fd, JSON.stringify(file)); } finally { closeSync(fd); }
}

const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const text = { type: 'string', minLength: 1, maxLength: 200 };
const n = { type: 'integer', minimum: 0 };
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const statementIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.holdout-guard/2' }, format: { const: 'holdout/3' }, file: digest, evidence: closed({ root: digest, verifierId: text }), split: { const: 'qualification' }, revision: n, manifest: digest, packCommitment: digest, gates: digest, acceptance: closed({ review: digest, reviewerId: text }),
  candidate: closed({ systemId: text, sourceSha: { type: 'string', pattern: '^[0-9a-f]{40}$' } }), coverage: closed({ cases: { type: 'integer', minimum: 1 }, withText: n, withSolution: n, withIdentity: n, keysOnly: n }), policyVersion: text, createdAt: text, expiresAt: text,
}));

/** What the user of the guard knows for itself: the public manifest it relies on and the candidate it runs. */
export interface GuardExpectation { manifest: SplitManifest; candidate: GuardInput['candidate']; policyVersion: string }

/** Opens the private file for memory. Everything is checked again each time, and a refusal means that no lesson is admitted. */
export function openGuard(file: HoldoutFile, receipt: GuardReceipt, want: GuardExpectation, c: Pick<GuardContext, 'engine' | 'clock'>): { guard: HoldoutGuard; coverage: GuardCoverage } {
  const { record: r, attestation, statement: s } = receipt;
  let valid = false;
  try { valid = statementIssues(s).length === 0 && validateRecord(r, { kind: 'OperationReceipt', project: c.engine.project }).ok; } catch { /* not a record */ }
  if (!valid) refuse('RECEIPT_INVALID', 'the receipt does not have the known form');
  const maker = c.engine.directory.get(r.actor.id);
  if (r.actor.type !== 'tool' || !maker?.active || !maker.roles.includes('test') || c.engine.signatureRefusal(attestation, { purpose: 'receipt', digest: r.digest, principalId: r.actor.id }) || r.operation !== 'eval.holdout_guard' || r.status !== 'succeeded' || digestOf(s) !== r.inputDigest || r.outputDigest !== s.file || r.sourceSha !== s.candidate.sourceSha) refuse('RECEIPT_FORGED', 'the receipt was not signed by the evaluator for this statement');
  const now = c.clock.nowMs();
  if (s.policyVersion !== want.policyVersion || now >= parseUtc(s.expiresAt) || parseUtc(s.createdAt) > now + 5000) refuse('RECEIPT_STALE', 'the receipt is too old or from another policy');
  if (s.manifest !== want.manifest.digest || s.packCommitment !== want.manifest.packCommitment || s.revision !== want.manifest.revision || want.manifest.status !== 'frozen' || s.gates !== digestOf(loadGates()) || s.coverage.cases !== want.manifest.cases.length) refuse('RECEIPT_OTHER_PACK', 'the guard was made from another pack or for other gates');
  if (digestOf(s.candidate) !== digestOf(want.candidate)) refuse('RECEIPT_OTHER_CANDIDATE', 'the guard was made for another candidate');
  if (file.digest !== s.file) refuse('RECEIPT_OTHER_FILE', 'this is not the file of the receipt');
  // The constructor recomputes the digest of the file and refuses older formats.
  const guard = new HoldoutGuard(file);
  if (file.cases !== s.coverage.cases || file.keysOnly !== s.coverage.keysOnly) refuse('RECEIPT_OTHER_FILE', 'the file covers other cases than the receipt says');
  return { guard, coverage: { ...s.coverage } };
}
