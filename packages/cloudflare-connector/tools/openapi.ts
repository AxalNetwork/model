/**
 * Makes contracts/openapi-extract.json from Cloudflare's OpenAPI document, or checks it for drift.
 *
 *   node packages/cloudflare-connector/tools/openapi.ts <openapi.json>            write the extract
 *   node packages/cloudflare-connector/tools/openapi.ts <openapi.json> --check    report every difference
 *
 * Download the document yourself: https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { hostOperations } from '../architecture/host-operations.ts';
import { coreOperations } from '../architecture/operations.ts';
import type { Field, JsonTemplate, Operation } from '../architecture/types.ts';

type Json = Record<string, unknown>;
export type Contract = {
  operationId: string; method: string; path: string; deprecated: boolean; permissionGroups: string[]; plans: Record<string, boolean> | null;
  query: Record<string, Json>;
  /** The header that an R2 read sends, and the type of every value of a fixed body. */
  headers?: Record<string, Json>; body?: Record<string, string[]>;
  /** Whether the answer has `success`, and the types of every path that the connector reads. */
  envelope: string[]; response: Record<string, string[]>;
};
export type Extract = { source: string; document: { version: string; sha256: string; operations: number }; contracts: Record<string, Contract> };
export const SOURCE = 'https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json';
export const EXTRACT = new URL('../contracts/openapi-extract.json', import.meta.url);

/** Paths of all values in a body, with an index for a list. */
const leaves = (v: JsonTemplate, at: string): string[] => (v !== null && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => leaves(x as JsonTemplate, at ? `${at}.${k}` : k)) : [at]);

/** Paths that the connector reads from an answer, relative to its root. */
export function pathsOf(op: Operation): string[] {
  const root = op.result.shape === 'list' ? `${op.result.at}.0` : op.result.at;
  const walk = (fields: Record<string, Field>, base: string): string[] => Object.values(fields).flatMap((f) => [`${base}.${f.from}`, ...(f.type === 'list' ? walk(f.fields, `${base}.${f.from}.0`) : []), ...(f.type === 'ref' && f.when ? [`${base}.${f.when.from}`] : [])]);
  const p = op.pagination;
  return [...new Set([
    op.result.at, ...walk(op.result.fields, root), ...(op.result.key ? [`${root}.${op.result.key.from}`] : []), ...(op.result.account ? [`${root}.${op.result.account}`] : []),
    ...(p.style === 'cursor' ? [p.next] : p.style === 'page' && p.total === 'result_info' ? ['result_info.total_count'] : []),
  ])].sort();
}

function reader(doc: Json) {
  const deref = (value: unknown): Json => {
    let v = value as Json;
    for (let i = 0; i < 30 && typeof v?.['$ref'] === 'string'; i += 1) v = String(v['$ref']).slice(2).split('/').reduce<unknown>((o, k) => (o as Json)[k.replaceAll('~1', '/').replaceAll('~0', '~')], doc) as Json;
    return v ?? {};
  };
  /** All schemas that a value can have, with unions and compositions opened up. */
  const variants = (schema: unknown, depth = 0): Json[] => {
    const s = deref(schema);
    if (depth > 12) return [s];
    return [s, ...['allOf', 'oneOf', 'anyOf'].flatMap((k) => (Array.isArray(s[k]) ? (s[k] as unknown[]).flatMap((x) => variants(x, depth + 1)) : []))];
  };
  const step = (schemas: Json[], part: string): Json[] => schemas.flatMap((s) => (/^\d+$/.test(part) ? (s['items'] ? variants(s['items']) : []) : (s['properties'] as Json | undefined)?.[part] ? variants((s['properties'] as Json)[part]) : []));
  const typesAt = (schema: unknown, path: string): string[] => {
    let now = variants(schema);
    for (const part of path.split('.')) {
      const next = step(now, part);
      if (!next.length) return now.some((s) => s['type'] === 'object' && !s['properties'] && !s['allOf'] && !s['oneOf'] && !s['anyOf']) ? ['untyped'] : [];
      now = next;
    }
    return [...new Set(now.flatMap((s) => [...(typeof s['type'] === 'string' ? [s['type']] : s['properties'] ? ['object'] : Array.isArray(s['enum']) ? s['enum'].map((v) => typeof v) : []), ...(s['nullable'] === true ? ['null'] : [])]))].sort();
  };
  return { deref, typesAt };
}

/** Fails when an operation is not in the document. */
export function extract(doc: Json, sha256: string, operations: readonly Operation[] = [...coreOperations, ...hostOperations]): Extract {
  const { deref, typesAt } = reader(doc);
  const paths = doc['paths'] as Record<string, Json>;
  const contracts: Record<string, Contract> = {};
  for (const op of operations) {
    if (op.request.protocol === 'graphql') continue;
    const { method, path, operationId } = op.request;
    const found = Object.entries(paths).find(([, item]) => (item[method.toLowerCase()] as Json | undefined)?.['operationId'] === operationId);
    if (!found) throw new Error(`${op.id}: the document has no ${method} operation ${operationId}`);
    const o = found[1][method.toLowerCase()] as Json;
    const parameters = [...((o['parameters'] ?? []) as unknown[]), ...((found[1]['parameters'] ?? []) as unknown[])].map(deref);
    const content = deref((o['responses'] as Json)['200'])['content'] as Record<string, Json>;
    const schema = content['application/json']?.['schema'];
    const used = new Set([...(op.request.method === 'GET' ? Object.keys(op.request.query ?? {}) : []), ...Object.values(op.input).flatMap((p) => (p.type === 'enum' ? [p.query] : [])), ...(op.pagination.style === 'none' ? [] : ['per_page', op.pagination.style === 'page' ? 'page' : op.pagination.query])]);
    const plain = (s: Json): Json => Object.fromEntries(['type', 'minimum', 'maximum', 'default', 'enum'].filter((k) => s[k] !== undefined).map((k) => [k, s[k]]));
    contracts[op.id] = {
      operationId, method, path: found[0], deprecated: o['deprecated'] === true, permissionGroups: [...((o['x-api-token-group'] ?? []) as string[])].sort(), plans: (o['x-cfPlanAvailability'] as Record<string, boolean> | undefined) ?? null,
      query: Object.fromEntries(parameters.filter((p) => p['in'] === 'query' && used.has(String(p['name']))).map((p) => [String(p['name']), plain(deref(p['schema']))]).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))),
      ...(op.request.method === 'GET' && op.request.headers ? { headers: Object.fromEntries(parameters.filter((p) => p['in'] === 'header' && p['name'] === 'cf-r2-jurisdiction').map((p) => [String(p['name']), plain(deref(p['schema']))])) } : {}),
      ...(op.request.method === 'POST' ? { body: Object.fromEntries(leaves(op.request.body, '').map((p) => [p, typesAt((deref(o['requestBody'])['content'] as Record<string, Json>)['application/json']?.['schema'], p)] as [string, string[]]).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))) } : {}),
      envelope: typesAt(schema, 'success'), response: Object.fromEntries(pathsOf(op).map((p) => [p, typesAt(schema, p)])),
    };
    if (path.replace(/\{[^}]+\}/g, '{}') !== found[0].replace(/\{[^}]+\}/g, '{}')) throw new Error(`${op.id}: the path is ${found[0]} in the document`);
  }
  const count = Object.values(paths).reduce((n, item) => n + Object.keys(item).filter((k) => ['get', 'post', 'put', 'patch', 'delete'].includes(k)).length, 0);
  return { source: SOURCE, document: { version: String((doc['info'] as Json)['version']), sha256, operations: count }, contracts };
}

/** Differences in the contracts themselves. A new document with the same contracts is no drift. */
export function drift(recorded: Extract, current: Extract): string[] {
  const out: string[] = [];
  const compare = (a: unknown, b: unknown, at: string): void => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) compare((a as Json)[k], (b as Json)[k], `${at} ${k}`); return; }
    out.push(`${at}: ${JSON.stringify(a)} is now ${JSON.stringify(b)}`);
  };
  for (const id of new Set([...Object.keys(recorded.contracts), ...Object.keys(current.contracts)])) compare(recorded.contracts[id], current.contracts[id], id);
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const file = process.argv[2];
  if (!file) { console.error('usage: node packages/cloudflare-connector/tools/openapi.ts <openapi.json> [--check]'); process.exit(2); }
  const bytes = readFileSync(file);
  const current = extract(JSON.parse(bytes.toString('utf8')) as Json, createHash('sha256').update(bytes).digest('hex'));
  if (process.argv.includes('--check')) {
    const changes = drift(JSON.parse(readFileSync(EXTRACT, 'utf8')) as Extract, current);
    console.log(changes.length ? changes.join('\n') : 'no drift');
    process.exitCode = changes.length ? 1 : 0;
  } else writeFileSync(EXTRACT, `${JSON.stringify(current, null, 1)}\n`);
}
