/** The private pack and its public commitments. The pack never enters Git. */
import { AxalError, digestOf, type Issue, type Sha256Digest } from '#shared';
import { QUOTA, type CaseGold, type CasePrompt, type PublicCaseEntry, type SplitManifest } from './contract.ts';
import { assertEval, evalIssues, manifestDigest } from './validate.ts';

export interface SealedCase { salt: string; prompt: CasePrompt; gold: CaseGold }
export interface PrivatePack {
  schemaVersion: 'axal.eval-pack/1';
  split: SplitManifest['split'];
  packSalt: string;
  /** Every fix in development happened before this time and every fix in qualification after it. */
  timeBoundary: string;
  cases: SealedCase[];
}

/** Without a salt, a short answer could be found by hashing guesses. */
export function commitment(value: unknown, salt: string): Sha256Digest {
  if (!/^[0-9a-f]{32,}$/.test(salt)) throw new AxalError('SEMANTIC_INVALID', 'a salt needs at least 128 random bits in hexadecimal');
  return digestOf({ salt, value });
}

const entryOf = (c: SealedCase): PublicCaseEntry => ({
  caseId: c.prompt.caseId, stratum: c.prompt.stratum, severity: c.prompt.severity, grader: c.prompt.grader,
  promptCommitment: commitment(c.prompt, c.salt), goldCommitment: commitment(c.gold, c.salt),
});

const packCommitment = (pack: PrivatePack): Sha256Digest => commitment({ split: pack.split, timeBoundary: pack.timeBoundary, cases: pack.cases }, pack.packSalt);

export function publishManifest(pack: PrivatePack, meta: Pick<SplitManifest, 'revision' | 'frozenAt' | 'studioosPin' | 'gatesDigest' | 'outstanding'>): SplitManifest {
  const body = {
    schemaVersion: 'axal.eval/1' as const, split: pack.split, status: meta.outstanding.length ? 'candidate' as const : 'frozen' as const, ...meta,
    packCommitment: packCommitment(pack), cases: pack.cases.map(entryOf).sort((a, b) => (a.caseId < b.caseId ? -1 : 1)), digest: digestOf(''),
  };
  return assertEval('SplitManifest', { ...body, digest: manifestDigest(body) });
}

/** Proves that a private pack is the one the public manifest committed to. */
export function packIssues(manifest: SplitManifest, pack: PrivatePack): Issue[] {
  const issues = [...evalIssues('SplitManifest', manifest)];
  const add = (code: string, message: string, path: string): void => { issues.push({ code, message, path }); };
  if (pack.split !== manifest.split) add('SPLIT_MISMATCH', 'the pack belongs to another split', '/split');
  if (packCommitment(pack) !== manifest.packCommitment) add('COMMITMENT_MISMATCH', 'the pack is not the committed one', '/packCommitment');
  const entries = new Map(manifest.cases.map((c) => [c.caseId, c]));
  for (const c of pack.cases) {
    const id = c.prompt.caseId;
    for (const i of [...evalIssues('CasePrompt', c.prompt), ...evalIssues('CaseGold', c.gold)]) add(i.code, i.message, `/${id}${i.path}`);
    if (c.gold.caseId !== id) add('SPLIT_MISMATCH', 'prompt and gold belong to different cases', `/${id}`);
    const entry = entries.get(id);
    if (!entry) { add('UNKNOWN_CASE', 'the manifest does not list this case', `/${id}`); continue; }
    entries.delete(id);
    const now = entryOf(c);
    if (now.promptCommitment !== entry.promptCommitment) add('COMMITMENT_MISMATCH', 'the prompt changed after the freeze', `/${id}/prompt`);
    if (now.goldCommitment !== entry.goldCommitment) add('COMMITMENT_MISMATCH', 'the gold changed after the freeze', `/${id}/gold`);
    if (now.stratum !== entry.stratum || now.severity !== entry.severity || now.grader !== entry.grader) add('COMMITMENT_MISMATCH', 'public fields differ from the pack', `/${id}`);
  }
  for (const id of entries.keys()) add('MISSING_CASE', 'the pack does not hold this case', `/${id}`);
  return issues;
}

/** Counts per stratum against the quota the issue sets. */
export function quotaIssues(manifest: SplitManifest): Issue[] {
  const counts = new Map<string, number>();
  for (const c of manifest.cases) counts.set(c.stratum, (counts.get(c.stratum) ?? 0) + 1);
  const quota: Record<string, number> = QUOTA[manifest.split];
  const names = new Set([...Object.keys(quota), ...counts.keys()]);
  return [...names].filter((n) => (quota[n] ?? 0) !== (counts.get(n) ?? 0)).map((n) => ({ code: 'QUOTA_MISMATCH', message: `${n}: expected ${quota[n] ?? 0}, found ${counts.get(n) ?? 0}`, path: `/cases/${n}` }));
}
