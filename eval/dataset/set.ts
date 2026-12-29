/** The form of a proposed training set. It describes examples and is no permission to train on them. */
import { AxalError, compileSchema, digestOf, type Sha256Digest } from '#shared';
import { SPECIALTIES, type Specialty } from '../../src/inference/index.ts';

/** `sourceKey` is the opaque key of `src/intake`, never a link or a title. */
export type SourcePin = { sourceKey: string; revision: string; contentDigest: Sha256Digest };
export type Author =
  | { type: 'person' }
  /** Invented data. The digest names the exact generator. */
  | { type: 'program'; digest: Sha256Digest }
  /** Learning from the answers of another model (distillation). */
  | { type: 'model'; digest: Sha256Digest };
export type Call = { id: string; tool: string; arguments: Record<string, unknown> };
export type Message = { role: 'system' | 'user'; content: string } | { role: 'assistant'; content: string; calls: Call[] } | { role: 'tool'; callId: string; content: string };
export type Example = { id: string; work: Specialty; split: 'training' | 'validation'; /** Examples that come from the same thing. */ family: string; author: Author; sources: SourcePin[]; /** The right answer is to refuse. */ refuses: boolean; messages: Message[] };
export type TrainingSet = { schemaVersion: 'axal.training-set/1'; id: string; revision: number; purpose: string; examples: Example[] };

const closed = (properties: Record<string, object>): object => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, text = (maxLength: number): object => ({ type: 'string', minLength: 1, maxLength }), list = (items: object, minItems: number, maxItems: number): object => ({ type: 'array', items, minItems, maxItems }), id = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,79}$' };
export const MOST_EXAMPLES = 5000;
const issuesOf = compileSchema(closed({
  schemaVersion: { const: 'axal.training-set/1' }, id, revision: { type: 'integer', minimum: 1 }, purpose: text(200),
  examples: list(closed({
    id, work: { enum: [...SPECIALTIES] }, split: { enum: ['training', 'validation'] }, family: id, refuses: { type: 'boolean' },
    author: { oneOf: [closed({ type: { const: 'person' } }), closed({ type: { enum: ['program', 'model'] }, digest })] },
    sources: list(closed({ sourceKey: text(200), revision: text(200), contentDigest: digest }), 0, 50),
    messages: list({ oneOf: [
      closed({ role: { enum: ['system', 'user'] }, content: text(200_000) }),
      closed({ role: { const: 'assistant' }, content: { type: 'string', maxLength: 200_000 }, calls: list(closed({ id, tool: text(100), arguments: { type: 'object' } }), 0, 20) }),
      closed({ role: { const: 'tool' }, callId: id, content: { type: 'string', maxLength: 200_000 } }),
    ] }, 2, 200),
  }), 1, MOST_EXAMPLES),
}));
const bad = (why: string): never => { throw new AxalError('TRAINING_SET_INVALID', why); };

/** Checks the form. A set with one malformed example is refused as a whole, so nothing is dropped without a word. */
export function parseTrainingSet(value: unknown): TrainingSet {
  const issues = issuesOf(value); if (issues.length) bad(`${issues[0]!.path} ${issues[0]!.message}`);
  const set = structuredClone(value) as TrainingSet;
  if (new Set(set.examples.map((e) => e.id)).size !== set.examples.length) bad('an example id is used twice');
  for (const e of set.examples) {
    const last = e.messages.at(-1)!;
    if (last.role !== 'assistant' || !last.content.trim() || last.calls.length) bad(`${e.id}: it does not end with an answer`);
    if (!e.messages.some((m) => m.role === 'user')) bad(`${e.id}: nobody asks anything`);
  }
  return set;
}
export const setDigest = (s: TrainingSet): Sha256Digest => digestOf(s);
/** All words of an example that a model would learn from, each part by itself. */
export const textsOf = (e: Example): string[] => e.messages.flatMap((m) => [m.content, ...(m.role === 'assistant' ? m.calls.map((c) => JSON.stringify(c.arguments)) : [])]).filter((t) => t.trim());
