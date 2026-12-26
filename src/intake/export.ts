import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { IntakeError, byText, sha256, utcMs } from './canonical.ts';
import type { Content, ContentReader } from './content.ts';
import { canonicalLocator } from './locator.ts';
import { verifyManifest, type Manifest } from './manifest.ts';
import { outsideGit } from './private-output.ts';
import { evaluateRights } from './rights.ts';
import { verifyLedger, type LedgerEntry } from './revocations.ts';
import type { Observation, RightsDecision } from './types.ts';

/** `export.json` in a folder of files that a person exported. It says what each file was in Drive at that time. */
export type ExportIndex = { schemaVersion: 'intake-export/1'; capturedAt: string; files: (Omit<Observation, 'capturedAt' | 'contentDigest'> & { file: string })[] };
/** What decides whether a file may be opened. Everything is asked again for each file, and again while it is read. */
export type Authority = { decisions: () => RightsDecision[]; revocations: () => LedgerEntry[]; now: () => string };
const MAX = 128 << 20, PIECE = 1 << 20;

/** The single place where bytes of an export are read. Tests count its calls. */
export type FileReader = (dir: string, name: string, still?: () => void) => Uint8Array;

/**
 * Reads one regular file inside the folder. A link, a second name for a file, a device or a huge
 * file is refused. `still` is asked before every megabyte, so a withdrawal stops the reading half way.
 */
export const readInside: FileReader = (dir, name, still) => {
  if (!name || isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new IntakeError('export: a file name leaves the folder');
  let full: string;
  try { full = realpathSync(join(dir, name)); } catch { throw new IntakeError('export: a listed file is missing'); }
  const rel = relative(dir, full);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) throw new IntakeError('export: a file name leaves the folder');
  // Even a link inside the folder is refused: the rights were checked for one name, and the bytes would come from another.
  if (full !== join(dir, normalize(name))) throw new IntakeError('export: a file name leads through a link');
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > MAX || s.nlink !== 1) throw new IntakeError('export: not a regular file, linked twice, or too large');
    // The path was checked before the file was opened. If a folder on the way was swapped in between, this is another file.
    const same = () => { let at; try { at = realpathSync(full) === full ? lstatSync(full) : null; } catch { at = null; } if (!at || at.ino !== s.ino || at.dev !== s.dev) throw new IntakeError('export: a file was replaced while it was opened'); };
    same();
    const out = new Uint8Array(s.size);
    for (let at = 0; at < s.size;) {
      still?.();
      const n = readSync(fd, out, at, Math.min(PIECE, s.size - at), at);
      if (!n) throw new IntakeError('export: a file changed while it was read');
      at += n;
    }
    const e = fstatSync(fd);
    if (e.size !== s.size || e.mtimeMs !== s.mtimeMs) throw new IntakeError('export: a file changed while it was read');
    same();
    return out;
  } finally { closeSync(fd); }
};

export type OpenedExport = {
  /** From the index alone. No listed file has been opened, so there are no digests yet. */
  observations: Observation[];
  /**
   * The second step. It takes the digest of the files that a manifest made from `observations` approves, and of no others.
   * A file that cannot be read keeps no digest and is counted by reason, so it holds up nothing else.
   */
  pin: (m: Manifest, a: Authority) => { observations: Observation[]; notOpened: Record<string, number> };
  /** Reads a file that `pin` has approved, and nothing else. */
  reader: ContentReader;
};

/**
 * A folder of exported files in place of Drive, in two steps: first what the index says, then the approved files. What the
 * index says about folders and revisions is the word of whoever exported it.
 */
export function openExport(path: string, read: FileReader = readInside): OpenedExport {
  const dir = realpathSync(outsideGit(path)), index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readInside(dir, 'export.json'))) as ExportIndex;
  if (index.schemaVersion !== 'intake-export/1' || !Array.isArray(index.files)) throw new IntakeError('export: unknown index version');
  utcMs(index.capturedAt);
  const files = new Map<string, { file: string; seen: Observation }>(), taken = new Set<string>();
  for (const f of index.files) {
    const key = canonicalLocator(f.locator ?? '');
    if (!key || !f.file || typeof f.file !== 'string' || !f.revision || !f.mimeType || !Array.isArray(f.parents) || typeof f.trashed !== 'boolean' || typeof f.isShortcut !== 'boolean') throw new IntakeError('export: an entry is incomplete');
    if (files.has(key)) throw new IntakeError('export: one source is listed twice');
    // Two sources behind one file would let the approval of one open the other. This looks at the folder, not into the file.
    const at = lstatSync(join(dir, f.file), { throwIfNoEntry: false });
    for (const id of [`name ${normalize(f.file)}`, ...(at ? [`file ${at.dev} ${at.ino}`] : [])]) { if (taken.has(id)) throw new IntakeError('export: one file is listed for two sources'); taken.add(id); }
    // Only known fields are taken over. A digest that the index claims is not one that was measured.
    files.set(key, { file: f.file, seen: { locator: key, revision: f.revision, ...(f.modifiedTime ? { modifiedTime: f.modifiedTime } : {}), mimeType: f.mimeType, parents: [...f.parents], isShortcut: f.isShortcut, trashed: f.trashed, capturedAt: index.capturedAt } });
  }
  /** Why this file may not be opened now, or null. */
  const barred = (a: Authority, m: { purpose: string }, e: { sourceKey: string; revision: string; contentDigest: string | null }): string | null => {
    const ledger = a.revocations(), decisions = a.decisions(), now = a.now();
    verifyLedger(ledger);
    const v = (['storage', 'indexing', 'retrieval'] as const).map((use) => evaluateRights(decisions, ledger, { sourceKey: e.sourceKey, revision: e.revision, ...(e.contentDigest ? { contentDigest: e.contentDigest } : {}), use, purpose: m.purpose, now })).find((x) => !x.allowed);
    return v ? `rights_${v.reason}` : null;
  };
  const list = () => [...files.values()].map((f) => f.seen).sort((x, y) => byText(x.locator, y.locator));
  const pins = new Map<string, string>();
  return {
    observations: list(),
    pin(m, a) {
      verifyManifest(m);
      const notOpened: Record<string, number> = {};
      for (const e of m.entries) {
        const f = files.get(e.locator), no = !f ? 'not_in_export' : f.seen.trashed || f.seen.isShortcut ? 'nothing_to_read' : f.seen.revision !== e.revision ? 'revision_changed' : barred(a, m, e);
        const skip = (why: string) => { notOpened[why] = (notOpened[why] ?? 0) + 1; };
        if (no || !f) { skip(no ?? 'not_in_export'); continue; }
        try {
          const digest = sha256(read(dir, f.file, () => { const now = barred(a, m, e); if (now) throw new IntakeError(now); }));
          f.seen = { ...f.seen, contentDigest: digest }; pins.set(e.locator, digest);
        } catch (x) { skip(x instanceof IntakeError ? x.message : 'unreadable'); }
      }
      return { observations: list(), notOpened };
    },
    reader: { async read(entry, still): Promise<Content> {
      const f = files.get(entry.locator);
      if (!f) throw new IntakeError('no reader for this origin');
      const { revision, trashed, mimeType } = f.seen;
      if (trashed) return { revision, trashed, mimeType, body: {} };
      // A file that was never approved in the second step has no digest to hold it to, so it stays closed.
      if (!pins.has(entry.locator) || entry.contentDigest !== pins.get(entry.locator) || entry.revision !== revision) throw new IntakeError('export: the file was not approved for reading');
      still();
      return { revision, trashed, mimeType, body: read(dir, f.file, still) };
    } },
  };
}
