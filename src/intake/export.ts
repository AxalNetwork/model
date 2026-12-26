import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { IntakeError, byText, sha256, utcMs } from './canonical.ts';
import type { Content, ContentReader } from './content.ts';
import { canonicalLocator } from './locator.ts';
import type { Observation } from './types.ts';

/** `export.json` in a folder of files that a person exported. It says what each file was in Drive at that time. */
export type ExportIndex = { schemaVersion: 'intake-export/1'; capturedAt: string; files: (Omit<Observation, 'capturedAt' | 'contentDigest'> & { file: string })[] };
const MAX = 128 << 20;

/** Opens one regular file inside the folder. A link that leads elsewhere, a device or a huge file is refused. */
function open(dir: string, name: string): Uint8Array {
  if (!name || isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new IntakeError('export: a file name leaves the folder');
  let full: string;
  try { full = realpathSync(join(dir, name)); } catch { throw new IntakeError('export: a listed file is missing'); }
  const rel = relative(dir, full);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) throw new IntakeError('export: a file name leaves the folder');
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > MAX) throw new IntakeError('export: not a regular file, or too large');
    return new Uint8Array(readFileSync(fd));
  } finally { closeSync(fd); }
}

/**
 * A folder of exported files in place of Drive. The digest of each file is taken now, so a file that is swapped before it
 * is read fails like an edited one. What the index says about folders and revisions is the word of whoever exported it.
 */
export function openExport(path: string): { observations: Observation[]; reader: ContentReader } {
  const dir = realpathSync(path), index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(open(dir, 'export.json'))) as ExportIndex;
  if (index.schemaVersion !== 'intake-export/1' || !Array.isArray(index.files)) throw new IntakeError('export: unknown index version');
  utcMs(index.capturedAt);
  const files = new Map<string, { file: string; seen: Observation }>();
  for (const { file, ...f } of index.files) {
    const key = canonicalLocator(f.locator ?? '');
    if (!key || !f.revision || !f.mimeType || !Array.isArray(f.parents) || typeof f.trashed !== 'boolean' || typeof f.isShortcut !== 'boolean') throw new IntakeError('export: an entry is incomplete');
    if (files.has(key)) throw new IntakeError('export: one source is listed twice');
    const seen: Observation = { ...f, locator: key, capturedAt: index.capturedAt };
    // A removed file or a shortcut has nothing to read. Its entry still says so.
    files.set(key, { file, seen: f.trashed || f.isShortcut ? seen : { ...seen, contentDigest: sha256(open(dir, file)) } });
  }
  return {
    observations: [...files.values()].map((f) => f.seen).sort((a, b) => byText(a.locator, b.locator)),
    reader: { async read(entry): Promise<Content> {
      const f = files.get(entry.locator);
      if (!f) throw new IntakeError('no reader for this origin');
      const { revision, trashed, mimeType } = f.seen;
      return { revision, trashed, mimeType, body: trashed ? {} : open(dir, f.file) };
    } },
  };
}
