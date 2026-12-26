import { FAMILIES, toolDigest, type Family, type ToolRegistration } from './contract.ts';

const text = (maxLength: number, description?: string) => ({ type: 'string', maxLength, ...(description ? { description } : {}) });
const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const list = (items: object, maxItems: number) => ({ type: 'array', items, maxItems });
const sha = { type: 'string', pattern: '^[0-9a-f]{40}$', maxLength: 40 };
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$', maxLength: 71 };

type Entry = Pick<ToolRegistration, 'family' | 'dataClass' | 'instructionText'> & { tool: ToolRegistration['tool']; scope: string; rate: number; maxOutputBytes: number };
const ENTRIES: readonly Entry[] = [
  { family: 'repo', dataClass: 'public_source', instructionText: 'flag', scope: 'source:read', rate: 60, maxOutputBytes: 262_144, tool: {
    name: 'read_file', description: 'Reads one file at one commit from the pinned mirror.', inputSchema: object({ commit: sha, path: text(1024), start: { type: 'integer', minimum: 1, maximum: 1_000_000 }, lines: { type: 'integer', minimum: 1, maximum: 2000 } }), outputSchema: object({ path: text(1024), digest, text: text(200_000) }) } },
  { family: 'research', dataClass: 'research_restricted', instructionText: 'refuse', scope: 'research:read', rate: 30, maxOutputBytes: 65_536, tool: {
    name: 'read_passage', description: 'Reads one permitted passage of one document revision by its opaque id.', inputSchema: object({ source: { type: 'string', pattern: '^src_[a-z0-9]{8,64}$', maxLength: 69 }, passage: { type: 'integer', minimum: 1, maximum: 100_000 } }), outputSchema: object({ source: text(69), passage: { type: 'integer', minimum: 1, maximum: 100_000 }, digest, text: text(8000) }) } },
  { family: 'github', dataClass: 'public_source', instructionText: 'flag', scope: 'metadata:read', rate: 60, maxOutputBytes: 65_536, tool: {
    name: 'read_pull', description: 'Reads the metadata of one StudioOS pull request.', inputSchema: object({ number: { type: 'integer', minimum: 1, maximum: 10_000_000 } }), outputSchema: object({ number: { type: 'integer', minimum: 1, maximum: 10_000_000 }, title: text(500), state: { enum: ['open', 'closed'] }, headSha: sha, baseSha: sha }) } },
  { family: 'ci', dataClass: 'ci_evidence', instructionText: 'refuse', scope: 'checks:read', rate: 60, maxOutputBytes: 65_536, tool: {
    name: 'read_checks', description: 'Reads the check runs of one commit.', inputSchema: object({ commit: sha }), outputSchema: object({ commit: sha, checks: list(object({ name: text(200), app: { type: 'integer', minimum: 0, maximum: 1_000_000_000 }, status: { enum: ['queued', 'in_progress', 'completed'] }, conclusion: text(40) }), 200) }) } },
  { family: 'reference', dataClass: 'public_source', instructionText: 'refuse', scope: 'reference:read', rate: 20, maxOutputBytes: 65_536, tool: {
    name: 'read_reference', description: 'Reads one approved documentation page by its catalogue id.', inputSchema: object({ page: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,79}$', maxLength: 80 } }), outputSchema: object({ page: text(80), digest, text: text(20_000) }) } },
  { family: 'advisory', dataClass: 'public_source', instructionText: 'refuse', scope: 'advisory:read', rate: 20, maxOutputBytes: 65_536, tool: {
    name: 'find_advisories', description: 'Lists known advisories for one exact package version.', inputSchema: object({ ecosystem: { enum: ['npm', 'pypi'] }, name: text(214), version: text(64) }), outputSchema: object({ advisories: list(object({ id: text(40), severity: { enum: ['low', 'medium', 'high', 'critical'] }, fixedIn: text(64) }), 100) }) } },
  { family: 'test', dataClass: 'task_state', instructionText: 'refuse', scope: 'test:request', rate: 10, maxOutputBytes: 16_384, tool: {
    name: 'request_run', description: 'Queues one allowlisted command in the sandbox for a patch that is already there.', inputSchema: object({ workspace: { type: 'string', pattern: '^ws_[a-z0-9]{8,64}$', maxLength: 67 }, commandId: { enum: ['node.test', 'node.check'] } }), outputSchema: object({ workspace: text(67), queued: { type: 'boolean' } }) } },
];

/** Unsigned templates for the first engineering tools. Their servers are synthetic. A sponsor adds a signature with `register`. */
export const catalogTemplates = (sponsorId: string): Omit<ToolRegistration, 'digest'>[] => ENTRIES.map((e) => {
  const origin = `https://${e.family}.tools.invalid`;
  return {
    schemaVersion: '1.0.0', kind: 'ToolRegistration', id: `${e.family satisfies Family}.${e.tool.name}`, version: 1, family: e.family, capability: FAMILIES[e.family], dataClass: e.dataClass, effect: e.family === 'test' ? 'write' : 'read', sponsorId, connectionId: `connection-${e.family}`,
    server: { id: `${e.family}-tools`, origin, issuer: 'https://issuer.tools.invalid', audience: `${origin}/mcp`, clientId: 'axal-model-broker', scopes: [e.scope] }, tool: e.tool, toolDigest: toolDigest(e.tool),
    limits: { maxInputBytes: 4096, maxOutputBytes: e.maxOutputBytes, timeoutMs: 10_000, maxAttempts: e.family === 'test' ? 1 : 2, rate: { calls: e.rate, perMs: 60_000 } }, cost: { currency: 'USD', micros: 0 }, instructionText: e.instructionText,
  };
});
