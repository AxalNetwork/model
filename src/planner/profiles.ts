import { readFileSync } from 'node:fs';
import { AxalError, compileSchema, type Task } from '#shared';

export const CONTEXT_KINDS = ['studioos_source', 'adr', 'code_graph', 'research_register', 'github_history', 'ci_evidence', 'receipt', 'review', 'issue', 'policy', 'model_card', 'tool_schema', 'test_fixture', 'patch'] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];
export const ROLES = ['coordinate', 'read', 'write', 'test', 'review'] as const;
export type Role = (typeof ROLES)[number];
export const MODEL_CLASSES = ['deterministic', 'small_extractor', 'local_reasoner', 'local_coder'] as const;
export type ModelClass = (typeof MODEL_CLASSES)[number];
export type Profile = {
  id: string; title: string; role: Role; taskTypes: Task['taskType'][]; context: ContextKind[]; tools: string[]; models: ModelClass[]; writeScopes: string[]; outputs: string[];
  limits: { maxInputTokens: number; maxOutputTokens: number; maxWallMs: number; maxAttempts: number };
};

const COMMON = 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs/';
const names = { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: { type: 'string', pattern: '^[a-z][a-z0-9_.]{1,60}$' } };
const list = (values: readonly string[]) => ({ type: 'array', minItems: 1, uniqueItems: true, items: { enum: values } });
const count = { type: 'integer', minimum: 1, maximum: 100_000_000 };
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const check = compileSchema(closed({
  version: { const: '1.0.0' },
  profiles: { type: 'array', minItems: 1, items: closed({
    id: { $ref: `${COMMON}ProfileId` }, title: { type: 'string', minLength: 1, maxLength: 80 }, role: { enum: ROLES }, taskTypes: list(['question', 'research', 'change', 'review', 'diagnosis', 'benchmark']),
    context: list(CONTEXT_KINDS), tools: names, models: list(MODEL_CLASSES), writeScopes: { type: 'array', uniqueItems: true, items: { $ref: `${COMMON}RepoPath` } }, outputs: names,
    limits: closed({ maxInputTokens: count, maxOutputTokens: count, maxWallMs: count, maxAttempts: { type: 'integer', minimum: 1, maximum: 10 } }),
  }) },
}));

/**
 * Profiles that stand close to the product. They may only ever read these, whatever the file says: StudioOS's own
 * venture agents, their identities, customers and data are a different system.
 */
const ENGINEERING_ONLY: Readonly<Record<string, { tools: readonly string[]; context: readonly ContextKind[] }>> = {
  'venture-workflow-analyst': { tools: ['graph.query', 'source.read', 'register.search', 'revision.read'], context: ['studioos_source', 'code_graph', 'adr', 'research_register', 'issue'] },
};

/** Validates a profile file. The rules here keep a role name from becoming a grant. */
export function parseProfiles(value: unknown): ReadonlyMap<string, Profile> {
  const issues = check(value);
  if (issues.length) throw new AxalError('PROFILE_INVALID', issues.map((i) => `${i.path} ${i.message}`).join('; '), { issues });
  const profiles = new Map<string, Profile>();
  for (const p of (value as { profiles: Profile[] }).profiles) {
    const bad = (why: string): never => { throw new AxalError('PROFILE_INVALID', `${p.id}: ${why}`); };
    if (profiles.has(p.id)) bad('duplicate id');
    const writer = p.role === 'write';
    if (writer !== p.writeScopes.length > 0) bad('exactly the write profiles have write scopes');
    if (writer !== p.tools.includes('patch.write')) bad('exactly the write profiles can use patch.write');
    if (writer !== p.taskTypes.includes('change')) bad('exactly the write profiles take change tasks');
    if ((p.role === 'review') !== p.outputs.includes('review')) bad('exactly the review profiles produce a review');
    const only = Object.hasOwn(ENGINEERING_ONLY, p.id) ? ENGINEERING_ONLY[p.id] : undefined;
    if (only && (p.role !== 'read' || p.tools.some((t) => !only.tools.includes(t)) || p.context.some((c) => !only.context.includes(c)))) bad('this profile only reads source, the graph and approved research');
    if (!only && p.id.startsWith('venture')) bad('a venture profile needs its own bounds here first');
    profiles.set(p.id, p);
  }
  return profiles;
}

export const loadProfiles = (): ReadonlyMap<string, Profile> =>
  parseProfiles(JSON.parse(readFileSync(new URL('../../profiles/profiles.json', import.meta.url), 'utf8')));
