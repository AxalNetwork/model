import { existsSync, readFileSync } from 'node:fs';
import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';
import { namedCritical } from '../../eval/spec/index.ts';
import { SPECIALTIES, SPECIALTY_RULES, type Specialty, type SpecialtyRule } from '../../src/inference/index.ts';
import { decodeCeiling, fit, peakBytes, type Fit, type Tiers } from '../hardware/plan.ts';
import { blockers, bytesOf, modelOf, runtimeOf, type Catalogue } from '../models/catalogue.ts';

/** What one kind of work has to show, with the same fields for all. A changed number is a new revision and never applies to earlier runs. */
export type QualificationSpec = {
  id: Specialty; /** 1: measured first. */ priority: 1 | 2;
  /** `patch` is judged by running hidden questions against it, `json` by a grader without a model. */
  answer: 'patch' | 'json'; /** The file that defines the form of an answer and grades it. Null while nobody wrote one. */ form: string | null;
  /** Share of sealed cases that have to be right. */ acceptedPpm: number; /** Mistakes that may not happen once. */ critical: string[];
  contextTokens: number; maxOutputTokens: number; firstTokenMsP95: number; minTokensPerSecond: number;
  /** Size of the sealed set, how many different families it needs, and how often each case is asked. */
  sealedCases: number; families: number; repeats: number;
  /** What does the work today. A model that is not better is not worth its cost. */ beat: string;
  open: string[];
};
export type SpecFile = { schemaVersion: 'axal.qualification-specs/1'; status: 'proposed'; revision: number; specs: QualificationSpec[] };
export type SpecRow = QualificationSpec & SpecialtyRule & {
  /** Right cases that are needed. */ passCases: number;
  /** With no critical mistake in the whole set, the real rate can still be this high (95%, one-sided). */ criticalUpperPpm: number;
  /** Longest answer at the slowest allowed speed. */ longestCallMs: number; digest: Sha256Digest;
};

const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const int = (minimum: number, maximum: number): object => ({ type: 'integer', minimum, maximum });
const text = { type: 'string', minLength: 1, maxLength: 200 }, code = { type: 'string', pattern: '^[A-Z][A-Z_]{2,59}$' }, codes = (minItems: number): object => ({ type: 'array', minItems, uniqueItems: true, items: code });
const issues = compileSchema(closed({
  schemaVersion: { const: 'axal.qualification-specs/1' }, status: { const: 'proposed' }, revision: int(1, 10_000),
  specs: { type: 'array', items: closed({
    id: { enum: [...SPECIALTIES] }, priority: int(1, 2), answer: { enum: ['patch', 'json'] }, form: { anyOf: [{ type: 'null' }, text] }, acceptedPpm: int(500_000, 1_000_000), critical: codes(1), contextTokens: int(1024, 1_048_576), maxOutputTokens: int(16, 32_768),
    firstTokenMsP95: int(1, 600_000), minTokensPerSecond: int(1, 1000), sealedCases: int(30, 1000), families: int(2, 100), repeats: int(1, 10), beat: text, open: codes(0),
  }) },
}));

/** Upper end of the one-sided 95% interval after `n` cases without the mistake (Clopper-Pearson). */
export const zeroUpperPpm = (n: number): number => { if (!Number.isSafeInteger(n) || n < 1) throw new AxalError('SPECS_INVALID', 'a rate needs at least one case'); return Math.ceil((1 - 0.05 ** (1 / n)) * 1e6); };

export function specRows(value: unknown): SpecRow[] {
  const bad = (why: string): never => { throw new AxalError('SPECS_INVALID', why); };
  const found = issues(value);
  if (found.length) bad(`${found[0]!.path} ${found[0]!.message}`);
  const f = value as SpecFile;
  if (f.specs.length !== SPECIALTIES.length || SPECIALTIES.some((s, i) => f.specs[i]!.id !== s)) bad('each kind of work needs exactly one row, in the order of the gateway');
  return f.specs.map((s) => {
    const rule = SPECIALTY_RULES[s.id];
    if (digestOf(s.critical) !== digestOf(namedCritical(s.id))) bad(`${s.id}: critical evidence does not match the specification`);
    if ((rule.capability === 'generate') !== (s.answer === 'patch')) bad(`${s.id}: the answer does not fit what the gateway asks for`);
    if (s.form !== null && !existsSync(new URL(`../../${s.form}`, import.meta.url))) bad(`${s.id}: ${s.form} does not exist`);
    if ((s.form === null) !== s.open.includes('ANSWER_FORM_MISSING')) bad(`${s.id}: a missing form has to be listed as open`);
    if ((rule.profile === null) !== s.open.includes('ROUTE_DISABLED')) bad(`${s.id}: a route that is off has to be listed as open`);
    if (s.maxOutputTokens * 2 > s.contextTokens) bad(`${s.id}: the answer leaves too little room for the question`);
    if (s.families > s.sealedCases / 5) bad(`${s.id}: a family needs at least five cases`);
    return { ...s, ...rule, passCases: Math.ceil((s.acceptedPpm * s.sealedCases) / 1e6), criticalUpperPpm: zeroUpperPpm(s.sealedCases), longestCallMs: s.firstTokenMsP95 + Math.ceil((s.maxOutputTokens * 1000) / s.minTokensPerSecond), digest: digestOf([f.revision, s]) };
  });
}
export const loadSpecs = (): SpecRow[] => specRows(JSON.parse(readFileSync(new URL('./specs.json', import.meta.url), 'utf8')));

export type Compatibility = {
  artifactId: string; modelId: string; runtime: 'mlx-lm' | 'llama.cpp'; hostId: string; peakBytes: number; memory: Fit['reason'];
  /** What memory bandwidth allows at best. Null: unknown. A real run is slower, so `false` rules out and `true` proves nothing. */
  ceilingTokensPerSecond: number | null; speedPossible: boolean | null;
  /** Why it cannot be measured now. Empty never means approved or good. */ stops: string[];
};
/** Every pinned file set on every class of machine, for the context of this kind of work and one call at a time. Calculated, not measured. */
export function compatibility(s: SpecRow, c: Catalogue, t: Tiers): Compatibility[] {
  return c.artifacts.filter((a) => modelOf(c, a).taskClasses.includes(s.taskClass)).flatMap((a) => t.hosts.filter((h) => h.runsModels).map((host) => {
    const m = modelOf(c, a), peak = peakBytes(m, bytesOf(a), { contextTokens: s.contextTokens, parallel: 1 }, t.assumptions), memory = fit(host, [peak], false, t.assumptions).reason;
    const ceiling = decodeCeiling(host, m, bytesOf(a)), speedPossible = ceiling === null ? null : ceiling >= s.minTokensPerSecond;
    const stops = [...blockers(c, a), m.status === 'unavailable' && 'MODEL_UNAVAILABLE', s.contextTokens > m.publishedContextTokens && 'CONTEXT_EXCEEDED', memory !== 'FITS' && memory, speedPossible === false && 'TOO_SLOW'].filter((x): x is string => typeof x === 'string');
    return { artifactId: a.id, modelId: m.id, runtime: runtimeOf(a), hostId: host.id, peakBytes: peak, memory, ceilingTokensPerSecond: ceiling, speedPossible, stops };
  }));
}
