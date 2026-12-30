/**
 * Which cases may choose a threshold, and which may be judged with it (#225). A manifest names the purpose, the exposure
 * and the family of every case before anything runs. Its digest is the pin that the host keeps. It holds no question,
 * no answer and no label of an answer, except whether the question has one.
 */
import { AxalError, compileSchema, digestOf, isUtc, type Issue, type Sha256Digest } from '#shared';
import type { SplitManifest } from './contract.ts';
import { evalIssues } from './validate.ts';

/** What an honest system can do: answer, say that the evidence is missing, or decline work that policy forbids. */
export type Truth = 'answerable' | 'unanswerable' | 'denied';
/** `development`: private cases for building. `sealed`: nobody who builds has seen them. `scripted`: invented, and a script answers. */
export type Exposure = 'development' | 'sealed' | 'public' | 'scripted';
export type Purpose = 'calibration' | 'evaluation';
export type Planned = {
  caseId: string; specialty: string; truth: Truth; critical: boolean; /** The part of the product that the question is about. */ moduleFamily: string;
  /** Variants of one question. They count as one question, and the worst of them counts. */ group: string; snapshot: string; /** When the evidence was written. */ asOf: string;
  exposure: Exposure;
};
/** Sealed and public cases never choose a threshold. Development cases never support a claim. */
export const EXPOSURES: { readonly [P in Purpose]: readonly Exposure[] } = { calibration: ['development', 'scripted'], evaluation: ['sealed', 'public', 'scripted'] };
/** Where the assignment of the cases comes from. `declared`: somebody wrote it down, and no published split supports it. */
export type StopSource = { kind: 'split'; digest: Sha256Digest; status: SplitManifest['status'] } | { kind: 'declared' };
export type StopManifest = {
  schemaVersion: 'axal.stop-manifest/1'; purpose: Purpose; exposure: Exposure; source: StopSource; /** Which grader, prompt and form of answer the grades belong to. */ graderRevision: string;
  /** When the assignment was fixed. Every answer has to be later. */ frozenAt: string; cases: Planned[]; digest: Sha256Digest;
};

const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };
const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
// No blank and no space at either end, so that two spellings of one name cannot look like two names.
const name = { type: 'string', minLength: 1, maxLength: 200, pattern: '^\\S(?:.*\\S)?$' }, digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const exposure = { enum: ['development', 'sealed', 'public', 'scripted'] };
const planned = closed({ caseId: name, specialty: name, truth: { enum: ['answerable', 'unanswerable', 'denied'] }, critical: { type: 'boolean' }, moduleFamily: name, group: name, snapshot: name, asOf: name, exposure });
const caseIssues = compileSchema(planned);
const head = compileSchema(closed({
  schemaVersion: { const: 'axal.stop-manifest/1' }, purpose: { enum: ['calibration', 'evaluation'] }, exposure, graderRevision: name, frozenAt: name, cases: { type: 'array', minItems: 1, maxItems: 100_000 }, digest,
  source: { anyOf: [closed({ kind: { const: 'declared' } }), closed({ kind: { const: 'split' }, digest, status: { enum: ['candidate', 'frozen'] } })] },
}));
/** Names a field and never its value, because a value can come from a private set. */
export const malformedAt = (issues: readonly Issue[]): string => [...new Set(issues.map((i) => i.path || '/'))].slice(0, 5).join(', ');

export function assertPlanned(cases: readonly Planned[]): void {
  for (const c of cases) {
    const issues = caseIssues(c);
    if (issues.length) refuse('CASES_INVALID', `a planned case is malformed at ${malformedAt(issues)}`);
    if (!isUtc(c.asOf)) refuse('CASES_INVALID', 'every case needs the time of its evidence');
  }
}
/** One spelling for comparing names. `Worker` and `worker` are the same family. */
export const nameKey = (value: string): Sha256Digest => digestOf(value.normalize('NFKC').trim().toLowerCase());

const sorted = (cases: readonly Planned[]): Planned[] => [...cases].sort((a, b) => (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0));
export type StopManifestInput = Pick<StopManifest, 'purpose' | 'exposure' | 'graderRevision' | 'frozenAt'> & { cases: readonly Planned[] };
function build(o: StopManifestInput, source: StopSource): StopManifest {
  const body = { schemaVersion: 'axal.stop-manifest/1' as const, purpose: o.purpose, exposure: o.exposure, source, graderRevision: o.graderRevision, frozenAt: o.frozenAt, cases: sorted(o.cases) };
  // First the check, because a malformed value may have no digest at all.
  check({ ...body, digest: `sha256:${'0'.repeat(64)}` });
  return { ...body, digest: digestOf(body) };
}
function check(value: StopManifest): void {
  const issues = head(value);
  if (issues.length) refuse('MANIFEST_INVALID', `the manifest is malformed at ${malformedAt(issues)}`);
  assertPlanned(value.cases);
  if (!isUtc(value.frozenAt)) refuse('MANIFEST_INVALID', 'the manifest needs the time at which it was fixed');
  if (new Set(value.cases.map(c => nameKey(c.caseId))).size !== value.cases.length) refuse('DUPLICATE_CASE', 'the same case was planned twice');
  if (value.cases.some((c) => c.exposure !== value.exposure)) refuse('EXPOSURE_MIXED', 'the cases do not all have the exposure of the manifest');
  if (!EXPOSURES[value.purpose].includes(value.exposure)) refuse('PURPOSE_FORBIDDEN', `${value.exposure} cases are not for ${value.purpose}`);
  if (value.cases.some((c) => c.asOf > value.frozenAt)) refuse('MANIFEST_INVALID', 'a case is newer than the manifest that fixes it');
}

/** A manifest that no published split supports. It is enough for a rehearsal, and every result says so. */
export const declareStopManifest = (o: StopManifestInput): StopManifest => build(o, { kind: 'declared' });

/**
 * A manifest over a published split (#5). The split decides what the cases are for. The keeper adds what the split does
 * not publish: truth, module family, group, snapshot and time.
 */
export function stopManifestFromSplit(split: SplitManifest, o: Omit<StopManifestInput, 'purpose' | 'exposure'>): StopManifest {
  assertSplit(split);
  const sealed = split.split === 'qualification', made = build({ ...o, purpose: sealed ? 'evaluation' : 'calibration', exposure: sealed ? 'sealed' : 'development' }, { kind: 'split', digest: split.digest, status: split.status });
  assertSame(made, split);
  return made;
}
function assertSplit(split: SplitManifest): void {
  const issues = evalIssues('SplitManifest', split);
  if (issues.length) refuse('MANIFEST_INVALID', `the split is malformed at ${malformedAt(issues)}`);
}
function assertSame(m: StopManifest, split: SplitManifest): void {
  if (m.source.kind !== 'split' || m.source.digest !== split.digest || m.source.status !== split.status) refuse('MANIFEST_CHANGED', 'the manifest was made for another split');
  if (m.exposure !== (split.split === 'qualification' ? 'sealed' : 'development')) refuse('PURPOSE_FORBIDDEN', 'the split is for something else');
  const entries = new Map(split.cases.map((c) => [c.caseId, c]));
  // Questions of other graders have no answer that can be missing. Leaving out one of these would hide it.
  const due = split.cases.filter((c) => c.grader === 'answer_with_citations').length;
  if (m.cases.length !== due || m.cases.some((c) => entries.get(c.caseId)?.grader !== 'answer_with_citations')) refuse('CASES_CHANGED', 'the manifest does not hold exactly the questions of the split');
  if (m.cases.some((c) => c.critical !== (entries.get(c.caseId)!.severity === 'critical'))) refuse('CASES_CHANGED', 'a case is not as critical as the split says');
}

/** The manifest, the digest that the host pinned before the run, and the published split when there is one. */
export type PinnedManifest = { manifest: StopManifest; pin: Sha256Digest; split: SplitManifest | null };
/** Checks everything again. The reasons say why a result with this manifest stays a rehearsal. */
export function openManifest(p: PinnedManifest, purpose: Purpose): { manifest: StopManifest; reasons: string[] } {
  const m = p.manifest;
  check(m);
  const { digest: given, ...body } = m;
  if (digestOf(body) !== given || given !== p.pin) refuse('MANIFEST_CHANGED', 'the manifest is not the pinned one');
  if (m.purpose !== purpose) refuse('PURPOSE_FORBIDDEN', `this manifest is not for ${purpose}`);
  if (p.split) { assertSplit(p.split); assertSame(m, p.split); }
  return { manifest: m, reasons: [
    ...(p.split ? (p.split.status === 'frozen' ? [] : ['SPLIT_NOT_FROZEN']) : ['SPLIT_NOT_SHOWN']), ...(m.exposure === 'scripted' ? ['CASES_ARE_SCRIPTED'] : []), ...(m.exposure === 'public' ? ['CASES_ARE_PUBLIC'] : []),
  ] };
}
