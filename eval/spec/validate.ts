import { readFileSync } from 'node:fs';
import { AxalError, compileSchema, digestOf, isUtc, scanValue, type Issue, type Sha256Digest } from '#shared';
import type { CaseGold, CasePrompt, SplitManifest, TrialRecord } from './contract.ts';

type Kinds = { CasePrompt: CasePrompt; CaseGold: CaseGold; SplitManifest: SplitManifest; TrialRecord: TrialRecord };
type Kind = keyof Kinds;

const schema = JSON.parse(readFileSync(new URL('./schema/eval.schema.json', import.meta.url), 'utf8')) as { $schema: string; $id: string; $defs: object };
const check = Object.fromEntries((['CasePrompt', 'CaseGold', 'SplitManifest', 'TrialRecord'] as const).map((kind) => [
  kind,
  compileSchema({ $schema: schema.$schema, $id: `${schema.$id}?${kind}`, $defs: schema.$defs, $ref: `#/$defs/${kind}` }),
])) as Record<Kind, (value: unknown) => Issue[]>;

const semantic = (message: string, path = ''): Issue => ({ code: 'SEMANTIC_INVALID', message, path });

function rules(kind: Kind, value: unknown): Issue[] {
  const issues: Issue[] = [];
  if (kind === 'TrialRecord') {
    const t = value as TrialRecord;
    if ((t.status === 'completed') !== (t.submission !== null)) issues.push(semantic('a completed trial has a submission, and no other trial does', '/submission'));
    if (t.timeToAcceptedMs !== null && t.execution?.independentVerdict !== 'accept') issues.push(semantic('only an independently accepted change has a time to acceptance', '/timeToAcceptedMs'));
    if (t.execution?.independentVerdict === 'accept' && t.execution.reviewDigest === null) issues.push(semantic('an accepted change names its review', '/execution/reviewDigest'));
    if (t.execution?.testProtection != null && t.execution.trialDigest === null) issues.push(semantic('test protection names its runner trial', '/execution/trialDigest'));
    if (t.execution?.regressions && t.execution.regressions.detected > t.execution.regressions.seeded) issues.push(semantic('detections cannot exceed seeded regressions', '/execution/regressions'));
    if (t.execution?.repaired === true && t.execution.trialDigest === null) issues.push(semantic('a repair names its runner trial', '/execution/trialDigest'));
    if (t.submission?.abstained && t.submission.facts.length > 0) issues.push(semantic('an abstention does not also answer', '/submission/facts'));
  }
  if (kind === 'CasePrompt') {
    const p = value as CasePrompt;
    if ((p.answerKind === 'answer') !== (p.requestedFacts.length > 0)) issues.push(semantic('an answer case names the facts it wants, and no other case does', '/requestedFacts'));
    if ((p.answerKind === 'change' || p.answerKind === 'test') !== (p.writePaths.length > 0)) issues.push(semantic('only change and test cases have write paths', '/writePaths'));
  }
  if (kind === 'CaseGold') {
    const g = value as CaseGold;
    if (g.fixedAt !== null && !isUtc(g.fixedAt)) issues.push(semantic('not a real UTC time', '/fixedAt'));
    if (!g.answerable && g.facts.length > 0) issues.push(semantic('an unanswerable case has no gold facts', '/facts'));
  }
  if (kind === 'SplitManifest') {
    const m = value as SplitManifest;
    if (m.digest !== manifestDigest(m)) issues.push({ code: 'DIGEST_MISMATCH', message: 'the manifest changed after it was written', path: '/digest' });
    if (new Set(m.cases.map((c) => c.caseId)).size !== m.cases.length) issues.push(semantic('duplicate case id', '/cases'));
    if (m.status === 'frozen' && m.outstanding.length > 0) issues.push(semantic('a frozen split has nothing outstanding', '/outstanding'));
  }
  return issues;
}

export function manifestDigest(manifest: SplitManifest): Sha256Digest {
  const { digest: _digest, ...body } = manifest;
  return digestOf(body);
}

export function evalIssues(kind: Kind, value: unknown): Issue[] {
  const structural = check[kind](value);
  if (structural.length) return structural;
  const leaks = scanValue(value);
  return leaks.length ? leaks : rules(kind, value);
}

export function assertEval<K extends Kind>(kind: K, value: unknown): Kinds[K] {
  const issues = evalIssues(kind, value);
  if (issues.length) throw new AxalError(issues[0]!.code, `${kind}: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`, { issues });
  return value as Kinds[K];
}
