import { readFileSync } from 'node:fs';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { Issue } from '../errors.ts';
import type { ContractKind } from './types.generated.ts';

export const SCHEMA_VERSION = '1.0.0';
export const SUPPORTED_SCHEMA_VERSIONS: readonly string[] = [SCHEMA_VERSION];
export const CONTRACT_FILES: Readonly<Record<ContractKind, string>> = {
  Task: 'task',
  SourceRef: 'source-ref',
  Claim: 'claim',
  Decision: 'decision',
  OperationReceipt: 'operation-receipt',
  Review: 'review',
};
export const CONTRACT_KINDS = Object.keys(CONTRACT_FILES) as ContractKind[];

const readSchema = (name: string): object =>
  JSON.parse(readFileSync(new URL(`../../../contracts/v1/${name}.schema.json`, import.meta.url), 'utf8')) as object;

// strictTypes and strictRequired reject conditional subschemas that only narrow a parent, which these use.
// loadSchema is not set, so an unknown $ref fails to compile. Nothing is ever fetched.
const newAjv = (): Ajv2020 => new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allErrors: true, ownProperties: true }).addSchema(readSchema('common'));

const ajv = newAjv();
const validators = Object.fromEntries(CONTRACT_KINDS.map((kind) => [kind, ajv.compile(readSchema(CONTRACT_FILES[kind]))])) as Record<ContractKind, ValidateFunction>;

const issuesOf = (validate: ValidateFunction): Issue<'SCHEMA_INVALID'>[] =>
  (validate.errors ?? []).slice(0, 50).map((e) => {
    const extra = e.keyword === 'additionalProperties' || e.keyword === 'unevaluatedProperties' ? ' (unexpected field)' : '';
    return { code: 'SCHEMA_INVALID', message: `${e.message ?? e.keyword}${extra}`, path: e.instancePath };
  });

export const schemaIssues = (kind: ContractKind, value: unknown): Issue<'SCHEMA_INVALID'>[] => (validators[kind](value) ? [] : issuesOf(validators[kind]));

/**
 * Compiles a module's own JSON Schema 2020-12 document. It can reference
 * https://axal.vc/model/contracts/v1/common.schema.json, and nothing remote.
 */
export function compileSchema(schema: object): (value: unknown) => Issue<'SCHEMA_INVALID'>[] {
  const validate = newAjv().compile(schema);
  return (value) => (validate(value) ? [] : issuesOf(validate));
}
