/**
 * Looks at two finished rehearsals and says what is missing for #67. It never says that the issue is done:
 * a script cannot know who sat at the keyboard, so the owner of the issue decides.
 */
import { digestOf, parseUtc, scanValue } from '#shared';
import { receiptFor, type Journal } from './kit.ts';

/** What the witness fills in for one operator. `null` means that nobody answered yet. */
export type Statement = {
  operator: 'A' | 'B' | null; /** The full commit that both used. */ commit: string | null;
  isAPerson: boolean | null; wroteNothingOfTheConnector: boolean | null; hadNotSeenTheAnswers: boolean | null; helpGiven: boolean | null;
  startedFromACleanClone: boolean | null; offline: boolean | null;
  client: 'claude-code' | 'codex' | 'stdio_client' | null; /** From the first command to the first answer of the demonstration. */ secondsToFirstAnswer: number | null;
  /** Each step that was not clear, with the issue or the change that deals with it. */ unclear: { step: string; dealtWithBy: string | null }[] | null;
  /** A role, such as "witness 1". No names and no addresses. */ witness: string | null;
};
export const EMPTY: Statement = { operator: null, commit: null, isAPerson: null, wroteNothingOfTheConnector: null, hadNotSeenTheAnswers: null, helpGiven: null, startedFromACleanClone: null, offline: null, client: null, secondsToFirstAnswer: null, unclear: null, witness: null };
export type Side = { journal: Journal; statement: Statement };
export type PairReport = {
  schemaVersion: 'axal.cloudflare.rehearsal-pair/1'; verdict: 'incomplete' | 'ready_for_the_owner'; missing: string[];
  operators: { operator: string; client: string | null; secondsToFirstAnswer: number | null; exercises: Record<string, number | null>; resultDigest: string }[];
  /** Never empty. */ stillNeeded: readonly ['THE_OWNER_CONFIRMS_TWO_DIFFERENT_PEOPLE']; digest: string;
};

async function look(name: 'A' | 'B', { journal, statement: s }: Side): Promise<{ missing: string[]; line: PairReport['operators'][number] }> {
  const r = await receiptFor(journal); const missing: string[] = []; const need = (ok: boolean, code: string): void => { if (!ok) missing.push(`${name}:${code}`); };
  need(s.operator === name, 'OPERATOR_NOT_NAMED'); need(journal.operator === 'human' && s.isAPerson === true, 'NOT_CONFIRMED_AS_A_PERSON'); need(s.wroteNothingOfTheConnector === true, 'WROTE_PART_OF_IT_OR_UNKNOWN'); need(s.hadNotSeenTheAnswers === true, 'SAW_THE_ANSWERS_OR_UNKNOWN'); need(s.helpGiven === false, 'HELP_GIVEN_OR_UNKNOWN');
  need(typeof s.commit === 'string' && /^[0-9a-f]{40}$/.test(s.commit), 'COMMIT_MISSING'); need(s.startedFromACleanClone === true, 'NO_CLEAN_CLONE'); need(s.offline === true, 'NOT_OFFLINE'); need(s.client !== null, 'NO_CLIENT'); need(typeof s.secondsToFirstAnswer === 'number' && s.secondsToFirstAnswer > 0, 'NO_TIME_TO_FIRST_ANSWER');
  need(Array.isArray(s.unclear), 'UNCLEAR_STEPS_NOT_ASKED'); need((s.unclear ?? []).every((u) => typeof u.dealtWithBy === 'string' && u.dealtWithBy !== ''), 'UNCLEAR_STEP_WITHOUT_A_FIX'); need(typeof s.witness === 'string' && s.witness !== '', 'NO_WITNESS');
  for (const e of r.exercises) need(e.passed, `EXERCISE_NOT_PASSED:${e.exercise}`); need(scanValue(s).length === 0, 'STATEMENT_HOLDS_A_CREDENTIAL'); need(!/@|https?:\/\/(?!github\.com\/AxalNetwork\/model\/)/.test(JSON.stringify(s)), 'STATEMENT_HOLDS_AN_ADDRESS');
  return { missing, line: { operator: name, client: s.client, secondsToFirstAnswer: s.secondsToFirstAnswer, exercises: Object.fromEntries(r.exercises.map((e) => [e.exercise, e.secondsToFirstAnswer])), resultDigest: r.resultDigest } };
}
/** Works from the journals and not from receipts, because a receipt can be typed. */
export async function pair(a: Side, b: Side): Promise<PairReport> {
  const [x, y] = await Promise.all([look('A', a), look('B', b)]); const missing = [...x.missing, ...y.missing];
  if (a.statement.commit !== b.statement.commit) missing.push('DIFFERENT_COMMITS');
  // Two people never type at the same moments. Equal answers are fine, equal times are a copy.
  const times = (j: Journal): string => digestOf([parseUtc(j.startedAt), j.entries.map((e) => e.at)]); if (times(a.journal) === times(b.journal)) missing.push('THE_SAME_RUN_TWICE');
  const body = { schemaVersion: 'axal.cloudflare.rehearsal-pair/1' as const, verdict: missing.length ? 'incomplete' as const : 'ready_for_the_owner' as const, missing, operators: [x.line, y.line], stillNeeded: ['THE_OWNER_CONFIRMS_TWO_DIFFERENT_PEOPLE'] as const };
  return { ...body, digest: digestOf(body) };
}
