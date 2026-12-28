/**
 * Situations that a person can judge without seeing what the machine would do (#40). This file holds no answers.
 *
 *   node packages/cloudflare-connector/testing/automation-packets.ts export > packets.json      the authored set
 *   node packages/cloudflare-connector/testing/automation-packets.ts sheet packets.json > sheet.json   an empty answer sheet
 *   node packages/cloudflare-connector/testing/automation-packets.ts grade packets.json sheet.json
 *
 * The authored set only shows how this works: its classes are public in `scenarios.ts`. A set that counts comes from
 * somebody else, stays outside Git until it was graded, and has real evidence.
 */
import { readFileSync } from 'node:fs';
import { argv } from 'node:process';
import { AxalError, digestOf, ManualClock, parseUtc } from '#shared';
import { ACTIONS, GATES, propose, type ActionId } from '../automation/index.ts';
import type { Observation, ReleaseHistory } from '../observations/index.ts';
import { look, NOW, SCENARIOS } from './scenarios.ts';

export const PACKETS = 'axal.cloudflare.automation-packets/1';
export type Provenance = 'authored-synthetic' | 'independent-synthetic' | 'real';
export type Packet = { id: string; now: string; observations: Observation[]; releases: Record<string, ReleaseHistory> };
/** `author` is a role. A real set needs the approval of the owner of the data before it is made. */
export type PacketSet = { schemaVersion: typeof PACKETS; provenance: Provenance; author: string; question: string; choices: string[]; packets: Packet[]; digest: string };
/** `none` means that nothing is wrong. A packet with two problems gets two actions. */
export type Choice = ActionId | 'none';
export type Sheet = { set: string; person: string | null; isAPerson: boolean | null; wroteRulesOrPackets: boolean | null; sawTheMachine: boolean | null; answers: { packet: string; actions: Choice[] | null }[] };

const CHOICES = [...Object.keys(ACTIONS), 'none'];
const QUESTION = 'What is the next step for each incident that you see? Name one action for each incident, or none.';
export function makeSet(provenance: Provenance, author: string, packets: readonly Packet[]): PacketSet {
  if (new Set(packets.map((p) => p.id)).size !== packets.length || packets.length === 0) throw new AxalError('PACKETS_INVALID', 'each packet needs its own id');
  const body = { schemaVersion: PACKETS as typeof PACKETS, provenance, author, question: QUESTION, choices: CHOICES, packets: [...packets].sort((a, b) => (a.id < b.id ? -1 : 1)) }; return { ...body, digest: digestOf(body) };
}
/** The id comes from the content and the order from the id, so neither says anything about the class. */
export const authoredSet = (): PacketSet => makeSet('authored-synthetic', 'author of the rules', SCENARIOS.map((s) => { const body = { now: new Date(NOW).toISOString(), observations: s.observations, releases: s.releases ?? {} }; return { id: `case-${digestOf(body).slice(7, 19)}`, ...body }; }).filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i));
export const emptySheet = (set: PacketSet): Sheet => ({ set: set.digest, person: null, isAPerson: null, wroteRulesOrPackets: null, sawTheMachine: null, answers: set.packets.map((p) => ({ packet: p.id, actions: null })) });

/** What the rules would propose. The version to go back to is a stand-in, because a packet never names it. */
function machine(p: Packet): Choice[] {
  const now = parseUtc(p.now); const { incidents } = look(p, now); const clock = new ManualClock(now);
  return incidents.length === 0 ? ['none'] : incidents.map((i) => propose(i, { clock, diagnosis: null, previousArtifact: `sha256:${'0'.repeat(64)}` }).action).sort();
}
export type PacketGrade = {
  schemaVersion: 'axal.cloudflare.automation-grade/1'; set: string; provenance: Provenance; answered: number; open: number; agreed: number;
  perAction: { action: Choice; byPerson: number; byMachine: number; both: number; /** What the gate asks for. */ needed: number }[];
  /** Packets where the two differ. Somebody looks at each one. The answer of the person stays as it is. */ differences: { packet: string; person: Choice[]; machine: Choice[] }[];
  /** Always filled: a grade is evidence for a review and unlocks nothing. */ notCountedBecause: string[]; mayRun: false; digest: string;
};
export function gradeSheet(set: PacketSet, sheet: Sheet): PacketGrade {
  const { digest, ...body } = set; if (digestOf(body) !== digest || set.schemaVersion !== PACKETS) throw new AxalError('PACKETS_INVALID', 'the set does not match its digest');
  if (sheet.set !== digest) throw new AxalError('OTHER_SET', 'the answers belong to another set'); const ids = new Set(set.packets.map((p) => p.id));
  if (sheet.answers.some((a) => !ids.has(a.packet)) || new Set(sheet.answers.map((a) => a.packet)).size !== sheet.answers.length) throw new AxalError('ANSWERS_INVALID', 'an answer names no packet of this set, or one packet twice');
  for (const a of sheet.answers) if (a.actions && (a.actions.length === 0 || a.actions.some((x) => !CHOICES.includes(x)) || (a.actions.includes('none') && a.actions.length > 1))) throw new AxalError('ANSWERS_INVALID', 'an answer is one of the choices, and `none` stands alone');
  const rows = set.packets.flatMap((p) => { const person = sheet.answers.find((a) => a.packet === p.id)?.actions; return person ? [{ packet: p.id, person: [...person].sort(), machine: machine(p) }] : []; });
  const count = (list: readonly Choice[], action: Choice): number => list.filter((x) => x === action).length; const same = (r: (typeof rows)[number]): boolean => r.person.join() === r.machine.join();
  const notCountedBecause = [
    ...(set.provenance === 'authored-synthetic' ? ['AUTHORED_SYNTHETIC', 'CLASSES_ARE_PUBLIC'] : []), ...(set.provenance !== 'real' ? ['NOT_REAL_EVIDENCE'] : []), ...(sheet.isAPerson === true && sheet.person ? [] : ['NOT_CONFIRMED_AS_A_PERSON']),
    ...(sheet.wroteRulesOrPackets === false ? [] : ['NOT_INDEPENDENT_OR_UNKNOWN']), ...(sheet.sawTheMachine === false ? [] : ['SAW_THE_MACHINE_OR_UNKNOWN']), ...(rows.length === set.packets.length ? [] : ['NOT_ALL_ANSWERED']), 'THE_OWNER_ENTERS_REAL_DECISIONS_IN_THE_SHADOW_LEDGER',
  ];
  const out = {
    schemaVersion: 'axal.cloudflare.automation-grade/1' as const, set: digest, provenance: set.provenance, answered: rows.length, open: set.packets.length - rows.length, agreed: rows.filter(same).length,
    perAction: (CHOICES as Choice[]).map((action) => ({ action, byPerson: rows.reduce((n, r) => n + count(r.person, action), 0), byMachine: rows.reduce((n, r) => n + count(r.machine, action), 0), both: rows.reduce((n, r) => n + Math.min(count(r.person, action), count(r.machine, action)), 0), needed: action === 'none' ? 0 : GATES.shadowDecisions })),
    differences: rows.filter((r) => !same(r)), notCountedBecause, mayRun: false as const,
  };
  return { ...out, digest: digestOf(out) };
}
export function main(args: readonly string[], read: (path: string) => string = (p) => readFileSync(p, 'utf8')): { code: 0 | 2; text: string } {
  const json = (v: unknown): { code: 0; text: string } => ({ code: 0, text: JSON.stringify(v, null, 1) }); const [step, set, sheet] = args;
  try {
    if (step === 'export') return json(authoredSet()); if (step === 'sheet' && set) return json(emptySheet(JSON.parse(read(set)) as PacketSet));
    if (step === 'grade' && set && sheet) return json(gradeSheet(JSON.parse(read(set)) as PacketSet, JSON.parse(read(sheet)) as Sheet));
  } catch (error) { return { code: 2, text: error instanceof AxalError ? `${error.code}: ${error.message}` : 'a file cannot be read' }; }
  return { code: 2, text: 'usage: automation-packets.ts export | sheet <packets> | grade <packets> <sheet>' };
}
if (import.meta.main) { const { code, text } = main(argv.slice(2)); console.log(text); process.exitCode = code; }
