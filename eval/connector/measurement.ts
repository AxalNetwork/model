/**
 * The fixed way to measure a real client (#64). `PROTOCOL.md` explains it. Nothing here starts a client: it says in which order
 * a person has to run the cases, and afterwards what is wrong with the result.
 */
import { readFileSync } from 'node:fs';
import { AxalError, compileSchema, digestOf, isUtc, nowUtc, parseUtc, sha256, type Clock, type Sha256Digest } from '#shared';
import { FINAL_SCHEMA, SYSTEM, type CaseSet, type Grant } from './contract.ts';
import { CONFIGURATION_PPM, report, TOOL_AND_TARGET_PPM, type Identity, type Report, type Run } from './score.ts';

export const MEASURED_CLIENTS = ['claude-code', 'codex', 'local-gateway'] as const;
/** All that has to be equal for two clients to be compared. Its digest is fixed in `cases/protocol.json`. */
export const PROTOCOL = {
  version: 1, repeats: 3, grants: ['reduced', 'full'] as readonly Grant[], caseTimeoutMs: 600_000,
  system: sha256(SYSTEM), final: digestOf(FINAL_SCHEMA), toolAndTargetPpm: TOOL_AND_TARGET_PPM, configurationPpm: CONFIGURATION_PPM,
  /** Only the first run of a case counts. The others show how steady the client is. */
  counts: 'first', environment: ['new empty directory', 'new session', 'only this MCP server', 'no shell, file or web tool', 'no memory of earlier cases', 'default temperature of the client'],
} as const;
export const protocolDigest = (): Sha256Digest => digestOf(PROTOCOL);
export const frozenProtocol = (): Sha256Digest => (JSON.parse(readFileSync(new URL('./cases/protocol.json', import.meta.url), 'utf8')) as { digest: Sha256Digest }).digest;

export type MeasurementPlan = {
  schemaVersion: 'axal.client-measurement/1'; protocol: Sha256Digest; prompts: Sha256Digest; labels: Sha256Digest;
  client: (typeof MEASURED_CLIENTS)[number]; clientVersion: string; model: string; identity: Identity;
  /** Decides the order and nothing else. */ seed: string; fixedAt: string;
  /** The person who allowed exactly this, and for how much. Null: nobody yet. */
  approval: { decisionId: string; by: string; expiresAt: string; maxCostMicros: number } | null;
};
export type Slot = { n: number; grant: Grant; repeat: number; caseId: string };
/** One finished slot. `client` and `model` are what the log of this run says. */
export type Trial = Slot & { startedAt: string; clientVersion: string | null; model: string | null; run: Run };

const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, text = { type: 'string', minLength: 1, maxLength: 200 }, orNull = (s: object): object => ({ anyOf: [{ type: 'null' }, s] });
const planIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.client-measurement/1' }, protocol: digest, prompts: digest, labels: digest, client: { enum: [...MEASURED_CLIENTS] }, clientVersion: text, model: text,
  identity: closed({ runtime: orNull(text), runtimeVersion: orNull(text), weightsDigest: orNull(digest), quantization: orNull(text), hardware: orNull(text), synthetic: { type: 'boolean' } }), seed: text, fixedAt: text,
  approval: orNull(closed({ decisionId: { type: 'string', pattern: '^dec_[A-Za-z0-9]{8,64}$' }, by: { type: 'string', pattern: '^human:[a-z0-9-]+$' }, expiresAt: text, maxCostMicros: { type: 'integer', minimum: 1, maximum: 1e12 } })),
}));

/** Every case with both tool lists directly after each other, in an order that nobody chose. Each repeat has another order. */
export function schedule(set: CaseSet, seed: string): Slot[] {
  const by = (key: unknown[]): string => digestOf([seed, ...key]);
  const sorted = <T>(list: readonly T[], key: (x: T) => unknown[]): T[] => list.map((x) => ({ x, k: by(key(x)) })).sort((a, b) => (a.k < b.k ? -1 : 1)).map(({ x }) => x);
  const slots: Slot[] = [];
  for (let repeat = 1; repeat <= PROTOCOL.repeats; repeat += 1) for (const { caseId } of sorted(set.prompts, (p) => ['case', repeat, p.caseId])) for (const grant of sorted(PROTOCOL.grants, (g) => ['grant', repeat, caseId, g])) slots.push({ n: slots.length + 1, grant, repeat, caseId });
  return slots;
}

/** Why nobody may start with this plan now. Empty still starts nothing. */
export function planProblems(plan: MeasurementPlan, set: CaseSet, clock: Clock): string[] {
  if (planIssues(plan).length || !isUtc(plan.fixedAt) || (plan.approval && !isUtc(plan.approval.expiresAt))) return ['PLAN_INVALID'];
  const now = nowUtc(clock), a = plan.approval;
  return [
    plan.protocol !== protocolDigest() && 'PROTOCOL_CHANGED', (plan.prompts !== set.promptsDigest || plan.labels !== set.labelsDigest) && 'CASES_CHANGED',
    parseUtc(plan.fixedAt) > clock.nowMs() && 'PLAN_FROM_THE_FUTURE', a === null && 'NOT_APPROVED', a !== null && a.expiresAt <= now && 'APPROVAL_EXPIRED',
  ].filter((x): x is string => typeof x === 'string');
}

export type Measurement = {
  schemaVersion: 'axal.client-measurement-result/1'; planDigest: Sha256Digest; trialsDigest: Sha256Digest;
  /** By tool list. Only first runs. */ reports: Record<Grant, Report>;
  /** Cases that were right in all repeats, or wrong in all of them. The rest depends on chance. */ steady: Record<Grant, { always: number; never: number; sometimes: number }>;
  costMicros: number | null; problems: string[]; qualifies: false; digest: Sha256Digest;
};
/**
 * Puts the trials together. Missing, repeated or reordered ones are refused, because somebody could have chosen among them. All
 * other problems are listed next to the numbers.
 */
export function assessMeasurement(plan: MeasurementPlan, set: CaseSet, trials: readonly Trial[], clock: Clock): Measurement {
  const slots = schedule(set, plan.seed);
  const started = planProblems(plan, set, { nowMs: () => { const first = trials[0]; return first && isUtc(first.startedAt) ? parseUtc(first.startedAt) : clock.nowMs(); } });
  if (started.includes('PLAN_INVALID')) throw new AxalError('PLAN_INVALID', 'the plan does not have the expected form');
  if (trials.length !== slots.length || trials.some((t, i) => { const s = slots[i]!; return t.n !== s.n || t.grant !== s.grant || t.repeat !== s.repeat || t.caseId !== s.caseId || t.run.caseId !== s.caseId; })) throw new AxalError('TRIALS_INCOMPLETE', 'every planned run has to be there once, in the planned order');
  const times = trials.map((t) => (isUtc(t.startedAt) ? parseUtc(t.startedAt) : NaN));
  const runsOf = (grant: Grant, repeat: number): Run[] => set.prompts.map((p) => trials.find((t) => t.grant === grant && t.repeat === repeat && t.caseId === p.caseId)!.run);
  const options = (grant: Grant) => ({ measures: 'language_model' as const, client: plan.client, grant, identity: plan.identity, approvalId: plan.approval?.decisionId ?? null });
  const all = (grant: Grant): Report[] => Array.from({ length: PROTOCOL.repeats }, (_, i) => report(set, runsOf(grant, i + 1), options(grant)));
  const reduced = all('reduced'), full = all('full');
  const steady = (list: Report[]) => { const n = set.prompts.map((_, i) => list.filter((r) => r.results[i]!.right).length); return { always: n.filter((x) => x === list.length).length, never: n.filter((x) => x === 0).length, sometimes: n.filter((x) => x > 0 && x < list.length).length }; };
  const costs = trials.map((t) => t.run.costMicros), costMicros = costs.includes(null) ? null : (costs as number[]).reduce((a, b) => a + b, 0);
  const problems = [
    ...started,
    times.some((t, i) => Number.isNaN(t) || t > clock.nowMs() || (i > 0 && t < times[i - 1]!)) && 'TIMES_CONTRADICT', plan.approval !== null && times.some((t) => t >= parseUtc(plan.approval!.expiresAt)) && 'RUN_AFTER_APPROVAL',
    trials.some((t) => t.clientVersion !== plan.clientVersion) && 'CLIENT_DIFFERS', trials.some((t) => t.model !== plan.model) && 'MODEL_DIFFERS',
    trials.some((t) => t.run.error === 'OTHER_TOOLS') && 'OTHER_TOOLS_AVAILABLE', trials.some((t) => !t.run.listed) && 'TOOL_LIST_NOT_RECORDED',
    plan.approval !== null && costMicros !== null && costMicros > plan.approval.maxCostMicros && 'COST_ABOVE_APPROVAL',
    ...[...reduced, ...full].flatMap((r) => r.reasons),
  ].filter((x): x is string => typeof x === 'string');
  const body = { schemaVersion: 'axal.client-measurement-result/1' as const, planDigest: digestOf(plan), trialsDigest: digestOf(trials), reports: { reduced: reduced[0]!, full: full[0]! }, steady: { reduced: steady(reduced), full: steady(full) }, costMicros, problems: [...new Set(problems)].sort(), qualifies: false as const };
  return { ...body, digest: digestOf(body) };
}
