import { IntakeError } from './canonical.ts';
import { crc32, inflateRawSync } from 'node:zlib';

export type ZipLimits = { maxEntries: number; maxEntryBytes: number; maxTotalBytes: number };
const LIMITS: ZipLimits = { maxEntries: 5000, maxEntryBytes: 64 << 20, maxTotalBytes: 256 << 20 };

/** Reads a ZIP into memory; nothing is written to disk, so entry names cannot escape a folder. Any irregularity throws. */
export function readZip(bytes: Uint8Array, want: (name: string) => boolean, limits: ZipLimits = LIMITS): Map<string, Buffer> {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = b.length - 22; i >= 0 && i >= b.length - 22 - 0xffff; i--) if (b.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new IntakeError('zip: no end record');
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  if (count === 0xffff || p === 0xffffffff) throw new IntakeError('zip: zip64 is not supported');
  if (count > limits.maxEntries) throw new IntakeError('zip: too many entries');
  const out = new Map<string, Buffer>();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) throw new IntakeError('zip: bad directory');
    const flags = b.readUInt16LE(p + 8), method = b.readUInt16LE(p + 10), crc = b.readUInt32LE(p + 16);
    const csize = b.readUInt32LE(p + 20), size = b.readUInt32LE(p + 24);
    const nlen = b.readUInt16LE(p + 28), local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    if (!want(name)) continue;
    if (flags & 1) throw new IntakeError('zip: encrypted entry');
    if (out.has(name)) throw new IntakeError('zip: duplicate entry');
    total += size;
    if (size > limits.maxEntryBytes || total > limits.maxTotalBytes) throw new IntakeError('zip: entry too large');
    if (local + 30 > b.length || b.readUInt32LE(local) !== 0x04034b50) throw new IntakeError('zip: bad local header');
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    if (start + csize > b.length) throw new IntakeError('zip: truncated entry');
    const raw = b.subarray(start, start + csize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) { try { data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) }); } catch { throw new IntakeError('zip: compressed data is damaged or larger than it says'); } }
    else throw new IntakeError('zip: unsupported compression');
    if (data.length !== size || crc32(data) !== crc) throw new IntakeError('zip: checksum mismatch');
    out.set(name, data);
  }
  return out;
}
