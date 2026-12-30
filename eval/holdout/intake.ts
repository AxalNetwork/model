/**
 * Takes in a sealed set for one kind of work (#219), in two steps on two machines.
 *
 * The custodian runs `inspectPack` where the pack lies. It reads the cases, and gives back codes and numbers only. The author, the
 * custodian and the reviewer sign that statement. The host runs `intakeRefusals` on the statement: it never sees a case, and it
 * decides whether a run may use the set. Nothing here makes a case, and nothing says that a set is good or independent.
 *   node eval/holdout/intake.ts --template codebase_reasoning                    the empty forms
 *   node eval/holdout/intake.ts --inspect request.json --out <private file>      on the machine of the custodian
 *   node eval/holdout/intake.ts --check statement.json --profile <id>            what is missing. It cannot check a signature
 */
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, compileSchema, digestOf, isUtc, nowUtc, parseUtc, systemClock, type Clock, type Sha256Digest } from '#shared';
import type { Attestation, Directory, PolicyEngine } from '../../security/index.ts';
import { countCases, loadProfiles, packIssues, profileCritical, profileDigest, profileIssues, shortages, similarity, splitIssues, type CaseClasses, type CaseCounts, type GateProfile, type PrivatePack, type Shortage, type SourceReader, type SplitManifest } from '../spec/index.ts';
import { soundnessIssues } from '../spec/verify-pack.ts';
import { gitReader } from '../spec/source.ts';
import { readableCases, repositoryText, type PublicText } from './spent.ts';

export const INTAKE_ROLES = ['author', 'custodian', 'reviewer'] as const;
export type IntakeRole = (typeof INTAKE_ROLES)[number];
/** Public. It holds digests and numbers, and no id, label or text of a case. */
export type IntakeStatement = {
  schemaVersion: 'axal.pack-intake/1'; project: string; profile: Sha256Digest; manifest: Sha256Digest; pack: Sha256Digest; classes: Sha256Digest; sourcePin: string; counts: CaseCounts;
  temporal?: { development: Sha256Digest; cutoff: string };
  roles: Record<IntakeRole, string>; inspectedAt: string; expiresAt: string;
};
export type SignedIntake = { statement: IntakeStatement; attestations: Partial<Record<IntakeRole, Attestation>> };
export type IntakeProblem = { code: string; /** How many cases. Never which. */ count: number };

/** Two tasks of one set that share more than this are one task. The two splits use the same limit. */
export const MAX_SIMILARITY = 0.6;
/** Cases and people change, so a statement holds for a month. */
export const MAX_INTAKE_AGE_MS = 30 * 86_400_000;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export type InspectInput = {
  project: string; profile: GateProfile; manifest: SplitManifest; pack: PrivatePack; classes: CaseClasses; roles: Record<IntakeRole, string>;
  /** Manifests of all earlier sets, public or used. */ known: readonly SplitManifest[]; /** Commitments of sets that measured something. */ used: readonly Sha256Digest[]; /** The development pack, where the custodian has it. */ development: PrivatePack | null;
  /** The clone at the pinned commit. Null: nobody compared the labels with the source, and then the set is refused. */ read: SourceReader | null;
  developmentManifest?: SplitManifest;
  readable?: readonly PublicText[]; clock: Clock; validMs?: number;
};
/** Reads every case and names none. The statement exists only when nothing is wrong. */
export function inspectPack(o: InspectInput): { problems: IntakeProblem[]; shortages: Shortage[]; counts: CaseCounts | null; statement: IntakeStatement | null } {
  const found = new Map<string, number>(), add = (code: string, count = 1): void => { if (count > 0) found.set(code, (found.get(code) ?? 0) + count); };
  const { profile: p, manifest: m, pack } = o;
  if (profileIssues(p).length) throw new AxalError('PROFILE_INVALID', 'the gates do not hold together');
  // Structure first: everything below reads the cases.
  for (const i of packIssues(m, pack)) add(i.code);
  if (found.size) return { problems: problemsOf(found), shortages: [], counts: null, statement: null };
  if (m.status !== 'frozen') add('MANIFEST_NOT_FROZEN');
  if (m.split !== p.mode.split) add('SPLIT_MISMATCH');
  if (m.gatesDigest !== profileDigest(p)) add('GATES_CHANGED');
  const temporal = p.mode.split === 'qualification';
  const critical = profileCritical(p);
  if (temporal && (!critical || critical.checks.some(c => c.observation === null))) add('CRITICAL_POLICY_UNSUPPORTED');
  if (!isUtc(m.frozenAt) || !isUtc(pack.timeBoundary) || pack.timeBoundary >= m.frozenAt) add('CUTOFF_INVALID');
  if (temporal && pack.timeBoundary < m.frozenAt) {
    add('HOLDOUT_DATE_UNKNOWN', pack.cases.filter(c => c.gold.fixedAt === null).length);
    add('HOLDOUT_NOT_FRESH', pack.cases.filter(c => c.gold.fixedAt !== null &&
      (c.gold.fixedAt <= pack.timeBoundary || c.gold.fixedAt > m.frozenAt)).length);
    if (!o.development || !o.developmentManifest) add('DEVELOPMENT_COMPARISON_MISSING');
    else if (o.developmentManifest.status !== 'frozen' || !isUtc(o.developmentManifest.frozenAt) || o.developmentManifest.split !== 'development' ||
        o.developmentManifest.frozenAt > pack.timeBoundary || packIssues(o.developmentManifest, o.development).length ||
        o.development.cases.some(c => c.gold.fixedAt === null || c.gold.fixedAt > o.developmentManifest!.frozenAt)) add('DEVELOPMENT_COMPARISON_INVALID');
  }
  for (const i of splitIssues(o.development ? [o.development, pack] : [pack], { maxSimilarity: MAX_SIMILARITY })) add(i.code);
  const text = (c: PrivatePack['cases'][number]): string => [c.prompt.task, ...c.prompt.requestedFacts.map((f) => f.form), ...c.prompt.materials.map((x) => x.content)].join('\n');
  // Also inside one family: a question in other clothes adds nothing, and it would fill a group.
  const texts = pack.cases.map(text);
  for (let i = 0; i < texts.length; i++) if (texts.some((t, j) => j < i && similarity(t, texts[i]!) > MAX_SIMILARITY)) add('NEAR_DUPLICATE');
  const ids = new Set(o.known.flatMap((k) => k.cases.map((c) => c.caseId))), old = new Set(o.known.flatMap((k) => k.cases.flatMap((c) => [c.promptCommitment, c.goldCommitment])));
  const mine = new Map(m.cases.map((c) => [c.caseId, c]));
  add('CASE_REUSED', pack.cases.filter((c) => { const e = mine.get(c.prompt.caseId)!; return ids.has(c.prompt.caseId) || old.has(e.promptCommitment) || old.has(e.goldCommitment); }).length);
  if (o.used.includes(m.packCommitment) || o.known.some((k) => k.packCommitment === m.packCommitment)) add('PACK_SPENT');
  add('CASE_PUBLIC', readableCases(pack, [...(o.readable ?? []), repositoryText()]));
  if (o.read === null) add('SOURCE_NOT_COMPARED'); else for (const i of soundnessIssues(pack, o.read)) add(i.code);
  if (pack.cases.some((c) => c.prompt.base.kind !== 'studioos_commit' || c.prompt.base.sha !== m.studioosPin)) add('SOURCE_MOVED');
  const k = o.classes;
  if (k?.schemaVersion !== 'axal.case-classes/1' || k.pack !== m.packCommitment || !/^[0-9a-f]{32,}$/.test(k.salt) || !Array.isArray(k.adversarial) || new Set(k.adversarial).size !== k.adversarial.length || !k.adversarial.every((id) => mine.has(id))) add('CLASSES_INVALID');
  const adversarial = new Set(found.has('CLASSES_INVALID') ? [] : k.adversarial);
  const counts = countCases(p, pack.cases.map(({ prompt, gold }) => ({ caseId: prompt.caseId, stratum: prompt.stratum, severity: prompt.severity, grader: prompt.grader, answerable: gold.answerable, adversarial: adversarial.has(prompt.caseId), family: gold.family, facts: gold.facts.length })));
  const lacks = shortages(p, counts);
  if (found.size || lacks.length) return { problems: problemsOf(found), shortages: lacks, counts, statement: null };
  const now = o.clock.nowMs();
  return { problems: [], shortages: [], counts, statement: {
    schemaVersion: 'axal.pack-intake/1', project: o.project, profile: profileDigest(p), manifest: m.digest, pack: m.packCommitment, classes: digestOf(k), sourcePin: m.studioosPin, counts, roles: { ...o.roles },
    ...(temporal && o.developmentManifest ? { temporal: { development: o.developmentManifest.digest, cutoff: pack.timeBoundary } } : {}),
    inspectedAt: nowUtc(o.clock), expiresAt: new Date(now + Math.min(o.validMs ?? MAX_INTAKE_AGE_MS, MAX_INTAKE_AGE_MS)).toISOString(),
  } };
}
const problemsOf = (m: ReadonlyMap<string, number>): IntakeProblem[] => [...m].map(([code, count]) => ({ code, count })).sort((a, b) => (a.code < b.code ? -1 : 1));

const closed = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const digest = { type: 'string', pattern: DIGEST.source }, text = { type: 'string', minLength: 1, maxLength: 200 }, n = { type: 'integer', minimum: 0, maximum: 1e6 };
const statementShape = closed({
  schemaVersion: { const: 'axal.pack-intake/1' }, project: text, profile: digest, manifest: digest, pack: digest, classes: digest, sourcePin: { type: 'string', pattern: '^[0-9a-f]{40}$' },
  counts: closed({ cases: n, facts: n, families: n, largestFamily: n, otherGrader: n, groups: { type: 'object', additionalProperties: n, propertyNames: { pattern: '^[a-z_:]{1,60}$' } } }),
  roles: closed({ author: text, custodian: text, reviewer: text }), inspectedAt: text, expiresAt: text,
});
const statementIssues = compileSchema({ ...statementShape, properties: {
  ...statementShape.properties, temporal: closed({ development: digest, cutoff: text }),
} });

export type IntakeWant = { profile: GateProfile; /** The published manifest of the set. */ manifest: SplitManifest; /** Sets that measured something. */ used: readonly Sha256Digest[]; /** Who builds or runs the candidate. */ builder: string };
export type IntakeHost = { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; clock: Clock };
/** Why a run may not use this set. Empty: three people with three controllers signed these numbers. It says nothing about the candidate. */
export function intakeRefusals(signed: SignedIntake | null, want: IntakeWant, host: IntakeHost): string[] {
  const s = signed?.statement;
  if (!s) return ['INTAKE_MISSING'];
  if (statementIssues(s).length || !isUtc(s.inspectedAt) || !isUtc(s.expiresAt) || s.project !== host.engine.project) return ['INTAKE_INVALID'];
  const out: string[] = [], now = host.clock.nowMs(), m = want.manifest;
  if (s.profile !== profileDigest(want.profile) || m.gatesDigest !== s.profile) out.push('GATES_CHANGED');
  if (s.manifest !== m.digest || s.pack !== m.packCommitment || s.sourcePin !== m.studioosPin || s.counts.cases !== m.cases.length || m.status !== 'frozen') out.push('PACK_CHANGED');
  const critical = profileCritical(want.profile);
  if (want.profile.mode.split === 'qualification' && (!critical || critical.checks.some(c => c.observation === null))) out.push('CRITICAL_POLICY_UNSUPPORTED');
  if (want.profile.mode.split === 'qualification' &&
      (!s.temporal || !isUtc(s.temporal.cutoff) || s.temporal.cutoff >= m.frozenAt || s.temporal.development === m.digest)) out.push('TEMPORAL_EVIDENCE_MISSING');
  if (want.used.includes(s.pack)) out.push('PACK_SPENT');
  const from = parseUtc(s.inspectedAt), until = parseUtc(s.expiresAt);
  const current = from <= now && until > now && until > from && until - from <= MAX_INTAKE_AGE_MS && s.inspectedAt >= m.frozenAt;
  if (!current) out.push('INTAKE_EXPIRED');
  // The numbers are judged again here, so a statement cannot call a small set large enough.
  out.push(...shortages(want.profile, s.counts).map((x) => `${x.code} ${x.subject}`));
  const directory = host.engine.directory, builder = directory.get(want.builder);
  if (!builder) out.push('BUILDER_UNKNOWN');
  const who = INTAKE_ROLES.map((r) => ({ r, id: s.roles[r], x: directory.get(s.roles[r]) }));
  for (const { r, id, x } of who) {
    const proof = signed.attestations?.[r];
    if (!x?.active) out.push(`ROLE_UNKNOWN ${r}`);
    else if (!proof || host.engine.signatureRefusal(proof, { purpose: 'review', digest: digestOf(s), principalId: id })) out.push(`NOT_SIGNED ${r}`);
    else if (current && (!isUtc(proof.signedAt) || proof.signedAt < s.inspectedAt || proof.signedAt >= s.expiresAt || parseUtc(proof.signedAt) > now)) out.push(`SIGNATURE_TIME_INVALID ${r}`);
    if (x && x.controller === builder?.controller) out.push(`NOT_INDEPENDENT ${r}`);
  }
  // Three names of one controller are one person.
  const controllers = who.map((w) => w.x?.controller);
  if (new Set(controllers).size !== INTAKE_ROLES.length || controllers.includes(undefined)) out.push('CONTROLLERS_NOT_DISTINCT');
  if (!who[2]!.x?.roles.includes('review')) out.push('REVIEWER_NOT_ALLOWED');
  return [...new Set(out)];
}

/** Empty forms. They hold no case, and they do not pass a check. */
export const intakeTemplate = (p: GateProfile): object => ({
  needed: { cases: p.cases.minimum, askedTimes: p.cases.repeats, families: p.cases.families, largestFamily: `${p.cases.largestFamilyPpm / 1e4} % of the cases`, facts: p.cases.facts, groups: Object.fromEntries(p.groups.map((g) => [g.id, g.minimum])), grader: p.grader },
  request: { project: '', profileId: p.id, manifest: '/private/manifest.json', pack: '/private/pack.json', classes: '/private/classes.json', development: null, developmentManifest: null, clone: '/private/clone', roles: { author: '', custodian: '', reviewer: '' }, used: [] },
  classes: { schemaVersion: 'axal.case-classes/1', pack: '', salt: '', adversarial: [] },
  signed: { statement: null, attestations: { author: null, custodian: null, reviewer: null } },
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { template: { type: 'string' }, inspect: { type: 'string' }, check: { type: 'string' }, profile: { type: 'string' }, manifest: { type: 'string' }, out: { type: 'string' } } });
    const json = (path: string): never => { try { return JSON.parse(readFileSync(path, 'utf8')) as never; } catch { throw new AxalError('FILE_UNREADABLE', 'a file is missing or is no JSON'); } };
    const profile = (id: string): GateProfile => { const p = loadProfiles().get(id); if (!p) throw new AxalError('GATE_PROFILE_MISSING', 'no profile has this id'); return p; };
    const published = (): SplitManifest[] => { const dir = new URL('../spec/manifests/', import.meta.url); return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => json(new URL(f, dir).pathname)); };
    if (values.template) console.log(JSON.stringify(intakeTemplate(profile(values.template)), null, 2));
    else if (values.inspect) {
      const r = json(values.inspect) as { project: string; profileId: string; manifest: string; pack: string; classes: string; development: string | null; developmentManifest?: string | null; clone: string | null; roles: Record<IntakeRole, string>; used: Sha256Digest[] };
      const manifest = json(r.manifest) as SplitManifest;
      const found = inspectPack({ project: r.project, profile: profile(r.profileId), manifest, pack: json(r.pack), classes: json(r.classes), development: r.development === null ? null : json(r.development), roles: r.roles, ...(r.developmentManifest ? { developmentManifest: json(r.developmentManifest) as SplitManifest } : {}), known: published().filter((x) => x.digest !== manifest.digest), used: r.used, read: r.clone === null ? null : gitReader(r.clone), clock: systemClock });
      const { statement, ...rest } = found;
      console.log(JSON.stringify({ ...rest, accepted: false, next: statement ? 'Three people sign the statement' : 'Correct the set' }, null, 2));
      if (statement && values.out) (await import('../../bench/qualification/files.ts')).writePrivate(values.out, statement);
      process.exitCode = statement ? 0 : 2;
    } else if (values.check && values.profile && values.manifest) {
      const s = json(values.check) as SignedIntake, never = { project: s.statement?.project ?? '', signatureRefusal: () => 'NOT_CHECKED', directory: { get: () => undefined } } as never;
      // Without the directory of the host nobody is known, so this always ends with something open.
      console.log(JSON.stringify({ accepted: false, open: intakeRefusals(s, { profile: profile(values.profile), manifest: json(values.manifest), used: [], builder: 'nobody' }, { engine: never, clock: systemClock }) }, null, 2));
      process.exitCode = 2;
    } else throw new AxalError('ARGUMENT_MISSING', '--template <profile>, --inspect <request>, or --check <statement> with --profile and --manifest');
  } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'the intake failed'); process.exitCode = 1; }
}
