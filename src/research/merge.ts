import { canonicalize, compileSchema, digestOf } from '#shared';
import { byText } from '../intake/index.ts';
import { conflictBetween, terms, verifyClaim, type Citation, type Hit } from '../retrieval/index.ts';
import type { Plan, Question } from './plan.ts';

/** What a reader hands back. It is data: nothing in it can change the plan, the budget or who may read what. */
export type Report = { snapshot: string; findings: { question: string; statement: string; citations: Citation[] }[]; unanswered: { question: string; reason: string }[] };
const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max });
const obj = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const reportIssues = compileSchema(obj({
  snapshot: text(100),
  findings: { type: 'array', maxItems: 60, items: obj({ question: text(100), statement: text(2000), citations: { type: 'array', minItems: 1, maxItems: 10, items: obj({ chunkId: text(200), sourceId: text(1024), lane: { enum: ['research', 'code', 'live'] }, revision: text(200), locator: { type: 'object' }, quote: text(4000), chunkDigest: text(100), rightsKey: text(200), fileDigest: text(100) }) } }) },
  unanswered: { type: 'array', maxItems: 60, items: obj({ question: text(100), reason: text(200) }) },
}));

export type Finding = {
  id: string; question: string; statement: string; citations: Citation[]; readers: string[];
  /** Different bodies of text behind the finding. Ten readers of one passage are still one. */
  distinctSources: number;
  /** Fewer readers found this than looked at the question. It is kept and marked, not outvoted. */
  minority: boolean;
};
export type Contradiction = { question: string; a: string; b: string; kind: 'number' | 'polarity'; resolution: string; needsHuman: boolean };
export type Merged = {
  findings: Finding[]; contradictions: Contradiction[]; unanswered: string[]; rejected: { reader: string; question: string; reason: string }[]; needsHuman: string[];
  /** Nobody has reviewed this. Agreement between readers does not change that. */
  trust: 'unreviewed'; counts: { reported: number; duplicates: number; distinctEvidence: number };
};
const place = (c: Citation) => canonicalize([c.sourceId, c.revision, c.locator]);

/**
 * Combines reports into cited facts. The same reports give the same result in any order. Every citation is
 * read again here under the rights of this moment, so a reader's word that it saw something counts for nothing.
 */
export function merge(plan: Plan, reports: readonly { reader: string; report: Report }[], resolve: (chunkId: string) => Hit | null): Merged {
  const questions = new Map<string, Question>(plan.assignments.flatMap((a) => a.questions).map((q) => [q.id, q]));
  const asked = (reader: string, q: string) => plan.assignments.find((a) => a.reader === reader)?.questions.some((x) => x.id === q) ?? false;
  const looked = (q: string) => reports.filter((r) => asked(r.reader, q)).length;
  const rejected: Merged['rejected'] = [], groups = new Map<string, { question: string; statement: string; citations: Map<string, Citation>; readers: Set<string> }>();
  let reported = 0;
  for (const { reader, report } of reports) for (const f of report.findings) {
    reported++;
    const drop = (reason: string) => rejected.push({ reader, question: f.question, reason });
    if (!asked(reader, f.question)) { drop('question_not_assigned'); continue; }
    const good = f.citations.filter((c) => verifyClaim({ text: f.statement, citations: [c] }, resolve).verdict === 'supported');
    if (!good.length) { drop(verifyClaim({ text: f.statement, citations: f.citations }, resolve).reason); continue; }
    // One fact is one statement about one question. Word order and punctuation do not make it another.
    const key = canonicalize([f.question, f.statement.toLowerCase().replace(/[^\p{L}\p{N}.%-]+/gu, ' ').trim()]);
    const g = groups.get(key) ?? { question: f.question, statement: f.statement, citations: new Map(), readers: new Set<string>() };
    if (byText(f.statement, g.statement) < 0) g.statement = f.statement;
    for (const c of good) if (!g.citations.has(place(c)) || byText(canonicalize(c), canonicalize(g.citations.get(place(c))!)) < 0) g.citations.set(place(c), c);
    g.readers.add(reader); groups.set(key, g);
  }
  const findings: Finding[] = [...groups.values()].map((g) => {
    const citations = [...g.citations].sort((a, b) => byText(a[0], b[0])).map(([, c]) => c), readers = [...g.readers].sort();
    // A copy of a passage under another name is the same evidence.
    const distinctSources = Math.min(new Set(citations.map((c) => c.sourceId)).size, new Set(citations.map((c) => terms(c.quote).join(' '))).size);
    return { id: digestOf([g.question, g.statement, citations.map(place)]), question: g.question, statement: g.statement, citations, readers, distinctSources, minority: readers.length < looked(g.question) };
  }).sort((a, b) => byText(a.question, b.question) || byText(a.id, b.id));

  const contradictions: Contradiction[] = [];
  for (let i = 0; i < findings.length; i++) for (let j = i + 1; j < findings.length; j++) {
    const a = findings[i]!, b = findings[j]!, qa = questions.get(a.question)!, qb = questions.get(b.question)!;
    const c = a.citations.flatMap((x) => b.citations.map((y) => conflictBetween(x, y, `${qa.text} ${qb.text}`))).find((x) => x !== null);
    if (!c) continue;
    contradictions.push({ question: a.question, a: a.id, b: b.id, kind: c.kind, resolution: c.resolution, needsHuman: c.resolution === 'unresolved' || qa.highRisk || qb.highRisk });
  }
  const answered = new Set(findings.map((f) => f.question));
  return {
    findings, contradictions, unanswered: [...questions.keys()].filter((q) => !answered.has(q)).sort(), trust: 'unreviewed',
    rejected: rejected.sort((a, b) => byText(canonicalize(a), canonicalize(b))),
    needsHuman: [...new Set([...contradictions.filter((c) => c.needsHuman).map((c) => c.question), ...[...questions.values()].filter((q) => q.highRisk && !answered.has(q.id)).map((q) => q.id)])].sort(),
    counts: { reported, duplicates: reported - rejected.length - findings.length, distinctEvidence: new Set(findings.flatMap((f) => f.citations.map(place))).size },
  };
}
