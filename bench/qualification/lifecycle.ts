/**
 * What happens to a result after it counted: which step a change asks for again, what runs out soon, and what a
 * withdrawal leaves without a model. It plans only. `readiness` keeps the rules, and no plan permits anything.
 *   node bench/qualification/lifecycle.ts --input .axal/readiness/draft.json --days 60 [--withdraw <id or digest>] [--spent <digest>]
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, digestOf, isUtc, type Sha256Digest } from '#shared';
import type { ModelEntry, Specialty } from '../../src/inference/index.ts';
import { readJson } from './files.ts';
import { parseReadiness, readiness, RESULT_STATES, type ReadinessInput, type ReadinessOptions, type ResultState } from './readiness.ts';

/** Everything that an answer and its grade depend on. The host takes it from what really runs. */
export type Setup = {
  specialty: Specialty; model: ModelEntry; hardwareTier: string;
  /** Digests of the instructions, of the answer form, of the grader, of the gate profile and of the sealed set. */
  instructions: Sha256Digest; answerForm: Sha256Digest; grader: Sha256Digest; gates: Sha256Digest; pack: Sha256Digest;
};
export const STEPS = ['RIGHTS', 'GATES_APPROVAL', 'SEALED_SET', 'SPEED_AND_MEMORY', 'SEALED_RUN', 'REVIEW', 'DECISION'] as const;
export type Step = (typeof STEPS)[number];
export type ChangePlan = { before: Sha256Digest; after: Sha256Digest; changes: string[]; steps: Step[]; why: Partial<Record<Step, string[]>>; /** The old setup keeps what it has. The new one has nothing until every step is done. */ newSetup: 'same' | 'unqualified' };

// Each part of a setup asks for steps of its own. A run, a review and a decision follow every change, because a result names all parts.
const MODEL_STEPS: Partial<Record<keyof ModelEntry, Step[]>> = {
  source: ['RIGHTS'], license: ['RIGHTS'], weightsDigest: ['RIGHTS', 'SPEED_AND_MEMORY'], quantization: ['SPEED_AND_MEMORY'], runtime: ['SPEED_AND_MEMORY'], templateDigest: ['SPEED_AND_MEMORY'],
  locality: ['RIGHTS', 'SPEED_AND_MEMORY'], contextTokens: ['SPEED_AND_MEMORY'], maxOutputTokens: ['SPEED_AND_MEMORY'], parallel: ['SPEED_AND_MEMORY'], memory: ['SPEED_AND_MEMORY'], power: ['SPEED_AND_MEMORY'],
};
// Whoever changes the instructions, the form, the grader or a gate may have seen how the old set went. That set proves nothing any more.
const SETUP_STEPS = { hardwareTier: ['SPEED_AND_MEMORY'], instructions: ['SEALED_SET'], answerForm: ['SEALED_SET'], grader: ['SEALED_SET', 'GATES_APPROVAL'], gates: ['SEALED_SET', 'GATES_APPROVAL'], pack: ['SEALED_SET'] } as const satisfies Partial<Record<keyof Setup, readonly Step[]>>;

const same = (a: unknown, b: unknown): boolean => digestOf(a ?? null) === digestOf(b ?? null);
export function planChange(before: Setup, after: Setup): ChangePlan {
  if (before.specialty !== after.specialty) throw new AxalError('LIFECYCLE_INVALID', 'another kind of work is a new qualification and no change of this one');
  const why = new Map<Step, string[]>(), changes: string[] = [];
  const add = (change: string, steps: readonly Step[]): void => { changes.push(change); for (const s of [...steps, 'SEALED_RUN', 'REVIEW', 'DECISION'] as const) why.set(s, [...why.get(s) ?? [], change]); };
  for (const key of [...new Set([...Object.keys(before.model), ...Object.keys(after.model)])].sort() as (keyof ModelEntry)[]) if (!same(before.model[key], after.model[key])) add(`model.${key}`, MODEL_STEPS[key] ?? []);
  for (const [key, steps] of Object.entries(SETUP_STEPS) as [keyof typeof SETUP_STEPS, readonly Step[]][]) if (before[key] !== after[key]) add(key, steps);
  return { before: digestOf(before.model), after: digestOf(after.model), changes, steps: STEPS.filter((s) => why.has(s)), why: Object.fromEntries(STEPS.flatMap((s) => (why.has(s) ? [[s, why.get(s)!]] : []))), newSetup: changes.length ? 'unqualified' : 'same' };
}

export type Fall = { resultId: string; modelId: string; specialty: Specialty; hardwareTier: string; from: ResultState; to: ResultState; reasons: string[] };
/** Work that had a model a person allowed on a class of machine, and has none there afterwards. */
export type Uncovered = { specialty: Specialty; hardwareTier: string };
export type Consequence = { falls: Fall[]; uncovered: Uncovered[] };

function compared(before: ReadinessInput, after: ReadinessInput, o: ReadinessOptions): Consequence {
  const a = readiness(before, o).results, b = new Map(readiness(after, o).results.map((r) => [r.resultId, r]));
  const falls = a.flatMap((r): Fall[] => {
    const n = b.get(r.resultId)!, added = n.reasons.filter((x) => !r.reasons.includes(x));
    return added.length ? [{ resultId: r.resultId, modelId: r.modelId, specialty: r.specialty, hardwareTier: r.hardwareTier, from: r.state, to: n.state, reasons: added }] : [];
  });
  const covered = (rows: Iterable<{ state: ResultState; specialty: Specialty; hardwareTier: string }>): Set<string> => new Set([...rows].filter((r) => r.state === 'qualified').map((r) => `${r.specialty}\n${r.hardwareTier}`));
  const still = covered(b.values());
  return { falls, uncovered: [...covered(a)].filter((x) => !still.has(x)).sort().map((x) => { const [specialty, hardwareTier] = x.split('\n') as [Specialty, string]; return { specialty, hardwareTier }; }) };
}

/** What falls when a result, a review, a decision or a model is withdrawn, when a sealed set is known, or when the gates change. */
export function consequences(value: unknown, change: { withdraw?: string; spent?: Sha256Digest; gatesRevision?: number }, o: ReadinessOptions = {}): Consequence {
  const v = parseReadiness(value);
  const known = new Set<string>([...v.results.flatMap((r) => [r.resultId, r.modelDigest]), ...v.reviews.map((r) => r.reviewId), ...v.decisions.map((d) => d.decisionId), ...v.models.map((m) => m.digest)]);
  // A typing mistake would look like a withdrawal without any effect.
  if (change.withdraw !== undefined && !known.has(change.withdraw)) throw new AxalError('LIFECYCLE_INVALID', 'nothing in the file has this id');
  if (change.spent !== undefined && !v.packs.some((p) => p.digest === change.spent)) throw new AxalError('LIFECYCLE_INVALID', 'the file has no such sealed set');
  return compared(v, {
    ...v, gatesRevision: change.gatesRevision ?? v.gatesRevision, packs: v.packs.map((p) => (p.digest === change.spent ? { ...p, state: 'spent' as const } : p)),
    withdrawals: change.withdraw === undefined ? v.withdrawals : [...v.withdrawals, { target: change.withdraw, at: v.asOf }],
  }, o);
}

export type Upcoming = Consequence & { at: string };
/** What runs out until `until`, in the order of time. Each date is asked with the same rules as today, so the calendar cannot disagree with them. */
export function calendar(value: unknown, until: string, o: ReadinessOptions = {}): Upcoming[] {
  const all = parseReadiness(value);
  if (!isUtc(until) || until < all.asOf) throw new AxalError('LIFECYCLE_INVALID', 'the end has to be a UTC time that is not before the file');
  // An acceptance or a decision with a later date is no promise. Only what counts today can run out, and a dated withdrawal is known today.
  const v: ReadinessInput = { ...all, reviews: all.reviews.filter((r) => r.at <= all.asOf), decisions: all.decisions.filter((d) => d.at <= all.asOf), results: all.results.filter((r) => r.measuredAt <= all.asOf) };
  const dates = [...v.results.flatMap((r) => [r.expiresAt, r.rights?.expiresAt ?? '']), ...v.decisions.map((d) => d.expiresAt), ...v.withdrawals.map((w) => w.at)].filter((d) => d > v.asOf && d <= until);
  let last = v;
  return [...new Set(dates)].sort().flatMap((at) => { const next = { ...v, asOf: at }, c = compared(last, next, o); last = next; return c.falls.length ? [{ at, ...c }] : []; });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { input: { type: 'string' }, days: { type: 'string', default: '60' }, withdraw: { type: 'string' }, spent: { type: 'string' } } });
  if (values.input === undefined || !/^[1-9][0-9]{0,3}$/.test(values.days)) { console.error('usage: lifecycle.ts --input <file> [--days <1 to 9999>] [--withdraw <id or digest>] [--spent <digest>]'); process.exitCode = 1; } else {
    try {
      const v = parseReadiness(readJson(values.input)), change = { ...(values.withdraw === undefined ? {} : { withdraw: values.withdraw }), ...(values.spent === undefined ? {} : { spent: values.spent as Sha256Digest }) };
      const until = new Date(Date.parse(v.asOf) + Number(values.days) * 86_400_000).toISOString();
      console.log(JSON.stringify({ note: 'This command cannot check signatures, so nothing here is reviewed or qualified.', asOf: v.asOf, until, states: Object.fromEntries(RESULT_STATES.map((s) => [s, readiness(v).results.filter((r) => r.state === s).length])), ...(Object.keys(change).length ? { change, consequences: consequences(v, change) } : {}), upcoming: calendar(v, until) }, null, 2));
    } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'LIFECYCLE_INVALID: the file cannot be read'); process.exitCode = 1; }
  }
}
