/**
 * Collects the measurements in a form that anybody can repeat and compare. Times of the machine are
 * left out, so the same code gives the same digest on every computer and with both Node versions.
 *
 *   node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/evidence.ts            print it
 *   node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/evidence.ts <digest>   compare
 */
import { readdirSync, readFileSync } from 'node:fs';
import { argv } from 'node:process';
import { digestOf, sha256 } from '#shared';
import { report } from './report.ts';

const root = new URL('../', import.meta.url);
/** Digest of every source and case file of the package. Documentation is not part of it. */
export function codeDigest(): string {
  const files = (readdirSync(root, { recursive: true, encoding: 'utf8' })).map((f) => f.replaceAll('\\', '/')).filter((f) => /\.(?:ts|json|txt)$/.test(f)).sort();
  return digestOf(files.map((f) => [f, sha256(readFileSync(new URL(f, root), 'utf8'))]));
}
const TIMED = /^(?:ms|realMs)[A-Z]/;
const settle = (v: unknown): unknown => (Array.isArray(v) ? v.map(settle) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !TIMED.test(k)).map(([k, x]) => [k, settle(x)])) : v);
export type Bundle = { schemaVersion: 'axal.cloudflare.evidence/1'; evidence: 'mock-only'; code: string; measurements: unknown; digest: string };
export async function bundle(): Promise<Bundle> {
  const body = { schemaVersion: 'axal.cloudflare.evidence/1' as const, evidence: 'mock-only' as const, code: codeDigest(), measurements: settle(await report()) };
  return { ...body, digest: digestOf(body) };
}
if (import.meta.main) {
  const b = await bundle(); const want = argv[2];
  if (want === undefined) console.log(JSON.stringify(b, null, 1)); else { const same = want === b.digest; console.log(same ? `the same evidence: ${b.digest}` : `different evidence: ${b.digest}`); process.exitCode = same ? 0 : 1; }
}
