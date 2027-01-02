import { createHash } from 'node:crypto';
import { constants, lstatSync, opendirSync, readFileSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { AxalError, digestOf, sha256, type Sha256Digest } from '#shared';

/**
 * Digest of a set of weight files: their names, sizes and SHA-256 hashes. Hugging Face publishes the
 * same hash for each file, so a registry entry can be pinned without a download.
 */
export function weightsDigest(files: readonly { name: string; size: number; sha256: string }[]): Sha256Digest {
  if (files.length === 0) throw new AxalError('MODEL_MISMATCH', 'there are no weight files');
  return digestOf([...files].sort((a, b) => (a.name < b.name ? -1 : 1)).map((f) => [f.name, f.size, f.sha256]));
}

const cache = new Map<string, { stamp: string; hash: string }>();
const stampOf = (s: BigIntStats): string => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
/** Hashes local files. A result is reused only while size, inode and times are unchanged. */
export const hashWeights = async (paths: readonly string[], signal: AbortSignal): Promise<Sha256Digest> => weightsDigest(await hashFiles(paths, signal));
async function hashFiles(paths: readonly string[], signal: AbortSignal, nameOf: (path: string) => string = basename): Promise<{ name: string; size: number; sha256: string }[]> {
  const files = [];
  for (const path of paths) {
    if (!isAbsolute(path)) throw new AxalError('ADAPTER_UNAVAILABLE', 'give the full path of a local model file');
    try {
      signal.throwIfAborted();
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const s = await file.stat({ bigint: true });
        if (!s.isFile() || s.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new AxalError('ADAPTER_UNAVAILABLE', 'a model file is not a regular file');
        const stamp = stampOf(s), cached = cache.get(path);
        let hash: string;
        if (cached?.stamp === stamp) hash = cached.hash;
        else {
          const h = createHash('sha256');
          if (s.size !== 0n) {
            const stream = file.createReadStream({ autoClose: false, highWaterMark: 4 * 1024 * 1024, end: Number(s.size) - 1 });
            const cancel = (): void => { stream.destroy(); };
            signal.addEventListener('abort', cancel, { once: true });
            try { for await (const chunk of stream) h.update(chunk as Buffer); } finally { signal.removeEventListener('abort', cancel); }
          }
          hash = h.digest('hex');
        }
        signal.throwIfAborted();
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (!current?.isFile() || stampOf(current) !== stamp) throw new AxalError('MODEL_MISMATCH', 'a model file changed while it was read');
        if (!cache.has(path) && cache.size >= 512) cache.delete(cache.keys().next().value!);
        cache.set(path, { stamp, hash });
        files.push({ name: nameOf(path), size: Number(s.size), sha256: hash });
      } finally { await file.close(); }
    } catch (error) {
      if (signal.aborted) throw new AxalError('CANCELLED', 'model file verification was cancelled');
      throw error instanceof AxalError ? error : new AxalError('ADAPTER_UNAVAILABLE', 'a model file is missing, linked or unreadable');
    }
  }
  return files;
}
/** One weight file as a catalogue pins it. For small files only, because it reads the file at once. */
export const hashedFile = (path: string): { name: string; size: number; sha256: string } => { const b = readFileSync(path); return { name: basename(path), size: b.length, sha256: createHash('sha256').update(b).digest('hex') }; };
/** Nothing loads these, and an edited description is no other model. */
const PROSE = /^(?:\.gitattributes|readme.*|licen[cs]e.*|notice.*|.*\.md)$/i;
const MAX_CONFIG_BYTES = 128 * 1024 * 1024;
const MAX_DIRECTORY_CONFIG_BYTES = 2 * MAX_CONFIG_BYTES;
const MAX_ENTRIES = 500;
function* entriesIn(folder: string) {
  const dir = opendirSync(folder);
  try { for (let entry = dir.readSync(); entry; entry = dir.readSync()) yield entry; } finally { dir.closeSync(); }
}
/**
 * Everything in a model folder except the weights: architecture settings, tokenizer, templates, and code if there is any.
 * The weights alone do not say which model answers. An unknown file counts, because a loader may read it.
 */
export function configFilesIn(directory: string): string[] {
  const found: string[] = [];
  let entries = 0, bytes = 0;
  const walk = (folder: string, depth: number): void => {
    if (depth > 4 || !lstatSync(folder).isDirectory()) throw new AxalError('ADAPTER_UNAVAILABLE', 'the model directory is linked or too deeply nested');
    for (const file of entriesIn(folder)) {
      entries += 1;
      if (entries > MAX_ENTRIES || (!file.isDirectory() && !file.isFile())) throw new AxalError('ADAPTER_UNAVAILABLE', 'the model directory has too many entries or contains a linked or special file');
      const path = join(folder, file.name);
      if (file.isDirectory()) walk(path, depth + 1);
      else if (!PROSE.test(file.name) && !(depth === 0 && file.name.endsWith('.safetensors'))) {
        const size = lstatSync(path).size;
        bytes += size;
        if (size > MAX_CONFIG_BYTES || bytes > MAX_DIRECTORY_CONFIG_BYTES) throw new AxalError('ADAPTER_UNAVAILABLE', 'the model configuration exceeds its size limit');
        found.push(path);
      }
    }
  };
  try { walk(directory, 0); } catch (e) { throw e instanceof AxalError ? e : new AxalError('ADAPTER_UNAVAILABLE', 'the model directory cannot be read'); }
  if (!found.length) throw new AxalError('MODEL_MISMATCH', 'the model directory holds no configuration');
  return found;
}
export async function configDigestIn(directory: string, signal: AbortSignal): Promise<Sha256Digest> {
  const files = await hashFiles(configFilesIn(directory), signal, (p) => relative(directory, p));
  return digestOf(files.sort((a, b) => (a.name < b.name ? -1 : 1)).map((f) => [f.name, f.size, f.sha256]));
}
export function safetensorsIn(directory: string): string[] {
  const paths: string[] = [];
  let entries = 0;
  for (const file of entriesIn(directory)) {
    if (++entries > MAX_ENTRIES) throw new AxalError('ADAPTER_UNAVAILABLE', 'the model directory has too many entries');
    if (file.name.endsWith('.safetensors')) {
      if (!file.isFile()) throw new AxalError('ADAPTER_UNAVAILABLE', 'a weight file is linked or is not a regular file');
      paths.push(join(directory, file.name));
    }
  }
  return paths.sort();
}
/** Hash of the chat template text, wherever the model keeps it. */
export function templateDigestIn(directory: string): Sha256Digest | null {
  try { return sha256(readFileSync(join(directory, 'chat_template.jinja'))); } catch { /* It can be in the tokenizer configuration. */ }
  try {
    const { chat_template: t } = JSON.parse(readFileSync(join(directory, 'tokenizer_config.json'), 'utf8')) as { chat_template?: unknown };
    return typeof t === 'string' ? sha256(t) : null;
  } catch { return null; }
}
