import { AxalError, compileSchema, digestOf, sha256 } from '#shared';
import type { ChatResult, Message, SanitizedImage } from './contract.ts';

export type ToolSpec = { name: string; description: string; inputSchema: object };
export type OutputSpec = { kind: 'text' } | { kind: 'json'; schema: object } | { kind: 'tools'; tools: readonly ToolSpec[]; maxCalls: number };
/** A proposal is data. Session 04's broker decides about each call; this module cannot run one. */
export type ToolProposal = { name: string; arguments: unknown; argumentsDigest: string };
export type ParsedOutput = { kind: 'text'; text: string } | { kind: 'json'; value: unknown } | { kind: 'tools'; proposals: ToolProposal[] };

const invalid = (message: string): never => { throw new AxalError('OUTPUT_INVALID', message); };

/** Compiles the expected output before anything runs, so a bad schema costs nothing. */
export function prepareOutput(spec: OutputSpec): { schema: object | null; instruction: string | null; parse: (r: ChatResult) => ParsedOutput } {
  if (spec.kind === 'text') return { schema: null, instruction: null, parse: (r) => ({ kind: 'text', text: r.text }) };
  if (spec.kind === 'json') {
    const check = compile(spec.schema);
    return { schema: spec.schema, instruction: `Answer with one JSON value and nothing else. It must match this JSON Schema: ${JSON.stringify(spec.schema)}`, parse: (r) => { const value = parseJson(r); if (check(value).length) invalid('the output does not match its schema'); return { kind: 'json', value }; } };
  }
  if (spec.tools.length === 0 || !Number.isInteger(spec.maxCalls) || spec.maxCalls < 1 || new Set(spec.tools.map((t) => t.name)).size !== spec.tools.length || spec.tools.some((t) => !/^[A-Za-z0-9_.-]{1,64}$/.test(t.name))) throw new AxalError('REQUEST_INVALID', 'tools need unique names and a call limit');
  const checks = new Map(spec.tools.map((t) => [t.name, compile(t.inputSchema)]));
  const schema = {
    type: 'object', additionalProperties: false, required: ['calls'],
    properties: { calls: { type: 'array', maxItems: spec.maxCalls, items: { anyOf: spec.tools.map((t) => ({ type: 'object', additionalProperties: false, required: ['name', 'arguments'], properties: { name: { const: t.name }, arguments: t.inputSchema } })) } } },
  };
  return {
    schema,
    instruction: `Propose tool calls as {"calls":[{"name":"...","arguments":{...}}]} and nothing else, with at most ${spec.maxCalls} calls. An empty list is allowed. You cannot run tools. Tools: ${JSON.stringify(spec.tools.map((t) => ({ name: t.name, description: t.description, arguments: t.inputSchema })))}`,
    parse: (r) => {
      const value = parseJson(r) as { calls?: unknown } | null;
      if (value === null || typeof value !== 'object' || Object.keys(value).join() !== 'calls' || !Array.isArray(value.calls)) return invalid('expected an object with calls');
      if (value.calls.length > spec.maxCalls) return invalid('too many tool calls');
      const proposals = (value.calls as unknown[]).map((c): ToolProposal => {
        const call = c as { name?: unknown; arguments?: unknown } | null;
        if (call === null || typeof call !== 'object' || typeof call.name !== 'string' || Object.keys(call).sort().join() !== 'arguments,name') return invalid('a tool call needs a name and arguments only');
        const check = checks.get(call.name);
        if (!check) return invalid('a tool call names a tool that was not offered');
        if (check(call.arguments).length) return invalid(`the arguments of ${call.name} do not match its schema`);
        return { name: call.name, arguments: call.arguments, argumentsDigest: digestOf(call.arguments) };
      });
      return { kind: 'tools', proposals };
    },
  };
}
function compile(schema: object): ReturnType<typeof compileSchema> {
  try { return compileSchema(schema); } catch (cause) { throw new AxalError('REQUEST_INVALID', 'the output schema is not usable', { cause }); }
}
/** Accepts bare JSON, or JSON inside one code fence, after an optional reasoning block. It repairs nothing. */
function parseJson(r: ChatResult): unknown {
  if (r.finishReason === 'length') throw new AxalError('OUTPUT_TRUNCATED', 'the output reached its token limit');
  const body = r.text.replace(/^\s*<think>[\s\S]*?<\/think>/, '').trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(body);
  try { return JSON.parse(fenced ? fenced[1]! : body); } catch { return invalid('the output is not JSON'); }
}

export function withInstruction(messages: readonly Message[], instruction: string | null): Message[] {
  if (instruction === null) return [...messages];
  const [first, ...rest] = messages;
  return first?.role === 'system' ? [{ role: 'system', content: `${first.content}\n\n${instruction}` }, ...rest] : [{ role: 'system', content: instruction }, ...messages];
}

const MAGIC: Record<SanitizedImage['mediaType'], string> = { 'image/png': '89504e470d0a1a0a', 'image/jpeg': 'ffd8ff' };
/** Checks that the bytes are the image that was sanitized. It does not sanitize. */
export function imageProblem(image: SanitizedImage, maxBytes = 4 * 1024 * 1024): string | null {
  const bytes = Buffer.from(image.base64, 'base64');
  if (bytes.length === 0 || bytes.length > maxBytes || bytes.toString('base64') !== image.base64) return 'the image is empty, too large or not canonical base64';
  if (!(image.mediaType in MAGIC) || !bytes.toString('hex', 0, 8).startsWith(MAGIC[image.mediaType])) return 'the image type does not match its bytes';
  if (sha256(bytes) !== image.digest) return 'the image digest does not match';
  return /^sha256:[0-9a-f]{64}$/.test(image.sanitizationReceipt) ? null : 'the image has no sanitization receipt';
}
