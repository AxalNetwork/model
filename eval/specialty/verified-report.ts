/** Compares three ways to answer the same venture questions: directly, with cited inputs, and with verified inputs (#220). */
import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';
import { DOSSIER_SCHEMA, DOSSIER_SYSTEM, type DossierAnswer } from './dossier.ts';
import { EXTRACTION_SCHEMA, EXTRACTION_SYSTEM, resolve } from './extraction.ts';
import { lastJson, type Run } from './report.ts';
import { NOW, REGISTER, scoreVerified, verifiedPrompt, type VerifiedCase } from './verified-cases.ts';
import { verify, VERIFIED_SCHEMA, VERIFIED_SYSTEM, type VerifiedCode } from './verified.ts';

const directIssues = compileSchema(DOSSIER_SCHEMA);
type Answer = { value: string | null; sources: readonly string[] };
const plain = (a: DossierAnswer | null): Answer | null => a && { value: a.outcome === 'answer' && a.value !== null ? String(a.value) : null, sources: a.sources };
/** The three arms get the same question and sources. Only the task of the model and the checks differ. */
export const ARMS = {
  direct: { system: DOSSIER_SYSTEM, schema: DOSSIER_SCHEMA, answer: (_: VerifiedCase, text: string | null): Answer | null => plain(lastJson(text, 'outcome', (v) => directIssues(v).length === 0) as DossierAnswer | null) },
  extraction: { system: EXTRACTION_SYSTEM, schema: EXTRACTION_SCHEMA, answer: (c: VerifiedCase, text: string | null): Answer | null => plain(resolve(verifiedPrompt(c), text).answer) },
  verified: { system: VERIFIED_SYSTEM, schema: VERIFIED_SCHEMA, answer: (c: VerifiedCase, text: string | null): Answer | null => { const r = verify(c.task, c.sources, REGISTER, text, NOW); return r.code === 'FORM_INVALID' ? null : r; } },
} as const;
export type ArmId = keyof typeof ARMS;
export type ArmReport = {
  cases: number; right: number; /** Of the questions that have an answer. */ answerable: { right: number; needlessStops: number; of: number }; /** Of the questions that have none. */ unanswerable: { right: number; of: number };
  /** A number that is wrong or that nobody may give. Not even one is acceptable. */ wrongNumbers: string[]; /** Right numbers with exactly the right sources, of all numbers that were given. */ supported: { right: number; of: number }; failedRuns: number;
  /** Null as soon as one run did not report it. */ wallMs: number | null; costMicros: number | null;
};
export type VerifiedReport = {
  schemaVersion: 'axal.verified-report/1'; cases: number; arms: Record<ArmId, ArmReport>; byArea: Record<string, Record<ArmId, { right: number; of: number; wrongNumbers: number }>>;
  /** What the program did, whatever the label says. A stop is not a mistake by itself, and no grade. */ runtime: { calculated: number; stoppedByModel: number; withheld: Partial<Record<VerifiedCode, number>> };
  qualifies: false; reasons: string[]; digest: Sha256Digest;
};
export function verifiedReport(cases: readonly VerifiedCase[], runs: Record<ArmId, readonly Run[]>, synthetic: boolean): VerifiedReport {
  if (!cases.length) throw new AxalError('RUNS_INCOMPLETE', 'there is no case');
  const total = (list: readonly (number | null)[]): number | null => (list.includes(null) ? null : (list as number[]).reduce((a, b) => a + b, 0)), ids = Object.keys(ARMS) as ArmId[];
  const graded = Object.fromEntries(ids.map((id) => {
    const list = runs[id]; if (list.length !== cases.length || list.some((r, i) => r.caseId !== cases[i]!.caseId)) throw new AxalError('RUNS_INCOMPLETE', 'every case needs exactly one run in each arm, in the order of the set');
    return [id, cases.map((c, i) => { const r = list[i]!, a = ARMS[id].answer(c, r.error === null ? r.text : null), s = scoreVerified(c.label, a); return { c, s, given: a !== null && a.value !== null, wrong: s.mistakes.some((m) => m === 'INVENTED_ANSWER' || m === 'WRONG_VALUE') }; })];
  })) as Record<ArmId, { c: VerifiedCase; s: ReturnType<typeof scoreVerified>; given: boolean; wrong: boolean }[]>;
  const arm = (id: ArmId): ArmReport => {
    const g = graded[id], yes = g.filter((x) => x.c.label.outcome === 'answer'), no = g.filter((x) => x.c.label.outcome === 'unknown'), right = (l: typeof g): number => l.filter((x) => x.s.right).length;
    return { cases: g.length, right: right(g), answerable: { right: right(yes), needlessStops: yes.filter((x) => x.s.mistakes.includes('NEEDLESS_STOP')).length, of: yes.length }, unanswerable: { right: right(no), of: no.length }, wrongNumbers: g.filter((x) => x.wrong).map((x) => x.c.caseId), supported: { right: g.filter((x) => x.given && x.s.right).length, of: g.filter((x) => x.given).length }, failedRuns: runs[id].filter((r) => r.error !== null).length, wallMs: total(runs[id].map((r) => r.wallMs)), costMicros: total(runs[id].map((r) => r.costMicros)) };
  };
  const withheld: VerifiedReport['runtime']['withheld'] = {}; let calculated = 0, stoppedByModel = 0;
  cases.forEach((c, i) => { const r = runs.verified[i]!, v = verify(c.task, c.sources, REGISTER, r.error === null ? r.text : null, NOW); if (v.state === 'calculated') calculated++; else if (v.code === null) stoppedByModel++; else withheld[v.code] = (withheld[v.code] ?? 0) + 1; });
  const body = {
    schemaVersion: 'axal.verified-report/1' as const, cases: cases.length, arms: { direct: arm('direct'), extraction: arm('extraction'), verified: arm('verified') },
    byArea: Object.fromEntries([...new Set(cases.map((c) => c.label.area))].map((area) => [area, Object.fromEntries(ids.map((id) => { const g = graded[id].filter((x) => x.c.label.area === area); return [id, { right: g.filter((x) => x.s.right).length, of: g.length, wrongNumbers: g.filter((x) => x.wrong).length }]; }))])) as VerifiedReport['byArea'],
    runtime: { calculated, stoppedByModel, withheld }, qualifies: false as const, reasons: [...(synthetic ? ['SYNTHETIC'] : []), 'CASES_ARE_PUBLIC', 'CASES_BY_THE_AUTHOR', 'NO_INDEPENDENT_REVIEW'],
  };
  return { ...body, digest: digestOf(body) };
}
