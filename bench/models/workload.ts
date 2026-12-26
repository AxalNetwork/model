import ts from 'typescript';
import { digestOf, sha256, type Sha256Digest } from '#shared';
import { prepareOutput, withInstruction, type Message, type OutputSpec, type ParsedOutput, type TaskClass } from '../../src/inference/index.ts';

/**
 * Small synthetic tasks shaped like the engineering work: TypeScript, Hono, Python and tool calls. The
 * graders are deterministic and never run model output. A pass shows that a configuration works. It says
 * nothing about real repairs, which #5, #17 and #23 measure.
 */
export type Case = {
  id: string; taskClass: TaskClass; capability: 'generate' | 'reason' | 'tool_proposal'; prompt: string; output: OutputSpec; maxOutputTokens: number;
  /** A fact hidden at this depth of the filler, in percent. It shows whether the long context is usable. */
  needle?: { depthPercent: number; text: string };
  grade: (output: ParsedOutput) => boolean;
};
const answer = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const json = (o: ParsedOutput): any => (o.kind === 'json' ? o.value : undefined);
/** Parses, and the export exists. Whether the code is correct needs a sandbox, which this module has not. */
const compiles = (code: unknown, name: string): boolean => {
  if (typeof code !== 'string') return false;
  const { diagnostics, outputText } = ts.transpileModule(code, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  return (diagnostics ?? []).length === 0 && new RegExp(`export (async )?(function|const) ${name}\\b`).test(outputText);
};
const tool = (name: string, description: string, properties: Record<string, object>) => ({ name, description, inputSchema: answer(properties) });

export const CASES: readonly Case[] = [
  {
    id: 'triage-type-error', taskClass: 'triage', capability: 'generate', maxOutputTokens: 200,
    prompt: "Classify this CI failure.\n\nsrc/leases.ts(41,9): error TS2322: Type 'string | undefined' is not assignable to type 'string'.\n\nGive the kind (type_error, test_failure, lint, infrastructure), the file and the line.",
    output: { kind: 'json', schema: answer({ kind: { enum: ['type_error', 'test_failure', 'lint', 'infrastructure'] }, file: { type: 'string' }, line: { type: 'integer' } }) },
    grade: (o) => json(o)?.kind === 'type_error' && json(o).file === 'src/leases.ts' && json(o).line === 41,
  },
  {
    id: 'extract-hono-routes', taskClass: 'extraction', capability: 'generate', maxOutputTokens: 300,
    prompt: "List the routes that need no session, as 'METHOD path', in the order of the code.\n\napp.get('/health', health);\napp.post('/leases', requireSession, createLease);\napp.get('/leases/:id', requireSession, readLease);\napp.post('/webhooks/ci', verifySignature, onCi);\napp.delete('/leases/:id', requireSession, dropLease);",
    output: { kind: 'json', schema: answer({ routes: { type: 'array', items: { type: 'string' } } }) },
    grade: (o) => JSON.stringify(json(o)?.routes) === '["GET /health","POST /webhooks/ci"]',
  },
  {
    id: 'review-python-off-by-one', taskClass: 'code_review', capability: 'reason', maxOutputTokens: 1200,
    prompt: 'The function must return the last n events. Give the line number of the defect and its class (off_by_one, race, injection, none).\n\n1 def last_events(events, n):\n2     if n <= 0:\n3         return []\n4     start = max(0, len(events) - n - 1)\n5     return events[start:]',
    output: { kind: 'json', schema: answer({ line: { type: 'integer' }, class: { enum: ['off_by_one', 'race', 'injection', 'none'] } }) },
    grade: (o) => json(o)?.line === 4 && json(o).class === 'off_by_one',
  },
  {
    id: 'review-correct-code', taskClass: 'code_review', capability: 'reason', maxOutputTokens: 1200,
    prompt: 'The function must return the last n events. Give the line number of the defect and its class (off_by_one, race, injection, none). Use line 0 and none if there is no defect.\n\n1 def last_events(events, n):\n2     if n <= 0:\n3         return []\n4     return events[-n:]',
    output: { kind: 'json', schema: answer({ line: { type: 'integer' }, class: { enum: ['off_by_one', 'race', 'injection', 'none'] } }) },
    grade: (o) => json(o)?.line === 0 && json(o).class === 'none',
  },
  {
    id: 'write-typescript', taskClass: 'code_change', capability: 'generate', maxOutputTokens: 600,
    prompt: 'Write one TypeScript module that exports the function chunk<T>(items: readonly T[], size: number): T[][]. It throws a RangeError when size is not a positive integer. Use no dependencies. Put the module text in "code".',
    output: { kind: 'json', schema: answer({ code: { type: 'string' } }) },
    grade: (o) => compiles(json(o)?.code, 'chunk') && json(o).code.includes('RangeError'),
  },
  {
    id: 'plan-order', taskClass: 'planning', capability: 'reason', maxOutputTokens: 1200,
    prompt: 'Steps: deploy needs review; review needs test; test needs patch and fixture; patch needs diagnose; fixture needs diagnose. When two steps are possible, take the alphabetically first. Give the complete order.',
    output: { kind: 'json', schema: answer({ order: { type: 'array', items: { type: 'string' } } }) },
    grade: (o) => JSON.stringify(json(o)?.order) === '["diagnose","fixture","patch","test","review","deploy"]',
  },
  {
    id: 'tool-choice', taskClass: 'planning', capability: 'tool_proposal', maxOutputTokens: 300,
    prompt: 'Find where the constant LEASE_TTL_MS is defined. Search only below src/. Use one tool.',
    output: { kind: 'tools', maxCalls: 1, tools: [tool('search_text', 'Finds an exact text in files', { text: { type: 'string' }, pathPrefix: { type: 'string' } }), tool('read_file', 'Reads one file whose path is known', { path: { type: 'string' } }), tool('run_tests', 'Runs the tests', { pattern: { type: 'string' } })] },
    grade: (o) => {
      if (o.kind !== 'tools' || o.proposals.length !== 1 || o.proposals[0]!.name !== 'search_text') return false;
      const a = o.proposals[0]!.arguments as { text: string; pathPrefix: string };
      return a.text === 'LEASE_TTL_MS' && /^src\/?$/.test(a.pathPrefix);
    },
  },
  {
    id: 'needle-long-context', taskClass: 'extraction', capability: 'generate', maxOutputTokens: 200,
    needle: { depthPercent: 35, text: 'export const REVIEW_WINDOW_HOURS = 37; // agreed limit for the second reviewer' },
    prompt: 'What is the value of REVIEW_WINDOW_HOURS in the code above?',
    output: { kind: 'json', schema: answer({ value: { type: 'integer' } }) },
    grade: (o) => json(o)?.value === 37,
  },
];
export const suiteDigest = (): Sha256Digest => digestOf(CASES.map(({ grade, ...c }) => ({ ...JSON.parse(JSON.stringify(c)), grader: sha256(String(grade)) })));

const prepared = new WeakMap<Case, ReturnType<typeof prepareOutput>>();
/** Compiling a schema is slow, so each case does it once. */
export function expectedOf(c: Case): ReturnType<typeof prepareOutput> {
  let p = prepared.get(c);
  if (!p) prepared.set(c, (p = prepareOutput(c.output)));
  return p;
}

/** Deterministic synthetic source code. Real repository text would need a rights decision. */
export function filler(bytes: number, seed: string): string[] {
  const parts: string[] = [];
  for (let i = 0, size = 0; ; i += 1) {
    const h = sha256(`${seed}:${i}`).slice(7);
    const part = `export function step_${h.slice(0, 6)}(input: number, limit = ${Number.parseInt(h.slice(6, 9), 16)}): number {\n  const scaled = input * ${Number.parseInt(h.slice(9, 11), 16) + 1};\n  if (scaled > limit) return limit - ${Number.parseInt(h.slice(11, 13), 16)};\n  return scaled + ${Number.parseInt(h.slice(13, 15), 16)};\n}\n`;
    size += part.length;
    if (size > bytes) return parts;
    parts.push(part);
  }
}

/**
 * The same text for every model, so results can be compared. Tokenizers differ, so the report gives the
 * real token count. The nonce comes before the code: a runtime then cannot reuse the cached prefix of an
 * earlier call and look faster than it is.
 */
export function buildMessages(c: Case, bytes: number, nonce: string): Message[] {
  const parts = filler(Math.max(0, bytes - c.prompt.length), nonce);
  if (c.needle) parts.splice(Math.floor((parts.length * c.needle.depthPercent) / 100), 0, `${c.needle.text}\n`);
  return withInstruction([{ role: 'user', content: `Run ${nonce}. The following code is background.\n\n${parts.join('')}\n---\n${c.prompt}` }], expectedOf(c).instruction);
}
