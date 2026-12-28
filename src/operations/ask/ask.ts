/** One question, answered from one pinned snapshot, offline and without a model. */
import { nowUtc, type Clock } from '#shared';
import { describeLocator } from '../../intake/index.ts';
import { ask as askPassages, type AbstainReason, type Answer, type Citation, type Filter } from '../../retrieval/index.ts';
import { FORMS, graphForm, type Found } from './forms.ts';
import { Abstain, Host, type AskConfig } from './host.ts';
import { ANSWER_VERSION, seal, type Claim, type Place, type QuestionAnswer, type ReasonCode } from './result.ts';

export const MAX_QUESTION = 500;
const WHY: Record<AbstainReason, ReasonCode> = {
  question_too_vague: 'QUESTION_INVALID', insufficient_authorized_evidence: 'NO_VISIBLE_EVIDENCE', weak_evidence: 'WEAK_EVIDENCE', conflicting_evidence: 'CONFLICTING_EVIDENCE', outdated_evidence: 'OUTDATED_EVIDENCE',
  unapproved_evidence: 'OUTDATED_EVIDENCE', needs_live_observation: 'NEEDS_LIVE_OBSERVATION', revocation_state_unavailable: 'REVOCATIONS_UNAVAILABLE', evidence_withdrawn: 'EVIDENCE_WITHDRAWN',
};
type Cited = Pick<Citation, 'chunkId' | 'sourceId' | 'revision' | 'locator'>;
type Body = Pick<QuestionAnswer, 'status' | 'form' | 'reasons' | 'claims' | 'conflicts' | 'leads' | 'unresolved' | 'limitations' | 'confidence' | 'observedAt' | 'snapshot' | 'permissions'>;
/** `chunks` are the passages that must still be readable when the answer leaves. */
type Draft = { body: Body; chunks: string[] };

const EMPTY: Body = { status: 'abstained', form: null, reasons: [], claims: [], conflicts: [], leads: [], unresolved: [], limitations: [], confidence: { basis: 'none', value: null }, observedAt: null, snapshot: null, permissions: null };

export type AskOptions = { clock: Clock; /** For tests: runs after the answer is made and before it is checked again. */ beforeRelease?: () => void };

/** The question can choose what is looked up. It can never choose the reader, the project, the commit or the rights. */
export async function askStudio(asked: string, config: AskConfig, o: AskOptions): Promise<QuestionAnswer> {
  const question = asked.replace(/\s+/g, ' ').trim();
  const finish = (body: Body): QuestionAnswer => seal({ schemaVersion: ANSWER_VERSION, question: valid ? question : '', project: config.project, repository: config.repository, commit: config.commit, checkedAt: nowUtc(o.clock), ...body });
  const refuse = (reason: ReasonCode, over: Partial<Body> = {}): QuestionAnswer => finish({ ...EMPTY, ...over, reasons: [reason] });
  const valid = question.length > 0 && question.length <= MAX_QUESTION && !/[\u0000-\u001f\u007f]/.test(question);
  if (!valid) return refuse('QUESTION_INVALID');
  if (!config.enabled) return refuse('SERVICE_DISABLED');
  let host: Host | null = null;
  try {
    host = new Host(config, o.clock);
    const f = host.filter(), info = host.graph.info(), whole = host.seesWholeCommit(f);
    const known: Partial<Body> = { snapshot: { manifestDigest: info.manifestDigest, graphDigest: info.digest, indexerVersion: info.indexerVersion }, permissions: { lanes: [...f.reader.lanes].sort(), seesWholeCommit: whole } };
    let draft: Draft;
    try { draft = await answer(host, question, f, whole); } catch (error) { if (error instanceof Abstain) return refuse(error.reason, known); throw error; }
    o.beforeRelease?.();
    const late = recheck(host, draft);
    return late ? refuse(late, known) : finish({ ...draft.body, ...known });
  } catch (error) {
    if (error instanceof Abstain) return refuse(error.reason);
    // The Git folder lacks a file that the graph knows. Its message would name the path.
    if (/^(?:BLOB|GIT|WORKFLOW_SOURCE)_/.test(String((error as { code?: unknown }).code))) return refuse('SNAPSHOT_MISSING');
    throw error;
  } finally { host?.close(); }
}

async function answer(host: Host, question: string, f: Filter, whole: boolean): Promise<Draft> {
  const text = question.replace(/[?.!]+$/, '');
  for (const form of FORMS) {
    const match = form.pattern.exec(text);
    if (match) return fromForm(host, form.id, await form.run(host, match.slice(1)), f, whole);
  }
  const structural = await graphForm(host, text);
  return structural ? fromForm(host, structural.form, structural.found, f, whole) : passages(host, question, whole);
}

/** Every file that a text names, so that a sentence about a visible place cannot name a hidden one. */
const named = (host: Host, text: string): string[] => (text.match(/[\w@.()[\]-]+(?:\/[\w@.()[\]-]+)*/g) ?? []).flatMap((t) => { const p = t.replace(/^[([]+|[)\].]+$/g, ''); return [t, p].filter((x) => host.entry(x)); });

/** Exported for its test only. */
export function fromForm(host: Host, form: string, r: Found, f: Filter, whole: boolean): Draft {
  const seen = new Map<string, boolean>();
  const may = (path: string): boolean => { let v = seen.get(path); if (v === undefined) seen.set(path, v = host.visible(path, f)); return v; };
  /** The place must exist in this very file at this commit. Otherwise the graph and the source do not belong together. */
  const resolves = (p: Place): boolean => {
    if (p.kind !== 'source') return true;
    if (p.commit !== host.config.commit || host.entry(p.path)?.blob !== p.blob || p.startLine < 1 || p.endLine < p.startLine) throw new Abstain('SNAPSHOT_MISMATCH');
    return may(p.path);
  };
  const claims = r.claims.filter((c) => c.places.length > 0 && c.places.every(resolves) && named(host, c.text).every(may));
  const unresolved = r.unresolved.filter((u) => named(host, u.what).every(may));
  const observed = r.observedAt !== null;
  const reasons = new Set<ReasonCode>(r.reasons);
  if (unresolved.length) reasons.add('UNRESOLVED_RELATIONSHIPS');
  if (!whole && !observed) reasons.add('READER_LIMITED');
  if (!claims.length) reasons.add(!whole ? 'NO_VISIBLE_EVIDENCE' : 'NOTHING_FOUND');
  const ambiguous = reasons.has('AMBIGUOUS');
  return { chunks: [], body: {
    ...EMPTY, form, status: !claims.length || ambiguous ? 'abstained' : reasons.size ? 'partial' : 'answered', reasons: [...reasons].sort(),
    // Two meanings are a choice for the person who asks.
    claims: ambiguous ? [] : claims, leads: ambiguous ? claims.flatMap((c) => c.places) : [], unresolved, limitations: r.limitations,
    confidence: { basis: !claims.length ? 'none' : observed ? 'observation' : 'source-rule', value: null }, observedAt: r.observedAt,
  } };
}

async function passages(host: Host, question: string, whole: boolean): Promise<Draft> {
  const { reader, liveMaxAgeMs } = host.filter();
  const a: Answer = await askPassages(question, { store: host.store, reader, commit: host.config.commit, now: () => nowUtc(host.clock), ledger: () => host.filter().ledger, graph: host.graph, liveMaxAgeMs: liveMaxAgeMs!, useCache: false });
  const chunks: string[] = [];
  let observedAt: string | null = null;
  const at = (c: Cited): Place => {
    chunks.push(c.chunkId);
    const hit = host.store.recheck(c.chunkId, host.filter());
    if (!hit) throw new Abstain('EVIDENCE_WITHDRAWN');
    if (hit.lane === 'code' && host.entry(c.sourceId)?.contentSha256 !== hit.fileDigest) throw new Abstain('SNAPSHOT_MISMATCH');
    if (hit.lane === 'live') { if (observedAt === null || hit.observedAt > observedAt) observedAt = hit.observedAt; return { kind: 'observation', id: c.sourceId, observedAt: hit.observedAt, source: hit.lane, digest: hit.digest }; }
    return { kind: 'passage', source: c.sourceId, revision: c.revision, locator: describeLocator(c.locator), digest: hit.digest };
  };
  const claims = a.claims.map((c): Claim => ({ text: c.text, kind: 'quote', evidenceState: 'observed', places: c.citations.map(at) }));
  const conflicts = a.conflicts.map((c) => ({ a: at(c.a), b: at(c.b) })), leads = a.leads.map(at);
  const reasons = [...(a.reason ? [WHY[a.reason]] : []), ...(claims.length && conflicts.length ? ['CONFLICTING_EVIDENCE' as const] : []), ...(claims.length && !whole ? ['READER_LIMITED' as const] : [])];
  return { chunks, body: {
    ...EMPTY, form: 'passages', status: !claims.length ? 'abstained' : reasons.length ? 'partial' : 'answered', reasons, claims, conflicts, leads, observedAt,
    limitations: [...a.notes.map((n) => n.replaceAll('_', ' ')), ...(claims.length ? ['These are quotes. A document can be older than the code.'] : [])],
    confidence: a.certainty === null ? EMPTY.confidence : { basis: 'calibrated-search', value: a.certainty },
  } };
}

/** The last gate: rights, withdrawals and the snapshot are read again, and any change stops the whole answer. */
function recheck(host: Host, { body, chunks }: Draft): ReasonCode | null {
  let f: Filter;
  try { f = host.filter(); } catch (error) { if (error instanceof Abstain) return error.reason; throw error; }
  if (!host.unchanged()) return 'SNAPSHOT_CHANGED';
  const paths = new Set([...body.claims, ...body.conflicts.map((c) => ({ places: [c.a, c.b] })), { places: body.leads }].flatMap((c) => c.places).flatMap((p) => (p.kind === 'source' ? [p.path] : [])));
  for (const c of [...body.claims.map((x) => x.text), ...body.unresolved.map((x) => x.what)]) if (body.form !== 'passages') for (const p of named(host, c)) paths.add(p);
  try {
    if (![...paths].every((p) => host.visible(p, f)) || !chunks.every((id) => host.store.recheck(id, f))) return 'EVIDENCE_WITHDRAWN';
  } catch { return 'REVOCATIONS_UNAVAILABLE'; }
  return null;
}
