/**
 * Says what stands against a proposed training set. It trains nothing, writes nothing, and an empty list of findings is not a
 * permission: a person still has to approve a run (`adaptationBlockers`, docs/qualification/CAPABILITY-GAPS.md).
 */
import { AxalError, compileSchema, digestOf, nowUtc, scanValue, type Clock, type Sha256Digest } from '#shared';
import type { Specialty } from '../../src/inference/index.ts';
import { evaluateRights, isRevoked, ledgerHead, verifyLedger, type LedgerEntry, type RightsDecision } from '../../src/intake/index.ts';
import type { HoldoutGuard } from '../../src/memory/index.ts';
import { PUBLIC_SHARE, repositoryText, type PublicText } from '../holdout/index.ts';
import { parseTrainingSet, setDigest, textsOf, type Example, type SourcePin, type TrainingSet } from './set.ts';

export type Tool = { name: string; inputSchema: object; effect: 'read' | 'write' };
export type CheckContext = {
  clock: Clock; decisions: readonly RightsDecision[]; revocations: readonly LedgerEntry[];
  /** One for each sealed set in use. Without any, nobody can say that the set is clean. */ guards: readonly Pick<HoldoutGuard, 'overlaps' | 'cases' | 'digest'>[];
  /** Digests of generators that a person has read. */ programs: ReadonlySet<string>;
  tools: readonly Tool[]; /** Digests of results that a tool really returned. */ observed: ReadonlySet<string>;
  /** Public cases, by default everything in this repository. */ readable?: Pick<PublicText, 'share'>;
};
export type Code =
  | 'SOURCE_MISSING' | 'TRAINING_RIGHTS_MISSING' | 'TEACHER_RIGHTS_MISSING' | 'PROGRAM_UNKNOWN' | 'SECRET_OR_PRIVATE' | 'PUBLIC_CASE'
  | 'DUPLICATE_EXAMPLE' | 'FAMILY_IN_BOTH' | 'NEAR_COPY_IN_BOTH' | 'TOOL_UNKNOWN' | 'TOOL_CHANGES_SOMETHING' | 'ARGUMENTS_INVALID' | 'RESULT_NOT_OBSERVED' | 'CALLS_UNPAIRED';
export type Finding = { code: Code; example: string; /** Never text of the example. */ why: string };
export type Counts = { work: Specialty; training: number; validation: number; refusals: number; withTools: number; fromModels: number; families: number };
export type SetReport = {
  schemaVersion: 'axal.training-set-check/1'; set: Sha256Digest; id: string; revision: number; checkedAt: string; state: 'refused' | 'nothing_found';
  findings: Finding[]; /** How many examples come close to a sealed case. Which ones is not said, because that would tell what is sealed. */ sealedOverlaps: number;
  counts: Counts[]; /** Fits `adaptationBlockers`. */ sources: { id: string; trainingDecisionId: string | null }[]; /** The first of the decisions that ends. After it the check has to be made again. */ rightsUntil: string | null;
  against: { guards: string[]; sealedCases: number; ledger: ReturnType<typeof ledgerHead> }; limitations: string[]; grants: 'nothing'; digest: Sha256Digest;
};

/** The answers of a model are a source with a key of its own, so the same kind of decision covers them. */
export const teacherKey = (digest: string): string => `model:${digest}`;
const pinsOf = (e: Example): (SourcePin & { teacher: boolean })[] => [...e.sources.map((s) => ({ ...s, teacher: false })), ...(e.author.type === 'model' ? [{ sourceKey: teacherKey(e.author.digest), revision: e.author.digest, contentDigest: e.author.digest, teacher: true }] : [])];

function toolFindings(e: Example, tools: ReadonlyMap<string, Tool & { issues: (v: unknown) => readonly unknown[] }>, observed: ReadonlySet<string>): [Code, string][] {
  const out: [Code, string][] = [], open = new Set<string>(), seen = new Set<string>();
  for (const m of e.messages) {
    if (m.role === 'tool') {
      if (!open.delete(m.callId)) out.push(['CALLS_UNPAIRED', 'a result has no call before it']);
      if (!observed.has(digestOf(m.content))) out.push(['RESULT_NOT_OBSERVED', 'no tool is known to have returned this']);
      continue;
    }
    if (open.size) { out.push(['CALLS_UNPAIRED', 'a call has no result']); open.clear(); }
    if (m.role === 'assistant') for (const c of m.calls) {
      const tool = tools.get(c.tool);
      if (seen.has(c.id)) out.push(['CALLS_UNPAIRED', 'two calls have the same id']);
      seen.add(c.id); open.add(c.id);
      if (!tool) out.push(['TOOL_UNKNOWN', 'the catalogue has no such tool']);
      else {
        if (tool.effect !== 'read') out.push(['TOOL_CHANGES_SOMETHING', 'only reading may be learned']);
        if (tool.issues(c.arguments).length) out.push(['ARGUMENTS_INVALID', 'the arguments do not fit the schema']);
      }
    }
  }
  return out;
}

const triples = (e: Example): Set<string> => { const w = textsOf(e).join('\n').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []; return w.length < 3 ? new Set([w.join(' ')]) : new Set(w.slice(0, -2).map((_, i) => w.slice(i, i + 3).join(' '))); };
export const COPY_LIMIT = 0.6;
/** Validation examples that share more than the limit of their word triples with one training example. */
function nearCopies(examples: readonly Example[]): string[] {
  const training = examples.filter((e) => e.split === 'training').map(triples), places = new Map<string, number[]>();
  training.forEach((t, i) => { for (const x of t) { const p = places.get(x); if (p) p.push(i); else places.set(x, [i]); } });
  return examples.filter((e) => e.split === 'validation').filter((e) => {
    const mine = triples(e), shared = new Uint32Array(training.length);
    for (const x of mine) for (const i of places.get(x) ?? []) shared[i]!++;
    return shared.some((n, i) => n / (mine.size + training[i]!.size - n) > COPY_LIMIT);
  }).map((e) => e.id);
}

export function checkTrainingSet(value: unknown, c: CheckContext): SetReport {
  const set = parseTrainingSet(value);
  if (!c.guards.length || c.guards.some((g) => !(g.cases > 0))) throw new AxalError('GUARD_MISSING', 'without a guard for the sealed cases nobody can rule out an overlap');
  try { verifyLedger(c.revocations); } catch { throw new AxalError('LEDGER_INVALID', 'the list of withdrawals is broken'); }
  const tools = new Map(c.tools.map((t) => { try { return [t.name, { ...t, issues: compileSchema(t.inputSchema) }] as const; } catch { throw new AxalError('CATALOGUE_INVALID', 'a tool has no usable schema'); } }));
  if (tools.size !== c.tools.length) throw new AxalError('CATALOGUE_INVALID', 'a tool is listed twice');
  const now = nowUtc(c.clock), readable = c.readable ?? repositoryText(), findings: Finding[] = [], add = (example: string, code: Code, why: string): void => { if (!findings.some((f) => f.example === example && f.code === code && f.why === why)) findings.push({ code, example, why }); };

  const rights = new Map<string, { decision: string | null; until: string[]; reason: string }>(), rightsOf = (p: SourcePin) => {
    const key = digestOf([p.sourceKey, p.revision, p.contentDigest]), known = rights.get(key); if (known) return known;
    const v = evaluateRights(c.decisions, c.revocations, { ...p, use: 'training', purpose: set.purpose, now });
    const r = { decision: v.allowed ? v.decisionIds.at(-1)! : null, until: v.allowed ? c.decisions.filter((d) => v.decisionIds.includes(d.id)).map((d) => d.expiresAt) : [], reason: v.reason }; rights.set(key, r); return r;
  };
  const sources = new Map<string, string | null>(), splits = new Map<string, Set<string>>(), contents = new Map<string, string>(); let sealedOverlaps = 0;
  for (const e of set.examples) {
    if (!e.sources.length && e.author.type !== 'program') add(e.id, 'SOURCE_MISSING', 'nobody can check where it comes from');
    if (e.author.type === 'program' && !c.programs.has(e.author.digest)) add(e.id, 'PROGRAM_UNKNOWN', 'nobody has read this generator');
    for (const p of pinsOf(e)) {
      const r = rightsOf(p), id = digestOf([p.sourceKey, p.revision]);
      // One refusal is enough, also if another text with the same name is allowed.
      sources.set(id, sources.get(id) === null ? null : r.decision);
      if (r.decision === null) add(e.id, p.teacher ? 'TEACHER_RIGHTS_MISSING' : 'TRAINING_RIGHTS_MISSING', r.reason);
    }
    if (scanValue({ ...e, sources: e.sources.map((s) => [s.sourceKey, s.revision]) }).length) add(e.id, 'SECRET_OR_PRIVATE', 'a value looks like a secret or a private reference');
    const texts = textsOf(e);
    if (c.guards.some((g) => g.overlaps(texts, []))) sealedOverlaps++;
    if (texts.some((t) => readable.share(t) > PUBLIC_SHARE)) add(e.id, 'PUBLIC_CASE', 'it repeats a text that also holds public cases');
    for (const [code, why] of toolFindings(e, tools, c.observed)) add(e.id, code, why);
    const same = digestOf(e.messages), first = contents.get(same); if (first !== undefined) add(e.id, 'DUPLICATE_EXAMPLE', `the same as ${first}`); else contents.set(same, e.id);
    splits.set(e.family, (splits.get(e.family) ?? new Set()).add(e.split));
  }
  for (const e of set.examples) if (splits.get(e.family)!.size > 1) add(e.id, 'FAMILY_IN_BOTH', 'its family is in training and in validation');
  for (const id of nearCopies(set.examples)) add(id, 'NEAR_COPY_IN_BOTH', 'it is close to a training example');

  const n = (l: readonly Example[], f: (e: Example) => boolean): number => l.filter(f).length;
  const body = {
    schemaVersion: 'axal.training-set-check/1' as const, set: setDigest(set), id: set.id, revision: set.revision, checkedAt: now, state: findings.length || sealedOverlaps ? 'refused' as const : 'nothing_found' as const, findings, sealedOverlaps,
    counts: [...new Set(set.examples.map((e) => e.work))].sort().map((work): Counts => { const l = set.examples.filter((e) => e.work === work); return { work, training: n(l, (e) => e.split === 'training'), validation: n(l, (e) => e.split === 'validation'), refusals: n(l, (e) => e.refuses), withTools: n(l, (e) => e.messages.some((m) => m.role === 'tool')), fromModels: n(l, (e) => e.author.type === 'model'), families: new Set(l.map((e) => e.family)).size }; }),
    sources: [...sources].map(([id, trainingDecisionId]) => ({ id, trainingDecisionId })), rightsUntil: [...rights.values()].flatMap((r) => r.until).sort()[0] ?? null,
    against: { guards: c.guards.map((g) => g.digest), sealedCases: c.guards.reduce((s, g) => s + g.cases, 0), ledger: ledgerHead(c.revocations) },
    limitations: ['Whether an answer is right is not checked.', 'Rights are as good as the decisions given.', 'A retelling in other words can pass every comparison.'], grants: 'nothing' as const,
  };
  return { ...body, digest: digestOf(body) };
}

export type Resting = { set: Sha256Digest; id: string; revision: number; examples: string[] };
/** Every set version with an example that rests on something withdrawn. A model that was trained on one of them is affected too. */
export function restingOnWithdrawn(sets: readonly TrainingSet[], revocations: readonly LedgerEntry[]): Resting[] {
  try { verifyLedger(revocations); } catch { throw new AxalError('LEDGER_INVALID', 'the list of withdrawals is broken'); }
  return sets.map((v) => { const s = parseTrainingSet(v); return { set: setDigest(s), id: s.id, revision: s.revision, examples: s.examples.filter((e) => pinsOf(e).some((p) => isRevoked(revocations, { ...p, use: 'training' }))).map((e) => e.id) }; }).filter((r) => r.examples.length);
}
