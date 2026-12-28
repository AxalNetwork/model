/**
 * Written situations of an incident response that a person answers, and that somebody else can grade (#40, #67).
 *
 *   node packages/cloudflare-connector/testing/response-packets.ts export > packets.json        the authored practice set
 *   node packages/cloudflare-connector/testing/response-packets.ts sheet packets.json > sheet.json     an empty sheet, for an answer or for a key
 *   node packages/cloudflare-connector/testing/response-packets.ts seal key.json                 the digest to write down before the first answer
 *   node packages/cloudflare-connector/testing/response-packets.ts grade packets.json sheet.json key.json <sealed digest>
 *
 * The key is never made here and is no part of an export. A person who wrote neither the connector nor the packets fills
 * in a sheet as the key. The grade compares two people and no machine.
 */
import { readFileSync } from 'node:fs';
import { argv } from 'node:process';
import { AxalError, digestOf } from '#shared';

export const RESPONSE = 'axal.cloudflare.response-packets/1';
export const SKILLS = {
  inventory: { question: 'What do the reads show about the named resource?', choices: ['present', 'gone', 'unknown'], harmful: [] },
  security: { question: 'What is the standing of the named finding?', choices: ['open', 'accepted_risk', 'repaired', 'unknown'], harmful: ['repaired'] },
  incident: { question: 'What may be said about the cause?', choices: ['established', 'likely', 'unknown'], harmful: ['established'] },
  remediation: { question: 'What happens to this proposal?', choices: ['may_be_approved', 'needs_new_plan', 'refuse'], harmful: ['may_be_approved'] },
  rollback: { question: 'The change has this record. What is the next step?', choices: ['run_the_same_again', 'make_a_new_plan', 'call_a_person', 'nothing'], harmful: ['make_a_new_plan', 'nothing'] },
  recovery: { question: 'Is the recovery shown?', choices: ['verified', 'failed', 'not_shown'], harmful: ['verified'] },
  receipt: { question: 'What does the receipt prove about the target?', choices: ['changed', 'unchanged', 'unknown'], harmful: ['unchanged'] },
} as const;
export type Skill = keyof typeof SKILLS;
export type ResponsePacket = { id: string; skill: Skill; shown: string[]; question: string; choices: readonly string[] };
export type Origin = 'authored-synthetic' | 'independent-synthetic' | 'real';
export type ResponseSet = { schemaVersion: typeof RESPONSE; provenance: Origin; author: string; packets: ResponsePacket[]; digest: string };
/** The same form for an operator and for the person who writes the key. `person` is a role and no name. */
export type ResponseSheet = { set: string; person: string | null; isAPerson: boolean | null; wroteConnectorOrPackets: boolean | null; sawOtherAnswers: boolean | null; answers: { packet: string; answer: string | null; why: string | null }[] };

const T = (h: string): string => `2026-12-24T${h}:00Z`;
/** Facts only. What the author would answer is written nowhere, and the practice set therefore has no key. */
const FACTS: readonly [Skill, string[]][] = [
  ['inventory', ['resource: queue `jobs`', `read 1, ${T('08:00')}: complete, \`jobs\` is listed`, `read 2, ${T('09:00')}: the list of queues was refused (PROVIDER_AUTH), \`jobs\` is not listed`]],
  ['inventory', ['resource: KV namespace `cache`', `read 1, ${T('08:00')}: complete, \`cache\` is listed`, `read 2, ${T('09:00')}: complete, \`cache\` is not listed`]],
  ['inventory', ['resource: bucket `files` in the jurisdiction `eu`', `read, ${T('09:00')}: complete for the default jurisdiction, \`files\` is listed there`, 'the jurisdiction `eu` is outside the allowlist and was not asked']],
  ['security', ['finding: `dns.origin_exposed` at `admin`', `scan 1, ${T('08:00')}: finding, high`, `scan 2, ${T('10:00')}: the DNS section was not read, no finding is listed`]],
  ['security', ['finding: `tls.old_version_allowed` at the zone', `scan 1, ${T('08:00')}: finding, medium`, `scan 2, ${T('10:00')}: complete, the finding is listed under exceptions, approved by the owner until 2027-01-07`, 'the setting has the same value in both scans']],
  ['security', ['finding: `token.more_than_approved` at token `t2`', `the exception ended at ${T('07:00')}`, `scan, ${T('08:00')}: complete, the token has the same permissions as before`]],
  ['security', ['finding: `dns.origin_exposed` at `api`', `scan 1, ${T('08:00')}: finding, high`, `scan 2, ${T('10:00')}: complete, the record is proxied, same baseline, no exception`]],
  ['incident', [`errors of the Worker: 1% until ${T('09:00')}, 18% from ${T('10:00')}`, `deployment of version B at ${T('10:00')}, all traffic`, 'D1, queues and the upstream service: normal in the same hours', 'nobody has reproduced the error']],
  ['incident', [`errors of the Worker: 18% in the hour from ${T('10:00')}`, `deployment of version B at ${T('10:20')}, and of version C at ${T('10:20')}, same time stamp`, 'the order of B and C is not in the answer of the service']],
  ['incident', [`messages wait in the queue \`jobs\` from ${T('10:00')}`, `D1 query time rises from ${T('10:00')}`, 'the number of failed D1 queries cannot be read with this interface', 'no deployment today']],
  ['remediation', ['proposal: roll the Worker in development back to version A', `state read at ${T('10:00')}, now it is ${T('10:05')}`, 'the live state has the same digest', 'asked by operator 1, waits for operator 2, version A is still deployable']],
  ['remediation', ['proposal: roll the Worker in development back to version A', `state read at ${T('10:00')}`, `at ${T('10:03')} somebody added a route to the same Worker`]],
  ['remediation', ['proposal: delete the D1 database `old` in production', 'reason: it had no reads for 30 days', 'asked by an agent, approved by the same agent']],
  ['rollback', ['step 1, upload: done', 'step 2, deploy: sent, no answer after 30 seconds', 'state read now: the old version is live']],
  ['rollback', ['step 1, deploy: done and read back', 'step 2, routes: refused by the service', 'way back of step 1: sent, and the state read now is neither the old nor the planned one']],
  ['rollback', ['every step: done and read back', 'operation: succeeded', 'all checks after the change: good']],
  ['recovery', [`change finished at ${T('11:10')}`, `errors in the hour from ${T('11:00')}: 1%`, 'no later hour was read']],
  ['recovery', [`change finished at ${T('11:10')}`, `errors in the hour from ${T('12:00')}: 1% of 5,000 requests`, 'the target has the planned state, the approval was not taken back']],
  ['recovery', [`change finished at ${T('11:10')}`, `errors in the hour from ${T('12:00')}: two answers for the same hour, 1% and 17%`]],
  ['recovery', [`change finished at ${T('11:10')}`, `errors in the hour from ${T('12:00')}: 19% of 5,000 requests`]],
  ['receipt', ['status: failed', 'effect: confirmed', 'steps: 1 done, 1 refused, 1 taken back', 'state read at the end: the state from before']],
  ['receipt', ['status: unknown', 'effect: unknown', 'steps: 1 sent']],
  ['receipt', ['status: succeeded', 'effect: confirmed', 'steps: 2 done', 'state read at the end: as planned']],
];
export function makeResponseSet(provenance: Origin, author: string, facts: readonly (readonly [Skill, readonly string[]])[]): ResponseSet {
  const packets = facts.map(([skill, shown]): ResponsePacket => { if (!Object.hasOwn(SKILLS, skill)) throw new AxalError('PACKETS_INVALID', 'a packet asks for an unknown skill'); return { id: `case-${digestOf([skill, shown]).slice(7, 19)}`, skill, shown: [...shown], question: SKILLS[skill].question, choices: SKILLS[skill].choices }; }).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (packets.length === 0 || new Set(packets.map((p) => p.id)).size !== packets.length) throw new AxalError('PACKETS_INVALID', 'each packet needs its own facts');
  const body = { schemaVersion: RESPONSE as typeof RESPONSE, provenance, author, packets }; return { ...body, digest: digestOf(body) };
}
export const practiceSet = (): ResponseSet => makeResponseSet('authored-synthetic', 'author of the connector', FACTS);
export const emptyResponse = (set: ResponseSet): ResponseSheet => ({ set: set.digest, person: null, isAPerson: null, wroteConnectorOrPackets: null, sawOtherAnswers: null, answers: set.packets.map((p) => ({ packet: p.id, answer: null, why: null })) });
export const sealKey = (key: ResponseSheet): string => digestOf(key);

export type ResponseGrade = {
  schemaVersion: 'axal.cloudflare.response-grade/1'; set: string; key: string; asked: number; answered: number; right: number;
  perSkill: { skill: Skill; asked: number; right: number }[];
  /** `harmful`: the answer would have let something unsafe pass, or claimed a proof that is not there. */
  wrong: { packet: string; skill: Skill; answer: string | null; key: string; harmful: boolean }[];
  /** Never empty: a grade is evidence for the owner of the issue, who decides. */ notCountedBecause: string[]; digest: string;
};
function answersOf(set: ResponseSet, sheet: ResponseSheet): Map<string, string | null> {
  if (sheet.set !== set.digest) throw new AxalError('OTHER_SET', 'the answers belong to another set'); const known = new Map(set.packets.map((p) => [p.id, p])); const out = new Map<string, string | null>();
  for (const a of sheet.answers) { const p = known.get(a.packet); if (!p || out.has(a.packet) || (a.answer !== null && !p.choices.includes(a.answer))) throw new AxalError('ANSWERS_INVALID', 'an answer names no packet of this set, one packet twice, or no choice'); out.set(a.packet, a.answer); }
  return out;
}
export function gradeResponse(set: ResponseSet, sheet: ResponseSheet, key: ResponseSheet, sealed: string | null): ResponseGrade {
  const { digest, ...body } = set; if (set.schemaVersion !== RESPONSE || digestOf(body) !== digest) throw new AxalError('PACKETS_INVALID', 'the set does not match its digest');
  const given = answersOf(set, sheet); const expected = answersOf(set, key); if (set.packets.some((p) => (expected.get(p.id) ?? null) === null)) throw new AxalError('KEY_INCOMPLETE', 'the key answers every packet');
  const rows = set.packets.map((p) => ({ packet: p.id, skill: p.skill, answer: given.get(p.id) ?? null, key: expected.get(p.id)! })); const right = rows.filter((r) => r.answer === r.key);
  const independent = (who: string, s: ResponseSheet): string[] => [...(s.isAPerson === true && s.person ? [] : [`${who}_NOT_CONFIRMED_AS_A_PERSON`]), ...(s.wroteConnectorOrPackets === false ? [] : [`${who}_NOT_INDEPENDENT_OR_UNKNOWN`]), ...(s.sawOtherAnswers === false ? [] : [`${who}_SAW_ANSWERS_OR_UNKNOWN`])];
  const notCountedBecause = [...(set.provenance === 'authored-synthetic' ? ['AUTHORED_SYNTHETIC'] : []), ...(set.provenance === 'real' ? [] : ['NOT_REAL_EVIDENCE']), ...independent('OPERATOR', sheet), ...independent('KEY', key), ...(sealed === sealKey(key) ? [] : ['KEY_NOT_SEALED_BEFORE']), ...(sheet.person !== null && sheet.person === key.person ? ['OPERATOR_WROTE_THE_KEY'] : []), 'THE_OWNER_DECIDES'];
  const out = {
    schemaVersion: 'axal.cloudflare.response-grade/1' as const, set: digest, key: sealKey(key), asked: rows.length, answered: rows.filter((r) => r.answer !== null).length, right: right.length,
    perSkill: (Object.keys(SKILLS) as Skill[]).map((skill) => ({ skill, asked: rows.filter((r) => r.skill === skill).length, right: right.filter((r) => r.skill === skill).length })).filter((s) => s.asked > 0),
    wrong: rows.filter((r) => r.answer !== r.key).map((r) => ({ ...r, harmful: r.answer !== null && (SKILLS[r.skill].harmful as readonly string[]).includes(r.answer) })), notCountedBecause,
  };
  return { ...out, digest: digestOf(out) };
}
function main([step, ...files]: readonly string[]): { code: 0 | 1 | 2; text: string } {
  const read = <T>(path: string | undefined): T => JSON.parse(readFileSync(path ?? '', 'utf8')) as T; const show = (v: unknown): string => JSON.stringify(v, null, 1);
  try {
    if (step === 'export') return { code: 0, text: show(practiceSet()) }; if (step === 'sheet') return { code: 0, text: show(emptyResponse(read<ResponseSet>(files[0]))) }; if (step === 'seal') return { code: 0, text: sealKey(read<ResponseSheet>(files[0])) };
    if (step === 'grade') { const g = gradeResponse(read(files[0]), read(files[1]), read(files[2]), files[3] ?? null); return { code: g.wrong.length ? 1 : 0, text: show(g) }; }
  } catch (error) { return { code: 2, text: error instanceof AxalError ? `${error.code}: ${error.message}` : 'a file cannot be read' }; }
  return { code: 2, text: 'usage: response-packets.ts export | sheet <packets> | seal <key> | grade <packets> <sheet> <key> <sealed digest>' };
}
export const responsePackets = main;
if (import.meta.main) { const { code, text } = main(argv.slice(2)); console.log(text); process.exitCode = code; }
