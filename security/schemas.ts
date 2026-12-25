import { readFileSync } from 'node:fs';
import { compileSchema, digestOf } from '#shared';

const load = (name: string) => compileSchema(JSON.parse(readFileSync(new URL(`./contracts/${name}.schema.json`, import.meta.url), 'utf8')) as object);
export const requestIssues = load('authorization-request');
export const grantIssues = load('capability-grant');
export const attestationIssues = load('attestation');
export const revocationIssues = load('revocation');
export const directoryIssues = load('principal-directory');

/** Digest of a record without its own `digest` field, as in the shared contracts. */
export const bodyDigest = (record: object): string => {
  const { digest: _digest, ...body } = record as { digest?: unknown };
  return digestOf(body);
};
export const withDigest = <T extends object>(body: T): T & { digest: string } => ({ ...body, digest: bodyDigest(body) });
