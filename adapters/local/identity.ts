/**
 * Prints exactly what an approver has to sign for a local model: which files, and which runtime.
 *
 *   node adapters/local/identity.ts --mlx <folder> [--mlx-python <venv>/bin/python]
 *   node adapters/local/identity.ts --gguf <file> [--socket <socket of llama-server>]
 *
 * It hashes the files and asks the runtime for its version. It loads no model and downloads nothing. No path is printed.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, sha256, type Sha256Digest } from '#shared';
import { localTransport } from './http.ts';
import { LlamaCppAdapter } from './llama-cpp.ts';
import { MlxAdapter } from './mlx.ts';
import { configDigestIn, configFilesIn, hashWeights, safetensorsIn, templateDigestIn } from './weights.ts';

export type LocalIdentity = {
  runtime: 'mlx-lm' | 'llama.cpp'; /** Null: no runtime was named. */ runtimeVersion: string | null; weightsDigest: Sha256Digest; templateDigest: Sha256Digest | null; configDigest: Sha256Digest | null;
  /** The files behind `configDigest`. `gitBlob` is the id that Git gives a file, so it can be compared without a download. */ files: { name: string; size: number; sha256: Sha256Digest; gitBlob: string }[];
};
export async function mlxIdentity(folder: string, python: string | null, signal: AbortSignal): Promise<LocalIdentity> {
  const files = configFilesIn(folder).map((p) => { const b = readFileSync(p); return { name: relative(folder, p), size: b.length, sha256: sha256(b), gitBlob: createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex') }; });
  const base = { runtime: 'mlx-lm' as const, runtimeVersion: null, weightsDigest: await hashWeights(safetensorsIn(folder), signal), templateDigest: templateDigestIn(folder), configDigest: await configDigestIn(folder, signal), files };
  if (python === null) return base;
  const a = new MlxAdapter({ modelDirectory: folder, contextTokens: 1, python });
  try { return { ...base, runtimeVersion: (await a.describe(signal)).runtimeVersion }; } finally { await a.close(); }
}
export async function ggufIdentity(file: string, socketPath: string | null, signal: AbortSignal): Promise<LocalIdentity> {
  const weightsDigest = await hashWeights([file], signal), base = { runtime: 'llama.cpp' as const, runtimeVersion: null, weightsDigest, templateDigest: null, configDigest: null, files: [] };
  if (socketPath === null) return base;
  const i = await new LlamaCppAdapter({ transport: localTransport({ socketPath }), weightFiles: [file], mode: 'chat' }).describe(signal);
  return { ...base, runtimeVersion: i.runtimeVersion, templateDigest: i.templateDigest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values: v } = parseArgs({ options: { mlx: { type: 'string' }, 'mlx-python': { type: 'string' }, gguf: { type: 'string' }, socket: { type: 'string' } } });
    if ((v.mlx === undefined) === (v.gguf === undefined)) throw new AxalError('ARGUMENT_MISSING', 'name either --mlx or --gguf');
    const signal = AbortSignal.timeout(3_600_000);
    console.log(JSON.stringify(v.mlx !== undefined ? await mlxIdentity(resolve(v.mlx), v['mlx-python'] ?? null, signal) : await ggufIdentity(resolve(v.gguf!), v.socket === undefined ? null : resolve(v.socket), signal), null, 2));
  } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'the files could not be read'); process.exitCode = 1; }
}
