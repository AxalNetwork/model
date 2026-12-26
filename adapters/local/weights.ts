import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { AxalError, digestOf, sha256, type Sha256Digest } from '#shared';

/**
 * Digest of a set of weight files: their names, sizes and SHA-256 hashes. Hugging Face publishes the
 * same hash for each file, so a registry entry can be pinned without a download.
 */
export function weightsDigest(files: readonly { name: string; size: number; sha256: string }[]): Sha256Digest {
  if (files.length === 0) throw new AxalError('MODEL_MISMATCH', 'there are no weight files');
  return digestOf([...files].sort((a, b) => (a.name < b.name ? -1 : 1)).map((f) => [f.name, f.size, f.sha256]));
}

const cache = new Map<string, string>();
/** Hashes local files. A result is reused only while size, inode and times are unchanged. */
export async function hashWeights(paths: readonly string[], signal: AbortSignal): Promise<Sha256Digest> {
  const files = [];
  for (const path of paths) {
    const s = statSync(path, { throwIfNoEntry: false });
    if (!isAbsolute(path) || !s?.isFile()) throw new AxalError('ADAPTER_UNAVAILABLE', 'a weight file is missing. Nothing is downloaded');
    const key = [path, s.size, s.ino, s.mtimeMs, s.ctimeMs].join('|');
    let hash = cache.get(key);
    if (!hash) {
      const h = createHash('sha256');
      try { for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024, signal })) h.update(chunk as Buffer); } catch { throw new AxalError(signal.aborted ? 'CANCELLED' : 'ADAPTER_UNAVAILABLE', 'the weights could not be hashed'); }
      hash = h.digest('hex');
      cache.set(key, hash);
    }
    files.push({ name: basename(path), size: s.size, sha256: hash });
  }
  return weightsDigest(files);
}
export const safetensorsIn = (directory: string): string[] => readdirSync(directory).filter((n) => n.endsWith('.safetensors')).sort().map((n) => join(directory, n));
/** Hash of the chat template text, wherever the model keeps it. */
export function templateDigestIn(directory: string): Sha256Digest | null {
  try { return sha256(readFileSync(join(directory, 'chat_template.jinja'))); } catch { /* It can be in the tokenizer configuration. */ }
  try {
    const { chat_template: t } = JSON.parse(readFileSync(join(directory, 'tokenizer_config.json'), 'utf8')) as { chat_template?: unknown };
    return typeof t === 'string' ? sha256(t) : null;
  } catch { return null; }
}
