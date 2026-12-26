/** Reads a small zip from memory into named byte arrays. Nothing is ever written to disk or given a path. */
import { inflateRawSync } from 'node:zlib';
import { AxalError } from '#shared';

const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
export const crc32 = (bytes: Uint8Array): number => { let c = 0xffffffff; for (const byte of bytes) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** Returns exactly the files in `allowed`. Any other entry, type or feature refuses the whole archive. */
export function readZip(bytes: Buffer, options: { allowed: readonly string[]; maxExpanded: number }): Map<string, Buffer> {
  const malformed = (): never => refuse('ARTIFACT_ARCHIVE_MALFORMED', 'the archive is not a plain zip');
  // The end record has no comment, so it is the last 22 bytes and nothing can be appended after it.
  const end = bytes.length - 22;
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50 || bytes.readUInt16LE(end + 20) !== 0) return malformed();
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count || start + bytes.readUInt32LE(end + 12) !== end) return malformed();
  if (count === 0 || count > options.allowed.length) return refuse('ARTIFACT_ENTRY_REFUSED', `expected at most ${options.allowed.length} entries, found ${count}`);
  const files = new Map<string, Buffer>();
  let at = start;
  let budget = options.maxExpanded;
  let bodyEnd = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) return malformed();
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const packed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const [nameLength, extraLength, commentLength] = [bytes.readUInt16LE(at + 28), bytes.readUInt16LE(at + 30), bytes.readUInt16LE(at + 32)];
    const type = (bytes.readUInt32LE(at + 38) >>> 16) & 0o170000;
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('latin1', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (!options.allowed.includes(name) || files.has(name)) return refuse('ARTIFACT_ENTRY_REFUSED', 'the archive holds a file that is not expected');
    if (type !== 0 && type !== 0o100000) return refuse('ARTIFACT_ENTRY_REFUSED', 'the archive holds something other than a regular file');
    if (flags & 0x41 || (method !== 0 && method !== 8)) return refuse('ARTIFACT_ENTRY_REFUSED', 'encrypted or unusual entries are not read');
    if (size > budget) return refuse('ARTIFACT_EXPANDED_TOO_LARGE', 'the archive expands past the limit');
    if (local < bodyEnd || local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50) return malformed();
    const from = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (bytes.toString('latin1', local + 30, local + 30 + bytes.readUInt16LE(local + 26)) !== name || from + packed > start) return malformed();
    bodyEnd = from + packed;
    const body = bytes.subarray(from, bodyEnd);
    let content: Buffer;
    // The stated size is a claim. The limit is enforced while inflating.
    try { content = method === 0 ? Buffer.from(body) : inflateRawSync(body, { maxOutputLength: Math.max(1, budget) }); } catch (error) {
      return (error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? refuse('ARTIFACT_EXPANDED_TOO_LARGE', 'the archive expands past the limit') : malformed();
    }
    if (content.length !== size || crc32(content) !== crc) return malformed();
    budget -= content.length;
    files.set(name, content);
  }
  return at === end ? files : malformed();
}
