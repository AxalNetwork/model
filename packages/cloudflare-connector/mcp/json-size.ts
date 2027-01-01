/** The UTF-8 byte length of a string encoded as JSON, including quotes. */
function stringBytes(value: string): number {
  if (value.length < 4096) return Buffer.byteLength(JSON.stringify(value));
  let bytes = 2 + Buffer.byteLength(value);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 34 || code === 92) bytes += 1;
    else if (code < 32) bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 1 : 5;
    else if (code >= 0xd800 && code <= 0xdfff) {
      const next = value.charCodeAt(i + 1);
      if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) i += 1;
      else bytes += 3; // JSON escapes a lone surrogate. UTF-8 encoding alone replaces it.
    }
  }
  return bytes;
}

const omitted = (value: unknown): boolean => value === undefined || typeof value === 'function' || typeof value === 'symbol';

/**
 * Counts the bytes of plain JSON before allocating the serialized response. With a finite limit the
 * walk may stop as soon as the answer is known to exceed it.
 */
export function jsonBytes(value: unknown, limit = Infinity): number {
  let bytes = 0;
  const active = new Set<object>();
  function visit(item: unknown): void {
    if (typeof item === 'string') { bytes += stringBytes(item); return; }
    if (typeof item === 'bigint') throw new TypeError('Expected JSON data');
    if (item === null || typeof item !== 'object') { bytes += omitted(item) ? 4 : JSON.stringify(item).length; return; }
    if (active.has(item) || typeof (item as { toJSON?: unknown }).toJSON === 'function') throw new TypeError('Expected plain JSON data');
    active.add(item);
    bytes += 2;
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length && bytes <= limit; i += 1) {
        if (i > 0) bytes += 1;
        visit(item[i]);
      }
    } else {
      const record = item as Record<string, unknown>;
      let first = true;
      for (const key of Object.keys(record)) {
        const member = record[key];
        if (omitted(member)) continue;
        bytes += stringBytes(key) + (first ? 1 : 2);
        visit(member);
        first = false;
        if (bytes > limit) break;
      }
    }
    active.delete(item);
  }
  visit(value);
  return bytes;
}
